import { describe, expect, it } from 'vitest';
import { createFixtureSession } from '../src/engine';
import { planRequest } from '../src/engine/request';
import { parseScopedSections } from '../src/engine/sections';

/**
 * Counterexamples found by independent refutation probes after the first correction pass, kept
 * as regressions. Each asserts on the resulting omissions and copies, not only on a status.
 */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;
const omitted = (plan: { intent: { variations: { trackId: string; omitPasses: number[] }[] } }) =>
  Object.fromEntries(plan.intent.variations.map((v) => [v.trackId, v.omitPasses]));
const passesOn = (
  plan: {
    operations: { type: string; clip?: { trackId: string; start: number } }[];
    intent: { destination: { start: number } };
  },
  id: string,
) =>
  plan.operations
    .filter((o) => o.type === 'add_clip' && o.clip?.trackId === id)
    .map((o) => (o.clip!.start - plan.intent.destination.start) / 32)
    .sort((a, b) => a - b);

describe('F1 probes: scope follows the clause, references and per-part global markers', () => {
  it('a release phrased before its section name still belongs to that section', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'a 16 bar intro, then without the kick a 16 bar breakdown, then the loop twice',
      source,
      genre,
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).kick).toEqual([2, 3]);
    expect(passesOn(plan!, 'kick')).toEqual([0, 1, 4, 5]);
  });
  it('a trailing sentence that names the section attaches to it and creates no phantom section', async () => {
    const goal =
      'a 16 bar intro, then a 16 bar breakdown, then the loop twice. Take the kick out of the breakdown.';
    const parsed = parseScopedSections(goal)!;
    expect(parsed.sections.map((s) => s.kind)).toEqual(['intro', 'contrast', 'core']);
    expect(parsed.sections[1]!.releaseRoles).toEqual(['kick']);
    const { plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(plan!.sections!.map((s) => s.kind)).toEqual(['intro', 'contrast', 'core']);
    expect(omitted(plan!).kick).toEqual([2, 3]);
  });
  it('a leading sentence that names the section is local to it, not global', async () => {
    const goal =
      'Take the kick out of the breakdown: a 16 bar intro, then a 16 bar breakdown, then the loop twice';
    const parsed = parseScopedSections(goal)!;
    expect(parsed.sections.map((s) => s.kind)).toEqual(['intro', 'contrast', 'core']);
    const { plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(omitted(plan!).kick).toEqual([2, 3]);
    expect(passesOn(plan!, 'kick')).toEqual([0, 1, 4, 5]);
  });
  it('a "throughout" that qualifies one part does not globalise another part in the same clause', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'a 16 bar intro, then a breakdown without the kick with the hats all the way through, then the loop twice',
      source,
      genre,
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).kick).toEqual([2, 3]);
    expect(omitted(plan!)).not.toHaveProperty('hats');
    expect(passesOn(plan!, 'hats')).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it('"another breakdown" is a second section with its own release', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'a 16 bar intro, then a breakdown without the kick, then another breakdown without the hats, then the loop twice',
      source,
      genre,
    });
    expect(plan!.sections!.map((s) => s.kind)).toEqual(['intro', 'contrast', 'contrast', 'core']);
    expect(omitted(plan!).kick).toEqual([2, 3]);
    // The intro's default entry (hats after one pass) plus the second breakdown's release.
    expect(omitted(plan!).hats).toEqual([0, 4, 5]);
    expect(passesOn(plan!, 'kick')).toEqual([0, 1, 4, 5, 6, 7]);
  });
  it('an indefinite article still releases: "without a kick"', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'a 16 bar intro, then a 16 bar breakdown without a kick, then the loop twice',
      source,
      genre,
    });
    expect(omitted(plan!).kick).toEqual([2, 3]);
  });
  it('the canonical scoped wording and the global phrasings still behave', async () => {
    const local = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice',
      source,
      genre,
    });
    expect(omitted(local.plan!).kick).toEqual([2, 3]);
    const global = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then the loop twice, without the kick throughout',
      source,
      genre,
    });
    expect(omitted(global.plan!).kick).toEqual([0, 1, 2, 3]);
  });
});

describe('F2 probe observations: a kept part is not asked about', () => {
  it.each([
    'Make a 16 bar intro, hats stay',
    'Make a 16 bar outro, leave the hats in',
    'Make a 16 bar intro, do not remove the hats',
  ])('%s keeps the hats without asking which pass', async (goal) => {
    const { result, plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    expect(plan!.intent.protectedTrackIds).toContain('hats');
    expect(omitted(plan!)).not.toHaveProperty('hats');
  });
  it('a keep and an entry for the same part is a question, not an insufficient-scope plan', async () => {
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar intro, keep the hats, hats enter on the second pass',
      source,
      genre,
    });
    expect(plan).toBeUndefined();
    expect(result.question).toContain('stay in every pass, or enter later');
  });
});

describe('F3 probes: contradictions are questions, single-pass choices are refused, protection holds', () => {
  const sections = [{ kind: 'intro' as const }, { kind: 'core' as const }];
  it('a control that contradicts a wording keep asks', async () => {
    const { plan, result } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice and keep the hats',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'withhold_all' }],
    });
    expect(plan).toBeUndefined();
    expect(result.question).toMatch(
      /wording keeps 04 · Open air.*control says it is left out entirely/,
    );
    const sectioned = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then the loop twice, keep the hats throughout',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'enter_later' }],
    });
    expect(sectioned.plan).toBeUndefined();
    expect(sectioned.result.question).toContain('Which one?');
  });
  it('a raw control omission that contradicts a section-local release or keep asks', async () => {
    const { plan, result } = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then a 16 bar breakdown without the hats, then the loop twice',
      source,
      genre,
      variations: [{ trackId: 'hats', omitPasses: [] }],
    });
    expect(plan).toBeUndefined();
    expect(result.question).toMatch(/left out of the breakdown.*plays every pass/);
    const kept = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro with the hats kept, then the loop twice',
      source,
      genre,
      variations: [{ trackId: 'hats', omitPasses: [0] }],
    });
    expect(kept.plan).toBeUndefined();
    expect(kept.result.question).toMatch(/stays in the intro.*changes/);
  });
  it('enter-later or exit-final on a single repeat asks instead of leaving the track out', async () => {
    const composed = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [{ kind: 'core', bars: 8 }],
      layerChoices: [{ trackId: 'hats', choice: 'enter_later' }],
    });
    expect(composed.plan).toBeUndefined();
    expect(composed.result.question).toContain(
      'cannot enter after the first pass in a single repeat',
    );
    const single = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      destinationBars: 8,
      layerChoices: [{ trackId: 'pad', choice: 'exit_final' }],
    });
    expect(single.plan).toBeUndefined();
    expect(single.result.question).toContain(
      'cannot leave before the final pass in a single repeat',
    );
  });
  it('a foundation control is ignored even when one section released that part', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice',
      source,
      genre,
      layerChoices: [{ trackId: 'kick', choice: 'withhold_all' }],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).kick).toEqual([2, 3]);
    expect(passesOn(plan!, 'kick')).toEqual([0, 1, 4, 5]);
  });
  it('a whole-arrangement choice replaces the section explanations for that track', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
      layerChoices: [{ trackId: 'hats', choice: 'enter_later' }],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).hats).toEqual([0]);
    // The outro's knowledge decision (hats exit final) is no longer shown for the hats.
    expect(plan!.sections!.every((s) => !s.decisions.some((d) => d.trackId === 'hats'))).toBe(true);
    expect(
      plan!.decisions!.some((d) => d.trackId === 'hats' && d.reason.includes('Your choice')),
    ).toBe(true);
  });
  it('two choices for one track: the later one is used, nothing throws', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice',
      source,
      genre,
      layerChoices: [
        { trackId: 'hats', choice: 'keep' },
        { trackId: 'hats', choice: 'withhold_all' },
      ],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!)).toEqual({ hats: [0, 1] });
  });
  it('a raw out-of-range pass on a single passage asks, and a protected raw omission is ignored', async () => {
    const out = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice',
      source,
      genre,
      variations: [{ trackId: 'pad', omitPasses: [5] }],
    });
    expect(out.plan).toBeUndefined();
    expect(out.result.question).toContain('beyond the 2 repeats');
    const protectedRaw = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice',
      source,
      genre,
      variations: [{ trackId: 'kick', omitPasses: [0] }],
    });
    expect(protectedRaw.plan?.status).toBe('ready');
    expect(omitted(protectedRaw.plan!)).toEqual({});
    // Agreement between wording and control still plans.
    const agree = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice and keep the hats',
      source,
      genre,
      sections,
      layerChoices: [{ trackId: 'hats', choice: 'keep' }],
    });
    expect(agree.plan?.status).toBe('ready');
    expect(omitted(agree.plan!)).not.toHaveProperty('hats');
  });
});
