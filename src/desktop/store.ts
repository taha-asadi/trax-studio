import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EngineState, Journal } from '../contracts';

export class LocalStore implements Journal {
  private db: DatabaseSync;
  constructor(path: string) {
    if (existsSync(path)) {
      const inspection = new DatabaseSync(path, { readOnly: true });
      try {
        const version = inspection.prepare('PRAGMA user_version').get() as { user_version: number };
        if (version.user_version > 1)
          throw new Error(
            'This history was created by a newer TRAX version. It has not been changed.',
          );
      } finally {
        inspection.close();
      }
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version.user_version > 1)
        throw new Error(
          'This history was created by a newer TRAX version. It has not been changed.',
        );
      const tables = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      if (tables.some((table) => table.name !== 'records'))
        throw new Error('Unrecognized local history schema. It has not been changed.');
      if (tables.length) {
        const columns = this.db.prepare('PRAGMA table_info(records)').all() as {
          name: string;
          type: string;
          pk: number;
          notnull: number;
        }[];
        if (
          columns.length !== 3 ||
          columns[0]?.name !== 'key' ||
          columns[0]?.type !== 'TEXT' ||
          columns[0]?.pk !== 1 ||
          columns[1]?.name !== 'value' ||
          columns[1]?.type !== 'TEXT' ||
          columns[1]?.notnull !== 1 ||
          columns[2]?.name !== 'updated_at' ||
          columns[2]?.type !== 'TEXT' ||
          columns[2]?.notnull !== 1
        )
          throw new Error(
            'Local history schema is incomplete or unsupported. It has not been changed.',
          );
      } else if (version.user_version === 1)
        throw new Error('Local history schema is incomplete. It has not been changed.');
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL); PRAGMA user_version=1; COMMIT;',
        );
      } catch (error) {
        this.db.exec('ROLLBACK;');
        throw error;
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  get<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM records WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }
  set(key: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO records(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }
  async load(): Promise<EngineState | null> {
    return this.get<EngineState>('engine');
  }
  async save(state: EngineState): Promise<void> {
    this.set('engine', state);
  }
  close(): void {
    this.db.close();
  }
}
