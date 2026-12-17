import { constants } from 'node:fs';
import { open, realpath, opendir, lstat } from 'node:fs/promises';
import { basename, extname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AudioFile, LibraryResult } from '../ui/host';
export interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}
export interface FileGrant extends AudioFile {
  canonicalPath: string;
  root?: string;
  identity: FileIdentity;
}
export const AUDIO_BYTE_LIMIT = 128 * 1024 * 1024;
const identityOf = (st: FileIdentity): FileIdentity => ({
  dev: st.dev,
  ino: st.ino,
  size: st.size,
  mtimeMs: st.mtimeMs,
  ctimeMs: st.ctimeMs,
});
const sameIdentity = (a: FileIdentity | undefined, b: FileIdentity): boolean =>
  Boolean(
    a &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs,
  );
export async function grantAudio(
  path: string,
  origin: AudioFile['origin'],
  root?: string,
): Promise<FileGrant> {
  const canonicalPath = await realpath(path);
  const st = await lstat(canonicalPath);
  if (!st.isFile() || extname(canonicalPath).toLowerCase() !== '.wav')
    throw new Error('Choose a WAV audio file.');
  if (st.size < 44 || st.size > AUDIO_BYTE_LIMIT)
    throw new Error('Choose a WAV file between 44 bytes and 128 MB.');
  const canonicalRoot = root ? await realpath(root) : undefined;
  if (
    canonicalRoot &&
    (!(await lstat(canonicalRoot)).isDirectory() || !isWithin(canonicalRoot, canonicalPath))
  )
    throw new Error('File is outside the approved folder.');
  return {
    id: randomUUID(),
    name: basename(canonicalPath),
    bytes: st.size,
    origin,
    canonicalPath,
    root: canonicalRoot,
    identity: identityOf(st),
  };
}
export function isWithin(root: string, path: string): boolean {
  const r = relative(root, path);
  return r !== '' && !r.startsWith(`..${sep}`) && r !== '..' && !r.startsWith(sep);
}
export async function readGrantedAudio(grant: FileGrant): Promise<Uint8Array> {
  const actual = await realpath(grant.canonicalPath);
  if (actual !== grant.canonicalPath || (grant.root && !isWithin(grant.root, actual)))
    throw new Error('Audio source location changed. Choose it again.');
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size < 44 || st.size > AUDIO_BYTE_LIMIT)
      throw new Error('Audio file exceeds the local import limit.');
    if (!sameIdentity(grant.identity, st))
      throw new Error('Audio source changed since it was selected. Choose it again.');
    const bytes = new Uint8Array(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(
        bytes,
        offset,
        Math.min(1024 * 1024, bytes.length - offset),
        offset,
      );
      if (read.bytesRead === 0)
        throw new Error('Audio source changed while reading. Choose it again.');
      offset += read.bytesRead;
    }
    const extra = await handle.read(new Uint8Array(1), 0, 1, bytes.length);
    const after = await handle.stat();
    const location = await realpath(grant.canonicalPath);
    if (
      extra.bytesRead ||
      !sameIdentity(grant.identity, after) ||
      location !== grant.canonicalPath ||
      (grant.root && !isWithin(grant.root, location))
    )
      throw new Error('Audio source changed while reading. Choose it again.');
    return bytes;
  } finally {
    await handle.close();
  }
}
export async function browseApprovedFolder(
  path: string,
): Promise<{ result: LibraryResult; grants: FileGrant[] }> {
  const root = await realpath(path);
  if (!(await lstat(root)).isDirectory()) throw new Error('Choose a folder.');
  const grants: FileGrant[] = [];
  let visited = 0,
    skipped = 0,
    truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) {
      truncated = true;
      return;
    }
    if (visited >= 5000 || grants.length >= 300) {
      truncated = true;
      return;
    }
    const canonical = await realpath(dir);
    if (canonical !== dir || (canonical !== root && !isWithin(root, canonical))) {
      skipped++;
      return;
    }
    const entries = await opendir(canonical);
    for await (const entry of entries) {
      if (++visited > 5000 || grants.length >= 300) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
        skipped++;
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        try {
          await walk(full, depth + 1);
        } catch {
          skipped++;
        }
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.wav') {
        try {
          grants.push(await grantAudio(full, 'approved-folder', root));
        } catch {
          skipped++;
        }
      }
    }
  };
  await walk(root, 0);
  return {
    grants,
    result: {
      folderName: basename(root),
      entries: grants.map(({ canonicalPath, root: _root, identity: _identity, ...rest }) => ({
        ...rest,
        relativeName: relative(root, canonicalPath),
      })),
      truncated,
      skipped,
    },
  };
}
