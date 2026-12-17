import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStore } from '../src/desktop/store';
import { Engine, FixtureHost, defaultIntent } from '../src/engine';
import type { EngineState } from '../src/contracts';

let area: string, path: string;
beforeEach(async () => {
  area = await mkdtemp(join(tmpdir(), 'trax-store-test-'));
  path = join(area, 'history.sqlite');
});
afterEach(async () => {
  await rm(area, { recursive: true, force: true });
});
describe('durable SQLite local history', () => {
  it('creates schema v1 and persists structured values through a real close/reopen', async () => {
    let store = new LocalStore(path);
    store.set('preferences', { genre: 'tech-house', note: 'Keep my source', reducedMotion: true });
    await store.save({ schemaVersion: 1, plans: [], tasks: [] });
    store.close();
    store = new LocalStore(path);
    try {
      expect(store.get('preferences')).toEqual({
        genre: 'tech-house',
        note: 'Keep my source',
        reducedMotion: true,
      });
      expect(await store.load()).toEqual({ schemaVersion: 1, plans: [], tasks: [] });
      expect(store.get('missing')).toBeNull();
    } finally {
      store.close();
    }
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    } finally {
      inspect.close();
    }
  });
  it('persists a real engine plan/task and fixture receipt history through restart', async () => {
    let store = new LocalStore(path);
    const host = new FixtureHost(undefined, [], {
        onPersist: async (value) => store.set('fixture', value),
      }),
      engine = new Engine(host, store);
    await engine.init();
    const plan = await engine.plan(defaultIntent());
    await engine.apply(plan.id);
    const before = await engine.snapshot();
    store.close();
    store = new LocalStore(path);
    try {
      const fixture = store.get<ReturnType<FixtureHost['exportState']>>('fixture')!;
      const restarted = new Engine(new FixtureHost(fixture.session, fixture.receipts), store);
      await restarted.init();
      const after = await restarted.snapshot();
      expect(after.tasks[0]!.status).toBe('verified');
      expect(after.tasks[0]!.receipts).toEqual(before.tasks[0]!.receipts);
      expect(after.session).toEqual(before.session);
    } finally {
      store.close();
    }
  });
  it('migrates recognized legacy version zero without losing its records', () => {
    const legacy = new DatabaseSync(path);
    legacy.exec(
      'CREATE TABLE records (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL)',
    );
    legacy
      .prepare('INSERT INTO records VALUES(?,?,?)')
      .run('preferences', '{"genre":"trance"}', '2026-09-01');
    legacy.close();
    const store = new LocalStore(path);
    try {
      expect(store.get('preferences')).toEqual({ genre: 'trance' });
    } finally {
      store.close();
    }
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    } finally {
      inspect.close();
    }
  });
  it('refuses future schemas without changing database bytes or journal mode', async () => {
    const future = new DatabaseSync(path);
    future.exec(
      "CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES('preserve'); PRAGMA user_version=99;",
    );
    future.close();
    const before = await readFile(path);
    expect(() => new LocalStore(path)).toThrow(/newer TRAX/);
    expect(await readFile(path)).toEqual(before);
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      expect(inspect.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual({ user_version: 99 });
    } finally {
      inspect.close();
    }
  });
  it('refuses unknown or incomplete schemas without upgrading or silently repairing them', () => {
    const broken = new DatabaseSync(path);
    broken.exec('CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT);');
    broken.close();
    expect(() => new LocalStore(path)).toThrow(/incomplete or unsupported/);
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 });
      expect(inspect.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    } finally {
      inspect.close();
    }
  });
  it('does not silently reset corrupted stored JSON', async () => {
    const store = new LocalStore(path);
    store.close();
    const damaged = new DatabaseSync(path);
    damaged.prepare('INSERT INTO records VALUES(?,?,?)').run('engine', 'broken JSON', 'today');
    damaged.close();
    const reopened = new LocalStore(path);
    try {
      await expect(reopened.load()).rejects.toThrow();
    } finally {
      reopened.close();
    }
  });
  it('uses bound keys so instruction-like keys remain ordinary data', () => {
    const store = new LocalStore(path);
    try {
      const key = "x'); DROP TABLE records; --";
      store.set(key, { value: 'safe' });
      expect(store.get(key)).toEqual({ value: 'safe' });
      store.set('engine', { schemaVersion: 1, plans: [], tasks: [] } satisfies EngineState);
      expect(store.get('engine')).not.toBeNull();
    } finally {
      store.close();
    }
  });
});
