import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { CatalogAudio, FileStamp } from './types';

export function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
export async function assertPlainPath(path: string): Promise<string> {
  const absolute = resolve(path);
  let current: string = sep;
  for (const component of absolute.split(sep).filter(Boolean)) {
    current = resolve(current, component);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error('Symbolic links are not catalog sources.');
  }
  return realpath(absolute);
}
export function fileStamp(stat: {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}): FileStamp {
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    dev: stat.dev,
  };
}
export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}
export async function openSource(root: string, path: string): Promise<FileHandle> {
  if (!contained(root, path) || (await assertPlainPath(path)) !== path)
    throw new Error('Source is outside its approved root.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const stat = await handle.stat();
  if (!stat.isFile()) {
    await handle.close();
    throw new Error('Source is not a regular file.');
  }
  return handle;
}
async function readAt(
  handle: FileHandle,
  length: number,
  position: number,
  count: (bytes: number) => void,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const result = await handle.read(buffer, 0, length, position);
  count(result.bytesRead);
  if (result.bytesRead !== length) throw new Error('Truncated audio header.');
  return buffer;
}
const unavailable = (
  container: CatalogAudio['container'],
  status: CatalogAudio['status'],
  detail: string,
): CatalogAudio => ({
  status,
  container,
  detail,
  sampleRate: null,
  channels: null,
  durationSeconds: null,
  bits: null,
});
export async function readAudioHeader(
  handle: FileHandle,
  size: number,
  count: (bytes: number) => void,
): Promise<CatalogAudio> {
  try {
    if (size < 12) return unavailable('other', 'invalid', 'Header is truncated.');
    const first = await readAt(handle, 12, 0, count);
    const kind = first.toString('ascii', 0, 4);
    const format = first.toString('ascii', 8, 12);
    const wav = kind === 'RIFF' && format === 'WAVE';
    const aiff = kind === 'FORM' && (format === 'AIFF' || format === 'AIFC');
    if (!wav && !aiff)
      return unavailable(
        'other',
        'unsupported',
        'No supported WAV or AIFF header. Audio was not decoded.',
      );
    const container = wav ? 'wav' : 'aiff';
    const end = (wav ? first.readUInt32LE(4) : first.readUInt32BE(4)) + 8;
    if (end !== size)
      return unavailable(container, 'invalid', 'Declared container length does not match file.');
    let channels = 0;
    let sampleRate = 0;
    let bits = 0;
    let blockAlign = 0;
    let frames = 0;
    let payload = -1;
    let seenFormat = false;
    let offset = 12;
    let chunks = 0;
    while (offset < end) {
      if (++chunks > 1024 || offset + 8 > end)
        throw new Error('Invalid or excessive audio chunks.');
      const chunk = await readAt(handle, 8, offset, count);
      const id = chunk.toString('ascii', 0, 4);
      const length = wav ? chunk.readUInt32LE(4) : chunk.readUInt32BE(4);
      const start = offset + 8;
      if (start + length + (length % 2) > end) throw new Error('Audio chunk exceeds container.');
      if (wav && id === 'fmt ') {
        if (seenFormat || length < 16) throw new Error('Invalid WAV format chunk.');
        seenFormat = true;
        const fmt = await readAt(handle, 16, start, count);
        const tag = fmt.readUInt16LE(0);
        if (tag !== 1 && tag !== 3)
          return unavailable(
            'wav',
            'unsupported',
            'Compressed or extensible WAV header is not decoded.',
          );
        channels = fmt.readUInt16LE(2);
        sampleRate = fmt.readUInt32LE(4);
        bits = fmt.readUInt16LE(14);
        blockAlign = fmt.readUInt16LE(12);
        if (
          ![8, 16, 24, 32, 64].includes(bits) ||
          blockAlign !== (channels * bits) / 8 ||
          fmt.readUInt32LE(8) !== sampleRate * blockAlign
        )
          throw new Error('Inconsistent WAV frame alignment.');
      } else if (wav && id === 'data') {
        if (payload >= 0) throw new Error('Multiple data chunks are not supported.');
        payload = length;
      } else if (aiff && id === 'COMM') {
        if (seenFormat || length < 18) throw new Error('Invalid AIFF format chunk.');
        seenFormat = true;
        const fmt = await readAt(handle, Math.min(length, 22), start, count);
        channels = fmt.readUInt16BE(0);
        frames = fmt.readUInt32BE(2);
        bits = fmt.readUInt16BE(6);
        const exponent = fmt.readUInt16BE(8);
        const high = fmt.readUInt32BE(10);
        const low = fmt.readUInt32BE(14);
        sampleRate =
          exponent & 0x8000
            ? NaN
            : (high * 2 ** 32 + low) * 2 ** ((exponent & 0x7fff) - 16383 - 63);
        if (
          format === 'AIFC' &&
          (length < 22 || !['NONE', 'sowt'].includes(fmt.toString('ascii', 18, 22)))
        )
          return unavailable('aiff', 'unsupported', 'Compressed AIFF is not decoded.');
        blockAlign = channels * Math.ceil(bits / 8);
      } else if (aiff && id === 'SSND') {
        if (payload >= 0 || length < 8) throw new Error('Invalid AIFF sound chunk.');
        const sound = await readAt(handle, 8, start, count);
        const pad = sound.readUInt32BE(0);
        if (pad > length - 8) throw new Error('Invalid AIFF sound offset.');
        payload = length - 8 - pad;
      }
      offset = start + length + (length % 2);
    }
    if (
      !seenFormat ||
      channels < 1 ||
      channels > 256 ||
      !Number.isFinite(sampleRate) ||
      sampleRate < 1000 ||
      sampleRate > 768000 ||
      bits < 1 ||
      bits > 64 ||
      payload < 0 ||
      blockAlign < 1
    )
      throw new Error('Incomplete or unsupported audio header.');
    if (wav) {
      if (payload % blockAlign) throw new Error('Partial audio frame.');
      frames = payload / blockAlign;
    } else if (payload < frames * blockAlign)
      throw new Error('AIFF sample frame count exceeds payload.');
    return {
      status: 'measured-header',
      container,
      sampleRate,
      channels,
      durationSeconds: frames / sampleRate,
      bits,
      detail: 'Container metadata only. No auditory or musical analysis.',
    };
  } catch (error) {
    return unavailable(
      'other',
      'invalid',
      error instanceof Error ? error.message : 'Invalid header.',
    );
  }
}
export async function candidateFingerprint(
  handle: FileHandle,
  size: number,
  count: (bytes: number) => void,
): Promise<string> {
  const hash = createHash('sha256').update(String(size));
  const first = Math.min(size, 65536);
  hash.update(await readAt(handle, first, 0, count));
  const last = Math.min(size - first, 4096);
  if (last) hash.update(await readAt(handle, last, size - last, count));
  return hash.digest('hex');
}
export async function hashSource(
  handle: FileHandle,
  size: number,
  count: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  for (let offset = 0; offset < size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset,
    );
    if (!bytesRead) throw new Error('Source changed during hashing.');
    hash.update(buffer.subarray(0, bytesRead));
    count(bytesRead);
    offset += bytesRead;
  }
  return hash.digest('hex');
}
