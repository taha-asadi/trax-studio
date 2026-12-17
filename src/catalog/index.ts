import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync, lstatSync } from 'node:fs';
import { opendir, lstat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  assertPlainPath,
  candidateFingerprint,
  contained,
  fileStamp,
  hashSource,
  openSource,
  readAudioHeader,
  sameStamp,
} from './files';
import { inferCatalogTags, normalizeCatalogKeyQuery } from './tags';
import type {
  CatalogItem,
  CatalogQuery,
  CatalogSearchResult,
  CatalogSummary,
  FileStamp,
  ScanProgress,
} from './types';
export type * from './types';
export { inferCatalogTags, normalizeCatalogKeyQuery } from './tags';

interface PrivateRecord extends CatalogItem {
  path: string;
  root: string;
  stamp: FileStamp;
  candidate: string;
  contentHash: string | null;
}
interface Row {
  data: string;
  availability: 'available' | 'missing';
  duplicateCopies: number;
}
const extensions = new Set(['.wav', '.aif', '.aiff', '.mp3', '.flac', '.m4a', '.ogg']);
const integer = (value: number, min: number, max: number, name: string): number => {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
};
function publicItem(row: Row): CatalogItem {
  const item = JSON.parse(row.data) as PrivateRecord;
  return {
    id: item.id,
    name: item.name,
    pack: item.pack,
    extension: item.extension,
    bytes: item.bytes,
    tags: item.tags,
    declaredBpm: item.declaredBpm,
    declaredKey: item.declaredKey,
    audio: item.audio,
    duplicateGroupId: row.duplicateCopies > 1 ? item.contentHash : null,
    duplicateCopies: row.duplicateCopies,
    availability: row.availability,
    unknowns: item.unknowns,
  };
}
/** Main-process-only catalog. Public search results deliberately omit media paths. */
export class SampleCatalog {
  readonly db: DatabaseSync;
  constructor(
    readonly path: string,
    private readonly options: { readOnly?: boolean; approvedRoots?: string[] } = {},
  ) {
    let checkedPath: string = sep;
    for (const part of resolve(path).split(sep).filter(Boolean)) {
      checkedPath = join(checkedPath, part);
      if (existsSync(checkedPath) && lstatSync(checkedPath).isSymbolicLink())
        throw new Error('Catalog paths may not contain symbolic links.');
    }
    if (!options.readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const existed = existsSync(path);
    this.db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
    try {
      const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version;
      if (version !== 1 && (version !== 0 || existed))
        throw new Error('Unsupported sample catalog version.');
      if (existed) {
        const tables = this.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as { name: string }[];
        if (tables.map((table) => table.name).join(',') !== 'entries,metadata,tags')
          throw new Error('This file is not a supported TRAX sample catalog.');
        const columns = this.db.prepare('PRAGMA table_info(entries)').all() as { name: string }[];
        if (
          columns.map((column) => column.name).join(',') !==
          'id,root,path,name,pack,search,bpm,key,candidate,hash,bytes,measured,data,availability,seen'
        )
          throw new Error('Sample catalog schema is incomplete or unsupported.');
      }
      if (!options.readOnly) {
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, root TEXT NOT NULL, path TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pack TEXT NOT NULL, search TEXT NOT NULL, bpm REAL, key TEXT, candidate TEXT NOT NULL, hash TEXT, bytes INTEGER NOT NULL, measured INTEGER NOT NULL, data TEXT NOT NULL, availability TEXT NOT NULL, seen TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS entries_root ON entries(root);
          CREATE INDEX IF NOT EXISTS entries_candidate ON entries(candidate);
          CREATE INDEX IF NOT EXISTS entries_hash ON entries(hash);
          CREATE TABLE IF NOT EXISTS tags (id TEXT NOT NULL, category TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id,category,value));
          CREATE INDEX IF NOT EXISTS tags_lookup ON tags(category,value,id);
          CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, data TEXT NOT NULL);
          PRAGMA user_version=1;`);
        chmodSync(path, 0o600);
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
  search(query: CatalogQuery = {}): CatalogSearchResult {
    const limit = integer(query.limit ?? 40, 1, 100, 'search limit');
    const offset = integer(query.offset ?? 0, 0, 1000000, 'search offset');
    const values: (string | number)[] = [];
    const clauses = ["e.availability='available'"];
    if (query.text !== undefined) {
      if (typeof query.text !== 'string' || query.text.length > 256)
        throw new Error('Search text must contain at most 256 characters.');
      for (const word of query.text
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 12)) {
        clauses.push("e.search LIKE ? ESCAPE '\\'");
        values.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
      }
    }
    for (const category of ['role', 'kind', 'genre'] as const)
      if (query[category] !== undefined) {
        const value = query[category]!;
        if (typeof value !== 'string' || value.length > 80) throw new Error('Invalid tag filter.');
        clauses.push(
          'EXISTS (SELECT 1 FROM tags t WHERE t.id=e.id AND t.category=? AND t.value=?)',
        );
        values.push(category, value);
      }
    if (query.declaredBpm !== undefined) {
      if (!Number.isFinite(query.declaredBpm) || query.declaredBpm < 30 || query.declaredBpm > 300)
        throw new Error('Invalid tempo filter.');
      clauses.push('e.bpm=?');
      values.push(query.declaredBpm);
    }
    if (query.declaredKey !== undefined) {
      if (typeof query.declaredKey !== 'string' || query.declaredKey.length > 40)
        throw new Error('Invalid key filter.');
      clauses.push('e.key=?');
      values.push(normalizeCatalogKeyQuery(query.declaredKey));
    }
    const where = clauses.join(' AND ');
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM entries e WHERE ${where}`).get(...values) as {
        count: number;
      }
    ).count;
    const rows = this.db
      .prepare(
        `SELECT e.data,e.availability,CASE WHEN e.hash IS NULL THEN 1 ELSE (SELECT COUNT(*) FROM entries d WHERE d.hash=e.hash AND d.availability='available') END AS duplicateCopies FROM entries e WHERE ${where} ORDER BY e.name COLLATE NOCASE,e.id LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset) as unknown as Row[];
    return { total, items: rows.map(publicItem) };
  }
  summary(): CatalogSummary {
    const counts = this.db
      .prepare(
        "SELECT COUNT(*) AS available,COALESCE(SUM(bytes),0) AS bytes,COALESCE(SUM(measured),0) AS measuredHeaders FROM entries WHERE availability='available'",
      )
      .get() as unknown as Pick<CatalogSummary, 'available' | 'bytes' | 'measuredHeaders'>;
    const missing = (
      this.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE availability='missing'").get() as {
        n: number;
      }
    ).n;
    const duplicates = this.db
      .prepare(
        "SELECT COUNT(*) AS duplicateGroups,COALESCE(SUM(n),0) AS duplicateCopies FROM (SELECT COUNT(*) n FROM entries WHERE hash IS NOT NULL AND availability='available' GROUP BY hash HAVING COUNT(*)>1)",
      )
      .get() as unknown as Pick<CatalogSummary, 'duplicateGroups' | 'duplicateCopies'>;
    const progress = this.db.prepare("SELECT data FROM metadata WHERE key='last-scan'").get() as
      { data: string } | undefined;
    return {
      ...counts,
      missing,
      ...duplicates,
      lastScan: progress ? JSON.parse(progress.data) : null,
    };
  }
  /** Returns only a revalidated source path. Call this only in the host's existing file-grant flow. */
  async resolveCatalogEntry(id: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid catalog entry.');
    const row = this.db
      .prepare("SELECT data FROM entries WHERE id=? AND availability='available'")
      .get(id) as { data: string } | undefined;
    if (!row) throw new Error('Catalog source is unavailable.');
    const entry = JSON.parse(row.data) as PrivateRecord;
    const candidates = (this.options.approvedRoots ?? []).filter(
      (root) => contained(root, entry.root) && contained(root, entry.path),
    );
    const roots = await Promise.allSettled(candidates.map(assertPlainPath));
    const approvedRoots = roots.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    if (!approvedRoots.some((root) => contained(root, entry.root) && contained(root, entry.path)))
      throw new Error('Catalog media needs an available, separately approved sample root.');
    const handle = await openSource(entry.root, entry.path);
    try {
      if (!sameStamp(fileStamp(await handle.stat()), entry.stamp))
        throw new Error('Catalog source changed. Reindex before using it.');
      const fingerprint = await candidateFingerprint(handle, entry.bytes, () => {});
      if (
        fingerprint !== entry.candidate ||
        !sameStamp(fileStamp(await handle.stat()), entry.stamp)
      )
        throw new Error('Catalog source changed. Reindex before using it.');
      return entry.path;
    } finally {
      await handle.close();
    }
  }
}
export interface IndexCatalogOptions {
  dbPath: string;
  roots: string[];
  signal?: AbortSignal;
  maxFiles?: number;
  maxHashBytes?: number;
  onProgress?: (progress: ScanProgress) => void;
}
export async function indexCatalog(options: IndexCatalogOptions): Promise<CatalogSummary> {
  const maxFiles = integer(options.maxFiles ?? 100000, 1, 1000000, 'file limit');
  const maxHashBytes = integer(
    options.maxHashBytes ?? 512 * 1024 * 1024,
    0,
    64 * 1024 ** 3,
    'hash budget',
  );
  if (!options.roots.length || options.roots.length > 32)
    throw new Error('Select between one and 32 explicit roots.');
  const roots = [...new Set(await Promise.all(options.roots.map(assertPlainPath)))].sort();
  for (const root of roots)
    if (!(await lstat(root)).isDirectory()) throw new Error('Catalog root is not a directory.');
  const selectedRoots = roots.filter(
    (root) => !roots.some((parent) => parent !== root && contained(parent, root)),
  );
  if (selectedRoots.some((root) => contained(root, resolve(options.dbPath))))
    throw new Error('Write the catalog outside the original sample roots.');
  const catalog = new SampleCatalog(options.dbPath);
  const db = catalog.db;
  const progress: ScanProgress = {
    scanId: randomUUID(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    state: 'running',
    visited: 0,
    indexed: 0,
    reused: 0,
    skippedSymlinks: 0,
    errors: 0,
    headerBytesRead: 0,
    hashBytesRead: 0,
    duplicateCandidatesUnverified: 0,
  };
  const checkpoint = () => {
    db.prepare(
      "INSERT INTO metadata(key,data) VALUES('last-scan',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
    ).run(JSON.stringify(progress));
    options.onProgress?.({ ...progress });
  };
  const headerCount = (bytes: number) => {
    progress.headerBytesRead += bytes;
  };
  const hashCount = (bytes: number) => {
    progress.hashBytesRead += bytes;
  };
  let limited = false;
  let fatalError: unknown;
  async function walk(root: string, dir: string): Promise<void> {
    options.signal?.throwIfAborted();
    if ((await assertPlainPath(dir)) !== dir) throw new Error('Directory path changed.');
    const directory = await opendir(dir);
    for await (const item of directory) {
      options.signal?.throwIfAborted();
      if (limited) break;
      if (item.isSymbolicLink()) {
        progress.skippedSymlinks++;
        continue;
      }
      if (item.name.startsWith('.')) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) {
        try {
          await walk(root, path);
        } catch (error) {
          if (options.signal?.aborted) throw error;
          progress.errors++;
        }
        continue;
      }
      if (!item.isFile() || !extensions.has(extname(item.name).toLowerCase())) continue;
      if (progress.visited >= maxFiles) {
        limited = true;
        break;
      }
      progress.visited++;
      try {
        const stamp = fileStamp(await lstat(path));
        const oldRow = db.prepare('SELECT data FROM entries WHERE path=?').get(path) as
          { data: string } | undefined;
        const old = oldRow ? (JSON.parse(oldRow.data) as PrivateRecord) : null;
        if (old && sameStamp(old.stamp, stamp)) {
          db.prepare("UPDATE entries SET seen=?,availability='available' WHERE id=?").run(
            progress.scanId,
            old.id,
          );
          progress.reused++;
        } else {
          const handle = await openSource(root, path);
          try {
            const startStamp = fileStamp(await handle.stat());
            const audio = await readAudioHeader(handle, startStamp.size, headerCount);
            const candidate = await candidateFingerprint(handle, startStamp.size, headerCount);
            if (!sameStamp(startStamp, fileStamp(await handle.stat())))
              throw new Error('Source changed during indexing.');
            const tags = inferCatalogTags(relative(root, path));
            const entry: PrivateRecord = {
              id: createHash('sha256').update(path).digest('hex'),
              name: basename(path),
              extension: extname(path).toLowerCase(),
              bytes: startStamp.size,
              ...tags,
              audio,
              path,
              root,
              stamp: startStamp,
              candidate,
              contentHash: null,
              duplicateGroupId: null,
              duplicateCopies: 1,
              availability: 'available',
            };
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                `INSERT INTO entries(id,root,path,name,pack,search,bpm,key,candidate,hash,bytes,measured,data,availability,seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?) ON CONFLICT(id) DO UPDATE SET root=excluded.root,name=excluded.name,pack=excluded.pack,search=excluded.search,bpm=excluded.bpm,key=excluded.key,candidate=excluded.candidate,hash=NULL,bytes=excluded.bytes,measured=excluded.measured,data=excluded.data,availability='available',seen=excluded.seen`,
              ).run(
                entry.id,
                root,
                path,
                entry.name,
                entry.pack,
                [entry.name, entry.pack, ...entry.tags.map((t) => t.value)]
                  .join(' ')
                  .normalize('NFC')
                  .toLowerCase(),
                entry.declaredBpm,
                entry.declaredKey,
                candidate,
                null,
                entry.bytes,
                audio.status === 'measured-header' ? 1 : 0,
                JSON.stringify(entry),
                progress.scanId,
              );
              db.prepare('DELETE FROM tags WHERE id=?').run(entry.id);
              for (const tag of entry.tags)
                db.prepare('INSERT OR IGNORE INTO tags(id,category,value) VALUES(?,?,?)').run(
                  entry.id,
                  tag.category,
                  tag.value,
                );
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
            progress.indexed++;
          } finally {
            await handle.close();
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        progress.errors++;
      }
      if (progress.visited % 100 === 0) checkpoint();
    }
  }
  try {
    checkpoint();
    for (const root of selectedRoots) {
      await walk(root, root);
      if (limited) break;
    }
    if (!limited && !progress.errors)
      for (const root of selectedRoots)
        db.prepare("UPDATE entries SET availability='missing' WHERE root=? AND seen<>?").run(
          root,
          progress.scanId,
        );
    const candidates = db
      .prepare(
        "SELECT data FROM entries WHERE availability='available' AND hash IS NULL AND candidate IN (SELECT candidate FROM entries WHERE availability='available' GROUP BY candidate HAVING COUNT(*)>1) ORDER BY bytes,id",
      )
      .all() as unknown as { data: string }[];
    for (const row of candidates) {
      options.signal?.throwIfAborted();
      const entry = JSON.parse(row.data) as PrivateRecord;
      if (
        !selectedRoots.includes(entry.root) ||
        entry.bytes > maxHashBytes - progress.hashBytesRead
      ) {
        progress.duplicateCandidatesUnverified++;
        continue;
      }
      try {
        const handle = await openSource(entry.root, entry.path);
        try {
          if (!sameStamp(fileStamp(await handle.stat()), entry.stamp))
            throw new Error('Duplicate candidate changed.');
          entry.contentHash = await hashSource(handle, entry.bytes, hashCount, options.signal);
          if (!sameStamp(fileStamp(await handle.stat()), entry.stamp))
            throw new Error('Duplicate candidate changed.');
          db.prepare('UPDATE entries SET hash=?,data=? WHERE id=?').run(
            entry.contentHash,
            JSON.stringify(entry),
            entry.id,
          );
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        progress.errors++;
      }
    }
    progress.state = limited || progress.errors ? 'limited' : 'complete';
  } catch (error) {
    if (options.signal?.aborted) progress.state = 'cancelled';
    else {
      progress.state = 'limited';
      progress.errors++;
      fatalError = error;
    }
  } finally {
    progress.finishedAt = new Date().toISOString();
    try {
      checkpoint();
    } catch (error) {
      catalog.close();
      throw error;
    }
  }
  try {
    if (fatalError) throw fatalError;
    return catalog.summary();
  } finally {
    catalog.close();
  }
}
