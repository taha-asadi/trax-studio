import { describe, expect, it } from 'vitest';
import type { Interpreter } from '../src/engine/request';
import { createFixtureSession, Engine, FixtureHost, MemoryJournal } from '../src/engine';
import { parseLocalIntent } from '../src/interaction/local';

/** Audit F4 (engine side): a request superseded while interpreting must register nothing. */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;
describe('F4: a superseded request registers nothing', () => {
  it('an aborted request returns no plan even when the interpreter answered', async () => {
    const host = new FixtureHost(createFixtureSession());
    const engine = new Engine(host, new MemoryJournal());
    await engine.init();
    const controller = new AbortController();
    const slow: Interpreter = async (text, context, signal) => {
      // The producer supersedes the request while it is being interpreted.
      controller.abort();
      expect(signal?.aborted).toBe(true);
      return { interpretation: parseLocalIntent(text, context) };
    };
    const outcome = await engine.planRequest(
      { goal: 'Make a 16 bar intro', source, genre, requestId: 'req-1' },
      slow,
      controller.signal,
    );
    expect(outcome.plan).toBeUndefined();
    expect(outcome.result.intent).toBeUndefined();
    expect(outcome.result.interpretation.explanation).toContain('replaced by a newer one');
    const snapshot = await engine.snapshot();
    expect(snapshot.plans).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    // The same request without supersession plans as usual.
    const fresh = await engine.planRequest({ goal: 'Make a 16 bar intro', source, genre });
    expect(fresh.plan?.status).toBe('ready');
  });
  it('an interpreter that rejects on abort yields the superseded result, not a failure', async () => {
    const engine = new Engine(new FixtureHost(createFixtureSession()), new MemoryJournal());
    await engine.init();
    const controller = new AbortController();
    const throwing: Interpreter = (text, context, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('Interpretation cancelled')), {
          once: true,
        });
        setTimeout(() => controller.abort(), 5);
      });
    const outcome = await engine.planRequest(
      { goal: 'Make a 16 bar intro', source, genre },
      throwing,
      controller.signal,
    );
    expect(outcome.plan).toBeUndefined();
    expect(outcome.result.interpretation.explanation).toContain('replaced by a newer one');
    expect((await engine.snapshot()).plans).toEqual([]);
  });
  it('an abort that lands while the journal write is in flight withdraws the plan again', async () => {
    const journal = new MemoryJournal();
    const controller = new AbortController();
    const original = journal.save.bind(journal);
    let saves = 0;
    journal.save = async (state) => {
      saves += 1;
      // The producer supersedes the request while the first persist is still writing.
      if (saves === 1) controller.abort();
      return original(state);
    };
    const engine = new Engine(new FixtureHost(createFixtureSession()), journal);
    await engine.init();
    const outcome = await engine.planRequest(
      { goal: 'Make a 16 bar intro', source, genre },
      undefined,
      controller.signal,
    );
    expect(outcome.plan).toBeUndefined();
    expect(outcome.result.interpretation.explanation).toContain('replaced by a newer one');
    const snapshot = await engine.snapshot();
    expect(snapshot.plans).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    const restarted = new Engine(new FixtureHost(createFixtureSession()), journal);
    await restarted.init();
    expect((await restarted.snapshot()).plans).toEqual([]);
  });
});
