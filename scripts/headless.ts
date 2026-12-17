/** Reproducible real engine workflow with file-backed restart, independent of Electron/UI. */
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import type { EngineState, Journal, ProducerIntent } from '../src/contracts';
import {
  copy,
  createFixtureSession,
  defaultIntent,
  Engine,
  FixtureHost,
  type FixtureState,
} from '../src/engine';

const started = performance.now();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'artifacts/headless-state');
await mkdir(output, { recursive: true });
async function atomicWrite(path: string, value: unknown): Promise<void> {
  const temporary = path + '.pending',
    handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}
class FileJournal implements Journal {
  constructor(private readonly path: string) {}
  async load(): Promise<EngineState | null> {
    try {
      return JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  async save(state: EngineState): Promise<void> {
    await atomicWrite(this.path, state);
  }
}
const journalPath = resolve(output, 'journal.json'),
  hostPath = resolve(output, 'host.json');
// Each invocation deliberately creates a new original fixture, never reuses a human host.
await atomicWrite(journalPath, { schemaVersion: 1, plans: [], tasks: [] });
const original = createFixtureSession();
await atomicWrite(hostPath, { session: original, receipts: [] });
const journal = new FileJournal(journalPath);
let host = new FixtureHost(original, [], { onPersist: (state) => atomicWrite(hostPath, state) });
let engine = new Engine(host, journal);
await engine.init();
const checks: { name: string; passed: boolean; detail: string }[] = [];
const plan = await engine.plan(defaultIntent(original));
assert.equal(plan.status, 'ready');
const task = await engine.apply(plan.id);
assert.equal(task.status, 'verified');
assert.equal(task.receipts.length, 11);
assert.deepEqual(
  (await host.read()).clips.filter((c) => !c.ownerTaskId),
  original.clips,
);
checks.push({
  name: 'Two-pass development',
  passed: true,
  detail: '11 additive clips; original six retained exactly; hats present only in the second pass.',
});

const saved = JSON.parse(await readFile(hostPath, 'utf8')) as FixtureState;
host = new FixtureHost(saved.session, saved.receipts, {
  onPersist: (state) => atomicWrite(hostPath, state),
});
engine = new Engine(host, new FileJournal(journalPath));
await engine.init();
assert.equal((await engine.snapshot()).tasks[0]!.status, 'verified');
assert.equal((await engine.snapshot()).session.clips.length, 17);
checks.push({
  name: 'Headless process-state reload',
  passed: true,
  detail: 'A new host and engine reloaded the durable journal, candidate and receipts from disk.',
});

const auto: ProducerIntent = {
  ...defaultIntent(),
  workflow: 'automation',
  trackIds: ['pad'],
  protectedTrackIds: [],
  variations: [],
  destination: { start: 64, end: 96, unit: 'beats' },
  instruction: 'Open the candidate pad filter and reset at the end.',
  automation: {
    trackId: 'pad',
    deviceId: 'pad-filter',
    parameterId: 'cutoff',
    from: 0.25,
    to: 0.85,
    resetTo: 1,
  },
};
const autoPlan = await engine.plan(auto);
assert.equal(autoPlan.status, 'ready');
assert.equal((await engine.apply(autoPlan.id)).status, 'verified');
assert.equal((await host.read()).automation[0]!.points.at(-1)!.value, 1);
assert.equal((await engine.restore(autoPlan.taskId)).status, 'restored');
checks.push({
  name: 'Scoped existing-effect automation',
  passed: true,
  detail:
    'Added an explicit fixture parameter curve with baseline reset; verified and removed only that curve.',
});

for (const workflow of ['intro', 'outro', 'contrast'] as const) {
  const intent = defaultIntent();
  intent.workflow = workflow;
  intent.destination = { start: 192, end: 256, unit: 'beats' };
  intent.variations = [{ trackId: 'hats', omitPasses: workflow === 'outro' ? [1] : [0] }];
  const candidate = await engine.plan(intent);
  assert.equal(candidate.status, 'ready');
  assert.equal((await engine.apply(candidate.id)).status, 'verified');
  assert.equal((await engine.restore(candidate.taskId)).status, 'restored');
  checks.push({
    name: `${workflow} variation`,
    passed: true,
    detail: 'Explicit layer choice used the same scoped copy/verify/restore lifecycle.',
  });
}

await host.simulateHumanEdit((session) => {
  session.clips.push({
    ...copy(original.clips[0]!),
    id: 'human-later-idea',
    name: 'Synthetic human-edit simulation',
    start: 320,
  });
});
assert.equal((await engine.restore(plan.taskId)).status, 'restored');
const restored = await host.read();
assert.equal(restored.clips.length, 7);
assert.equal(restored.clips.at(-1)!.id, 'human-later-idea');
assert.deepEqual(restored.clips.slice(0, 6), original.clips);
checks.push({
  name: 'Owned restoration',
  passed: true,
  detail:
    'Removed the 11 task-owned copies while preserving a simulated unrelated later human clip.',
});

const snapshot = await engine.snapshot();
assert(snapshot.tasks.every((t) => t.producerVerdict !== 'kept'));
const report = {
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  status: 'passed',
  runtime: process.version,
  elapsedMs: Math.round(performance.now() - started),
  mode: 'original synthetic fixture',
  checks,
  knowledge: {
    loadedCount: snapshot.knowledge.count,
    ids: snapshot.knowledge.ids,
    usedByFirstPlan: plan.guidance.map((g) => g.patternId),
  },
  claims: {
    nativeAbletonTested: false,
    audioAuditionPerformed: false,
    producerMusicalAcceptance: false,
    sourceProjectsChanged: false,
  },
  limits: [
    'File reload verifies persistence behavior in this headless driver; desktop SQLite and packaged restart require their separate checks.',
    'Fixture automation is not certification of third-party plugin parameters.',
  ],
};
await writeFile(
  resolve(root, 'artifacts/headless-report.json'),
  JSON.stringify(report, null, 2) + '\n',
);
console.log(
  JSON.stringify(
    {
      status: report.status,
      checks: checks.length,
      knowledgePatterns: report.knowledge.loadedCount,
      elapsedMs: report.elapsedMs,
      report: 'artifacts/headless-report.json',
    },
    null,
    2,
  ),
);
