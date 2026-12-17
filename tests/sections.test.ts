import { describe, expect, it } from 'vitest';
import type { HostAdapter, Session } from '../src/contracts';
import { createFixtureSession, Engine, FixtureHost, MemoryJournal } from '../src/engine';
import { planRequest } from '../src/engine/request';
import { composeSections, parseSections } from '../src/engine/sections';
import { discoverMaterial } from '../src/engine/material';
import { defaultIntent } from '../src/engine/fixture';

/**
 * Multi-section arrangement planning over the existing single-block planner. Evidence type:
 * headless engine with the in-memory fixture host (replay/local evidence, never a Live run).
 */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;
const omitted = (plan: { intent: { variations: { trackId: string; omitPasses: number[] }[] } }) =>
  Object.fromEntries(plan.intent.variations.map((v) => [v.trackId, v.omitPasses]));
function withPercussion(session: Session = createFixtureSession()): Session {
  const hats = session.tracks.find((t) => t.id === 'hats')!;
  session.tracks.push({
    ...structuredClone(hats),
    id: 'shaker',
    name: '07 · Shaker',
    role: 'percussion',
  });
  const clip = session.clips.find((c) => c.trackId === 'hats')!;
  session.clips.push({ ...structuredClone(clip), id: 'source-shaker', trackId: 'shaker' });
  return session;
}
function delegation(host: FixtureHost, overrides: Partial<HostAdapter>): HostAdapter {
  return {
    read: () => host.read(),
    apply: (op, ctx) => host.apply(op, ctx),
    restore: (r, ctx) => host.restore(r, ctx),
    operationStatus: (id) => host.operationStatus(id),
    ...overrides,
  };
}

describe('section wording', () => {
  it('reads an ordered sequence with bars and repeats, and ignores single-section wording', () => {
    expect(
      parseSections('Make a 32 bar intro, then the loop twice, a variation, then a 16 bar outro'),
    ).toEqual([
      { kind: 'intro', bars: 32 },
      { kind: 'core', repeats: 2 },
      { kind: 'variation' },
      { kind: 'outro', bars: 16 },
    ]);
    expect(parseSections('intro of sixteen bars, then a breakdown, then the loop')).toEqual([
      { kind: 'intro', bars: 16 },
      { kind: 'contrast' },
      { kind: 'core' },
    ]);
    expect(parseSections('Make a 16 bar intro')).toBeUndefined();
    expect(
      parseSections('I want an opening section, sixteen bars, that builds into the loop'),
    ).toBeUndefined();
    expect(parseSections('The loop twice, then the loop once')).toEqual([
      { kind: 'core', repeats: 2 },
      { kind: 'core', repeats: 1 },
    ]);
    expect(parseSections('Repeat the loop twice with the loop unchanged')).toBeUndefined();
    expect(parseSections('Repeat this loop twice')).toBeUndefined();
  });
});

describe('composition', () => {
  it('lays sections end to end, decides each with the same knowledge, and merges passes', async () => {
    const { result, plan } = await planRequest(withPercussion(), {
      goal: 'A 32 bar intro, then the loop twice, then a variation, then a 16 bar outro',
      source,
      genre,
    });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    expect(plan?.title).toBe('Sections from this loop');
    expect(
      plan!.sections!.map((s) => [s.kind, s.range.start / 4 + 1, s.passes, s.firstPass]),
    ).toEqual([
      ['intro', 9, 4, 0],
      ['core', 41, 2, 4],
      ['variation', 57, 2, 6],
      ['outro', 73, 2, 8],
    ]);
    expect(plan!.intent.destination).toEqual({ start: 32, end: 352, unit: 'beats' });
    // Intro: hats after one pass, extras halfway (passes 0–1). Variation: hats held back on
    // its first pass (global 6). Outro: the first decorative layer exits the final pass (9).
    expect(omitted(plan!)).toEqual({
      hats: [0, 6, 9],
      shaker: [0, 1],
      fx: [0, 1],
      pad: [0, 1],
    });
    expect(plan!.sections![2]!.decisions.map((d) => d.reason)[0]).toMatch(/^Variation: /);
    // Operation count: 10 passes × 7 tracks minus the omitted passes.
    const clips = plan!.operations.filter((o) => o.type === 'add_clip');
    expect(clips).toHaveLength(10 * 7 - (3 + 2 + 2 + 2));
    // Every copy lands inside its section and no copy touches the source.
    for (const op of clips) {
      if (op.type !== 'add_clip') continue;
      expect(op.clip.start).toBeGreaterThanOrEqual(32);
      expect(op.clip.start + op.clip.duration).toBeLessThanOrEqual(352);
    }
    expect(plan!.intent.protectedTrackIds.sort()).toEqual(['bass', 'kick']);
  });
  it('a section control composes without wording, with defaults of two repeats each', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
    });
    expect(plan?.status).toBe('ready');
    expect(plan!.sections!.map((s) => s.passes)).toEqual([2, 2, 2]);
    expect(omitted(plan!)).toEqual({ hats: [0, 5] });
    expect(plan!.intent.sections).toEqual([{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }]);
  });
  it('asks when a section length is not a whole repeat, or the total exceeds the bound', async () => {
    const odd = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro', bars: 12 }, { kind: 'core' }],
    });
    expect(odd.plan).toBeUndefined();
    expect(odd.result.question).toContain('12 bars');
    expect(odd.result.question).toContain('8 or 16');
    const long = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [
        { kind: 'intro', bars: 64 },
        { kind: 'core', bars: 64 },
        { kind: 'outro', bars: 16 },
      ],
    });
    expect(long.result.question).toContain('more than 16 repeats');
  });
  it('checks occupancy across every section and keeps the partial-scope choice', async () => {
    const session = createFixtureSession();
    const clip = session.clips.find((c) => c.trackId === 'pad')!;
    session.clips.push({ ...structuredClone(clip), id: 'later', start: 80, duration: 8 });
    const destination = { start: 32, end: 64, unit: 'beats' as const };
    const { plan } = await planRequest(session, {
      goal: '',
      source,
      destination,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
    });
    expect(plan?.status).toBe('insufficient_scope');
    expect(plan?.summary).toContain('existing clips');
    // Leaving the pad out changes the plan and its approval scope.
    const partial = await planRequest(session, {
      goal: '',
      source,
      destination,
      genre,
      excludeTrackIds: ['pad'],
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
    });
    expect(partial.plan?.status).toBe('ready');
    expect(partial.result.scope.excluded.map((e) => e.trackId)).toEqual(['pad']);
    expect(
      partial.plan!.operations.some((o) => o.type === 'add_clip' && o.clip.trackId === 'pad'),
    ).toBe(false);
  });
  it('an explicitly whole-arrangement release leaves every section and a dependency becomes one question', () => {
    // `releasedTrackIds` is the global form (a control or wording marked "throughout"). A release
    // inside one section's wording stays in that section: see tests/audit-regressions.test.ts (F1).
    const session = createFixtureSession();
    const intent = { ...defaultIntent(session), variations: [] };
    const material = discoverMaterial(session, intent.source);
    const composed = composeSections({
      session,
      intent,
      material,
      sections: [{ kind: 'contrast' }, { kind: 'core' }],
      releasedTrackIds: ['kick'],
    });
    expect(composed.question).toBeUndefined();
    expect(composed.variations).toEqual([{ trackId: 'kick', omitPasses: [0, 1, 2, 3] }]);
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'kick';
    const blocked = composeSections({
      session,
      intent,
      material: discoverMaterial(session, intent.source),
      sections: [{ kind: 'contrast' }, { kind: 'core' }],
      releasedTrackIds: ['kick'],
    });
    expect(blocked.question).toMatch(/^Breakdown: .*ducking/);
  });
  it('native mode states the 64-bar task bound in section terms', async () => {
    const session = createFixtureSession();
    session.mode = 'native';
    const { result } = await planRequest(session, {
      goal: '',
      source,
      genre,
      sections: [
        { kind: 'intro', bars: 32 },
        { kind: 'core', bars: 32 },
        { kind: 'outro', bars: 16 },
      ],
    });
    expect(result.question).toContain('80 bars');
    expect(result.question).toContain('64 bars');
  });
});

describe('section plans through the real headless engine', () => {
  it('applies, verifies, restores across section boundaries, and keeps sections in the journal', async () => {
    const host = new FixtureHost(withPercussion());
    const journal = new MemoryJournal();
    const engine = new Engine(host, journal);
    await engine.init();
    const { plan } = await engine.planRequest({
      goal: 'A 32 bar intro, then the loop twice, a variation, then a 16 bar outro',
      source,
      genre,
    });
    expect(plan?.status).toBe('ready');
    const baseline = (await host.read()).clips.length;
    const task = await engine.apply(plan!.id);
    expect(task.status).toBe('verified');
    expect(task.receipts.filter((r) => r.status === 'applied')).toHaveLength(
      plan!.operations.length,
    );
    const after = await host.read();
    expect(after.clips.length).toBe(baseline + plan!.operations.length);
    // The source clips are byte-identical to before.
    for (const original of withPercussion().clips)
      expect(after.clips.find((c) => c.id === original.id)).toEqual(original);
    // Restarting the engine from the journal keeps the sections with their decisions.
    const restarted = new Engine(host, journal);
    await restarted.init();
    const kept = (await restarted.snapshot()).plans.find((p) => p.id === plan!.id)!;
    expect(kept.sections?.map((s) => s.kind)).toEqual(['intro', 'core', 'variation', 'outro']);
    expect(kept.intent.sections).toHaveLength(4);
    const restored = await restarted.restore(plan!.taskId);
    expect(restored.status).toBe('restored');
    expect((await host.read()).clips.length).toBe(baseline);
  });
  it('resumes after a stop inside a section without duplicating any copy', async () => {
    const host = new FixtureHost(createFixtureSession());
    const journal = new MemoryJournal();
    let applied = 0;
    let stopAt = 9; // inside the second section (intro has 2 passes × 6 tracks minus 1 omitted)
    const engine = new Engine(
      delegation(host, {
        apply: async (op, ctx) => {
          applied++;
          const receipt = await host.apply(op, ctx);
          if (applied === stopAt) void engine.stop(op.taskId);
          return receipt;
        },
      }),
      journal,
    );
    await engine.init();
    const { plan } = await engine.planRequest({
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
    });
    const stopped = await engine.apply(plan!.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.nextOperation).toBe(9);
    stopAt = -1;
    const resumed = await engine.apply(plan!.id);
    expect(resumed.status).toBe('verified');
    expect(applied).toBe(plan!.operations.length);
    const ids = (await host.read()).clips
      .filter((c) => c.ownerTaskId === plan!.taskId)
      .map((c) => c.id);
    expect(new Set(ids).size).toBe(plan!.operations.length);
  });
  it('a lost response at a section boundary is reconciled, not replayed', async () => {
    const host = new FixtureHost(createFixtureSession());
    const journal = new MemoryJournal();
    let count = 0;
    const engine = new Engine(
      delegation(host, {
        apply: async (op, ctx) => {
          count++;
          const receipt = await host.apply(op, ctx);
          // The last operation of the intro section loses its response after mutation.
          if (count === 11) throw new Error('Response lost after mutation.');
          return receipt;
        },
      }),
      journal,
    );
    await engine.init();
    const { plan } = await engine.planRequest({
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
    });
    expect((await engine.apply(plan!.id)).status).toBe('unknown_completion');
    const state = host.exportState();
    const restart = new Engine(new FixtureHost(state.session, state.receipts), journal);
    await restart.init();
    expect((await restart.snapshot()).tasks[0]!.status).toBe('stopped');
    const done = await restart.apply(plan!.id);
    expect(done.status).toBe('verified');
    expect(done.receipts.filter((r) => r.status === 'applied')).toHaveLength(
      plan!.operations.length,
    );
  });
});
