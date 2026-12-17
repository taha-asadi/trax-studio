import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  readFile,
  utimes,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  indexCatalog,
  inferCatalogTags,
  normalizeCatalogKeyQuery,
  SampleCatalog,
} from '../src/catalog/index';
import { encodeWav } from '../src/audio/wav';

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'trax-catalog-')));
  temporary.push(dir);
  const root = join(dir, 'samples');
  await mkdir(root);
  return { dir, root, dbPath: join(dir, 'private', 'catalog.sqlite') };
}
function wav(seed = 0) {
  return Buffer.from(
    encodeWav({
      sampleRate: 44100,
      frameCount: 4410,
      channels: [Float32Array.from({ length: 4410 }, (_, i) => Math.sin(i + seed) * 0.1)],
      format: 'synthetic-float32',
    }),
  );
}
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

describe('local sample catalog', () => {
  it('keeps filename declarations distinct from project folder context and ambiguous labels', () => {
    const sample = inferCatalogTags(
      'Templates/NITONIA - Mystery (Big Room EDM) [Template]/MYSTERY Fmin 130bpm Project/Kick LOOP  E 125 BPM.wav',
    );
    expect(sample.declaredBpm).toBe(125);
    expect(sample.declaredKey).toBe('E (mode unspecified)');
    expect(sample.tags).toContainEqual(
      expect.objectContaining({ category: 'context-bpm', value: '130', basis: 'folder' }),
    );
    expect(sample.tags).toContainEqual(
      expect.objectContaining({ category: 'context-key', value: 'F minor', basis: 'folder' }),
    );
    expect(sample.tags).toContainEqual(
      expect.objectContaining({ category: 'role', value: 'kick', basis: 'filename' }),
    );
    const ambiguous = inferCatalogTags('Bass Cmin Dmin 120bpm 128bpm.wav');
    expect(ambiguous.declaredBpm).toBeNull();
    expect(ambiguous.declaredKey).toBeNull();
    expect(inferCatalogTags('Project A 123/Bass 999bpm.wav').declaredBpm).toBeNull();
    expect(inferCatalogTags('A folder/Kick_123.wav').declaredBpm).toBeNull();
    expect(inferCatalogTags('A folder/A kick.wav').declaredKey).toBeNull();
    expect(inferCatalogTags('Bass 12.999bpm.wav').declaredBpm).toBeNull();
  });
  it('indexes bounded headers, preserves duplicate files, reuses unchanged entries and exposes no paths', async () => {
    const f = await fixture();
    const bytes = wav();
    const a = join(f.root, 'KICK LOOP 125BPM.wav');
    const b = join(f.root, 'Copy.wav');
    await writeFile(a, bytes);
    await writeFile(b, bytes);
    const first = await indexCatalog({ ...f, roots: [f.root] });
    expect(first.available).toBe(2);
    expect(first.measuredHeaders).toBe(2);
    expect(first.duplicateGroups).toBe(1);
    expect(first.duplicateCopies).toBe(2);
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    const result = catalog.search({ role: 'kick', declaredBpm: 125 });
    expect(result.total).toBe(1);
    expect(result.items[0].audio.durationSeconds).toBe(0.1);
    expect(result.items[0].duplicateCopies).toBe(2);
    expect(JSON.stringify(result)).not.toContain(f.root);
    expect(await catalog.resolveCatalogEntry(result.items[0].id)).toBe(a);
    catalog.close();
    expect(digest(await readFile(a))).toBe(digest(bytes));
    expect(digest(await readFile(b))).toBe(digest(bytes));
    const second = await indexCatalog({ ...f, roots: [f.root] });
    expect(second.lastScan?.reused).toBe(2);
    expect(second.lastScan?.headerBytesRead).toBe(0);
    expect(second.lastScan?.hashBytesRead).toBe(0);
  });
  it('refuses symlink roots, escapes and changed sources', async () => {
    const f = await fixture();
    const outside = join(f.dir, 'outside.wav');
    await writeFile(outside, wav());
    await symlink(outside, join(f.root, 'escape.wav'));
    await symlink(f.root, join(f.dir, 'linked-root'));
    await expect(indexCatalog({ ...f, roots: [join(f.dir, 'linked-root')] })).rejects.toThrow(
      /Symbolic links/,
    );
    const a = join(f.root, 'Real.wav');
    await writeFile(a, wav());
    const summary = await indexCatalog({ ...f, roots: [f.root] });
    expect(summary.available).toBe(1);
    expect(summary.lastScan?.skippedSymlinks).toBe(1);
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    const item = catalog.search().items[0];
    await writeFile(a, wav(4));
    await expect(catalog.resolveCatalogEntry(item.id)).rejects.toThrow(/changed/);
    await rm(a);
    await symlink(outside, a);
    await expect(catalog.resolveCatalogEntry(item.id)).rejects.toThrow(/Symbolic links/);
    catalog.close();
  });
  it('marks absent files only after a complete scan and resumes after a limit', async () => {
    const f = await fixture();
    await writeFile(join(f.root, 'one.wav'), wav());
    await writeFile(join(f.root, 'two.wav'), wav(2));
    let summary = await indexCatalog({ ...f, roots: [f.root], maxFiles: 1 });
    expect(summary.lastScan?.state).toBe('limited');
    expect(summary.available).toBe(1);
    summary = await indexCatalog({ ...f, roots: [f.root] });
    expect(summary.available).toBe(2);
    expect(summary.lastScan?.reused).toBe(1);
    await rm(join(f.root, 'one.wav'));
    summary = await indexCatalog({ ...f, roots: [f.root] });
    expect(summary.available).toBe(1);
    expect(summary.missing).toBe(1);
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    expect(catalog.search().total).toBe(1);
    catalog.close();
  });
  it('bounds duplicate hashing and does not merge files from partial fingerprints', async () => {
    const f = await fixture();
    const bytes = wav();
    await writeFile(join(f.root, 'one.wav'), bytes);
    await writeFile(join(f.root, 'two.wav'), bytes);
    let summary = await indexCatalog({ ...f, roots: [f.root], maxHashBytes: 0 });
    expect(summary.duplicateGroups).toBe(0);
    expect(summary.lastScan?.duplicateCandidatesUnverified).toBe(2);
    summary = await indexCatalog({ ...f, roots: [f.root], maxHashBytes: bytes.length * 2 });
    expect(summary.duplicateGroups).toBe(1);
    expect(summary.lastScan?.reused).toBe(2);
  });
  it('does not infer header facts from an audio filename and treats queries literally', async () => {
    const f = await fixture();
    await writeFile(join(f.root, 'Fake% 128bpm.wav'), 'not wav');
    await writeFile(join(f.root, 'ordinary.wav'), wav());
    await indexCatalog({ ...f, roots: [f.root] });
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    expect(catalog.search({ text: '%' }).total).toBe(1);
    expect(catalog.search({ text: "' OR 1=1" }).total).toBe(0);
    expect(catalog.search({ text: 'Fake' }).items[0].audio.status).toBe('invalid');
    expect(() => catalog.search({ limit: 101 })).toThrow();
    expect(() => catalog.search({ offset: -1 })).toThrow();
    expect(() => catalog.search({ text: 'x'.repeat(257) })).toThrow();
    expect(() => catalog.search({ declaredBpm: NaN })).toThrow();
    catalog.close();
  });
  it('cancels without losing checkpoints and rejects writing beside sources', async () => {
    const f = await fixture();
    await writeFile(join(f.root, 'one.wav'), wav());
    await expect(
      indexCatalog({ dbPath: join(f.root, 'catalog.sqlite'), roots: [f.root] }),
    ).rejects.toThrow(/outside/);
    const controller = new AbortController();
    controller.abort();
    const cancelled = await indexCatalog({ ...f, roots: [f.root], signal: controller.signal });
    expect(cancelled.lastScan?.state).toBe('cancelled');
    expect((await indexCatalog({ ...f, roots: [f.root] })).available).toBe(1);
  });
  it('detects content changes even when file size and mtime are restored', async () => {
    const f = await fixture();
    const file = join(f.root, 'one.wav');
    await writeFile(file, wav());
    await indexCatalog({ ...f, roots: [f.root] });
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    const item = catalog.search().items[0];
    const original = (await import('node:fs/promises')).stat;
    const stamp = await original(file);
    await writeFile(file, wav(9));
    await utimes(file, stamp.atime, stamp.mtime);
    await expect(catalog.resolveCatalogEntry(item.id)).rejects.toThrow(/changed/);
    catalog.close();
  });
});

describe('catalog header and duplicate integrity', () => {
  it('reads AIFF metadata without decoding payload and rejects corrupt chunk boundaries', async () => {
    const f = await fixture();
    const aiff = Buffer.alloc(54 + 200);
    aiff.write('FORM', 0);
    aiff.writeUInt32BE(aiff.length - 8, 4);
    aiff.write('AIFF', 8);
    aiff.write('COMM', 12);
    aiff.writeUInt32BE(18, 16);
    aiff.writeUInt16BE(1, 20);
    aiff.writeUInt32BE(100, 22);
    aiff.writeUInt16BE(16, 26);
    aiff.writeUInt16BE(16383 + 15, 28);
    aiff.writeUInt32BE(0xac440000, 30);
    aiff.writeUInt32BE(0, 34);
    aiff.write('SSND', 38);
    aiff.writeUInt32BE(208, 42);
    await writeFile(join(f.root, 'original.aif'), aiff);
    const broken = Buffer.from(aiff);
    broken.writeUInt32BE(9999, 42);
    await writeFile(join(f.root, 'broken.aif'), broken);
    await indexCatalog({ ...f, roots: [f.root] });
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    const metadata = catalog.search({ text: 'original' }).items[0].audio;
    expect(metadata).toMatchObject({
      status: 'measured-header',
      container: 'aiff',
      sampleRate: 44100,
      channels: 1,
      bits: 16,
    });
    expect(metadata.durationSeconds).toBeCloseTo(100 / 44100);
    expect(catalog.search({ text: 'broken' }).items[0].audio.status).toBe('invalid');
    catalog.close();
  });
  it('hashes the middle of matching duplicate candidates before grouping', async () => {
    const f = await fixture();
    const bytes = Buffer.from(
      encodeWav({
        sampleRate: 44100,
        frameCount: 50000,
        channels: [new Float32Array(50000)],
        format: 'synthetic-float32',
      }),
    );
    const changed = Buffer.from(bytes);
    changed[70000] = 42;
    await writeFile(join(f.root, 'same-endpoints.wav'), bytes);
    await writeFile(join(f.root, 'different-middle.wav'), changed);
    const summary = await indexCatalog({ ...f, roots: [f.root] });
    expect(summary.lastScan?.hashBytesRead).toBe(bytes.length * 2);
    expect(summary.duplicateGroups).toBe(0);
  });
  it('refuses an output symlink that would write back into the sample root', async () => {
    const f = await fixture();
    await symlink(f.root, join(f.dir, 'output-link'));
    await expect(
      indexCatalog({ dbPath: join(f.dir, 'output-link', 'catalog.sqlite'), roots: [f.root] }),
    ).rejects.toThrow(/symbolic links/);
  });
});

describe('catalog media authority', () => {
  it('requires a separate approved root even when a database claims a readable source', async () => {
    const f = await fixture();
    await writeFile(join(f.root, 'one.wav'), wav());
    await indexCatalog({ ...f, roots: [f.root] });
    const unapproved = new SampleCatalog(f.dbPath, { readOnly: true });
    const item = unapproved.search().items[0];
    await expect(unapproved.resolveCatalogEntry(item.id)).rejects.toThrow(/separately approved/);
    unapproved.close();
    const forged = new SampleCatalog(f.dbPath);
    const outside = join(f.dir, 'outside.wav');
    await writeFile(outside, wav());
    const row = forged.db.prepare('SELECT data FROM entries WHERE id=?').get(item.id) as {
      data: string;
    };
    const record = JSON.parse(row.data);
    record.path = outside;
    record.root = f.dir;
    forged.db.prepare('UPDATE entries SET data=? WHERE id=?').run(JSON.stringify(record), item.id);
    forged.close();
    const approved = new SampleCatalog(f.dbPath, { readOnly: true, approvedRoots: [f.root] });
    await expect(approved.resolveCatalogEntry(item.id)).rejects.toThrow(/separately approved/);
    approved.close();
  });
});

describe('catalog durable interruption', () => {
  it('keeps completed records when cancellation arrives during a scan', async () => {
    const f = await fixture();
    const bytes = wav();
    await Promise.all(
      Array.from({ length: 102 }, (_, i) =>
        writeFile(join(f.root, `${String(i).padStart(3, '0')}.wav`), bytes),
      ),
    );
    const controller = new AbortController();
    const interrupted = await indexCatalog({
      ...f,
      roots: [f.root],
      maxHashBytes: 0,
      signal: controller.signal,
      onProgress(progress) {
        if (progress.visited === 100) controller.abort();
      },
    });
    expect(interrupted.lastScan?.state).toBe('cancelled');
    expect(interrupted.available).toBe(100);
    const resumed = await indexCatalog({ ...f, roots: [f.root], maxHashBytes: 0 });
    expect(resumed.lastScan?.reused).toBe(100);
    expect(resumed.available).toBe(102);
  });
});

describe('catalog schema boundary', () => {
  it('leaves unrelated SQLite databases unchanged even at the same schema version', async () => {
    const f = await fixture();
    const { DatabaseSync } = await import('node:sqlite');
    const unrelated = join(f.dir, 'other.sqlite');
    const db = new DatabaseSync(unrelated);
    db.exec('CREATE TABLE private_data(value TEXT); PRAGMA user_version=1;');
    db.close();
    const before = digest(await readFile(unrelated));
    expect(() => new SampleCatalog(unrelated)).toThrow(/not a supported/);
    expect(digest(await readFile(unrelated))).toBe(before);
  });
});

describe('typed catalog key notation', () => {
  it('normalizes explicit modes but does not invent mode or enharmonic equivalence', () => {
    for (const input of ['F#m', 'F#min', 'F#minor', 'F# minor', 'f♯ minor'])
      expect(normalizeCatalogKeyQuery(input)).toBe('F# minor');
    expect(normalizeCatalogKeyQuery('CM')).toBe('C major');
    expect(normalizeCatalogKeyQuery('Cmaj')).toBe('C major');
    expect(normalizeCatalogKeyQuery('C')).toBe('C (mode unspecified)');
    expect(normalizeCatalogKeyQuery('C (mode unspecified)')).toBe('C (mode unspecified)');
    expect(normalizeCatalogKeyQuery('B♭m')).toBe('Bb minor');
    expect(normalizeCatalogKeyQuery('A#m')).toBe('A# minor');
  });
  it('finds common minor notation while distinguishing an unspecified mode from explicit major', async () => {
    const f = await fixture();
    for (const name of ['Bass F#m 128bpm.wav', 'Bass Cmaj 128bpm.wav', 'Bass C 128bpm.wav'])
      await writeFile(join(f.root, name), wav());
    await indexCatalog({ ...f, roots: [f.root] });
    const catalog = new SampleCatalog(f.dbPath, { readOnly: true });
    expect(catalog.search({ declaredKey: 'F#m' }).total).toBe(1);
    expect(catalog.search({ declaredKey: 'F#minor' }).items[0].id).toBe(
      catalog.search({ declaredKey: 'F# minor' }).items[0].id,
    );
    expect(catalog.search({ declaredKey: 'C' }).items[0].declaredKey).toBe('C (mode unspecified)');
    expect(catalog.search({ declaredKey: 'Cmajor' }).items[0].declaredKey).toBe('C major');
    catalog.close();
  });
});

describe('catalog independent volume grants', () => {
  it('keeps an available approved collection usable when another approved volume is absent', async () => {
    const f = await fixture();
    const source = join(f.root, 'one.wav');
    await writeFile(source, wav());
    await indexCatalog({ ...f, roots: [f.root] });
    const catalog = new SampleCatalog(f.dbPath, {
      readOnly: true,
      approvedRoots: [join(f.dir, 'disconnected-volume'), f.root],
    });
    await expect(catalog.resolveCatalogEntry(catalog.search().items[0].id)).resolves.toBe(source);
    catalog.close();
  });
});
