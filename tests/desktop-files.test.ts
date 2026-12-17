import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  rename,
  symlink,
  realpath,
  truncate,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AUDIO_BYTE_LIMIT,
  browseApprovedFolder,
  grantAudio,
  isWithin,
  readGrantedAudio,
} from '../src/desktop/files';
import { encodeWav } from '../src/audio';

let area: string;
const wav = () =>
  new Uint8Array(
    encodeWav({
      sampleRate: 8000,
      frameCount: 32,
      channels: [new Float32Array(32)],
      format: 'synthetic-float32',
    }),
  );
beforeEach(async () => {
  area = await realpath(await mkdtemp(join(tmpdir(), 'trax-files-test-')));
});
afterEach(async () => {
  await rm(area, { recursive: true, force: true });
});
describe('file capability grants', () => {
  it('reads exactly a selected WAV and keeps file identity in the private grant', async () => {
    const path = join(area, 'source.wav');
    await writeFile(path, wav());
    const grant = await grantAudio(path, 'user-imported');
    expect(await readGrantedAudio(grant)).toEqual(wav());
    expect(grant.canonicalPath).toBe(path);
    expect(grant.identity.size).toBe(wav().length);
  });
  it('rejects traversal, sibling prefixes, symlink escapes and unsupported files', async () => {
    const root = join(area, 'approved'),
      outside = join(area, 'approved-sibling');
    await mkdir(root);
    await mkdir(outside);
    const secret = join(outside, 'outside.wav');
    await writeFile(secret, wav());
    await symlink(secret, join(root, 'linked.wav'));
    expect(isWithin(root, root)).toBe(false);
    expect(isWithin(root, secret)).toBe(false);
    expect(isWithin(root, join(root, '..', 'approved-sibling', 'outside.wav'))).toBe(false);
    await expect(grantAudio(join(root, 'linked.wav'), 'approved-folder', root)).rejects.toThrow(
      /outside/,
    );
    await writeFile(join(root, 'not-audio.txt'), wav());
    await expect(grantAudio(join(root, 'not-audio.txt'), 'user-imported')).rejects.toThrow(/WAV/);
  });
  it('binds file identity and rejects same-name replacements, changed bytes and old unbound grants', async () => {
    const path = join(area, 'source.wav');
    await writeFile(path, wav());
    const grant = await grantAudio(path, 'user-imported');
    await rename(path, join(area, 'old.wav'));
    await writeFile(path, wav());
    await expect(readGrantedAudio(grant)).rejects.toThrow(/changed/);
    const current = await grantAudio(path, 'user-imported');
    const changed = wav();
    changed[50] = 77;
    await writeFile(path, changed);
    await expect(readGrantedAudio(current)).rejects.toThrow(/changed/);
    const legacy = { ...(await grantAudio(path, 'user-imported')), identity: undefined };
    await expect(readGrantedAudio(legacy as unknown as typeof grant)).rejects.toThrow(/changed/);
  });
  it('rechecks canonical ancestry when a granted folder is replaced by a symlink', async () => {
    const root = join(area, 'approved'),
      outside = join(area, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(root, 'source.wav'), wav());
    await writeFile(join(outside, 'source.wav'), wav());
    const grant = await grantAudio(join(root, 'source.wav'), 'approved-folder', root);
    await rename(root, join(area, 'old-approved'));
    await symlink(outside, root);
    await expect(readGrantedAudio(grant)).rejects.toThrow(/location changed/);
  });
  it('checks min/max size before granting or reading without allocating a huge file', async () => {
    const path = join(area, 'large.wav');
    await writeFile(path, wav());
    const grant = await grantAudio(path, 'user-imported');
    await truncate(path, AUDIO_BYTE_LIMIT + 1);
    await expect(grantAudio(path, 'user-imported')).rejects.toThrow(/128 MB/);
    await expect(readGrantedAudio(grant)).rejects.toThrow(/limit/);
    await truncate(path, 12);
    await expect(grantAudio(path, 'user-imported')).rejects.toThrow(/44 bytes/);
  });
});
describe('explicit folder browsing', () => {
  it('includes only bounded local WAV files and never exposes canonical paths or identity', async () => {
    await mkdir(join(area, 'sounds'));
    await writeFile(join(area, 'sounds', 'Hat.WAV'), wav());
    await writeFile(join(area, '.hidden.wav'), wav());
    await writeFile(join(area, 'notes.txt'), 'private not audio');
    await symlink(join(area, 'sounds'), join(area, 'loop'));
    await symlink(join(area, 'sounds', 'Hat.WAV'), join(area, 'shortcut.wav'));
    const result = await browseApprovedFolder(area);
    expect(result.grants).toHaveLength(1);
    expect(result.result.entries[0]!.relativeName).toBe('sounds/Hat.WAV');
    expect(JSON.stringify(result.result)).not.toContain(area);
    expect(result.result.entries[0]).not.toHaveProperty('identity');
    expect(result.result.skipped).toBe(3);
    expect(await readGrantedAudio(result.grants[0]!)).toEqual(wav());
    expect(await readFile(join(area, 'notes.txt'), 'utf8')).toBe('private not audio');
  });
  it('stops at 300 WAV grants and marks truncation', async () => {
    await Promise.all(
      Array.from({ length: 301 }, (_, i) => writeFile(join(area, `${i}.wav`), wav())),
    );
    const result = await browseApprovedFolder(area);
    expect(result.grants).toHaveLength(300);
    expect(result.result.truncated).toBe(true);
  });
  it('stops nested folder descent after depth four', async () => {
    const deep = join(area, 'a', 'b', 'c', 'd', 'e');
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'deep.wav'), wav());
    const result = await browseApprovedFolder(area);
    expect(result.grants).toHaveLength(0);
    expect(result.result.truncated).toBe(true);
  });
});
