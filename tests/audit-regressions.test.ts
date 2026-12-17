import { describe, expect, it } from 'vitest';
import type { Interpreter } from '../src/engine/request';
import { createFixtureSession, Engine, FixtureHost, MemoryJournal } from '../src/engine';
import { planRequest } from '../src/engine/request';
import { parseLocalIntent } from '../src/interaction/local';
import { parseScopedSections } from '../src/engine/sections';
import { readWordingCues } from '../src/engine/cues';

/**
 * Regressions from the September 21, 2026 checkpoint audit (artifacts/checkpoint-audit-…).
 * Each finding keeps its reproduced counterexamples, paraphrases and positive controls, and
 * asserts on the resulting plan operations, not only on a status.
 */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;
const omitted = (plan: { intent: { variations: { trackId: string; omitPasses: number[] }[] } }) =>
  Object.fromEntries(plan.intent.variations.map((v) => [v.trackId, v.omitPasses]));
const copiesOn = (
  plan: { operations: { type: string; clip?: { trackId: string } }[] },
  id: string,
) => plan.operations.filter((o) => o.type === 'add_clip' && o.clip?.trackId === id).length;

describe('F2: a rejected interpretation never becomes an applicable substitute plan', () => {
  it.each([
    ['Make it better.', /outside this interpreter/],
    ['Could you make this sound better?', /outside this interpreter/],
    ['Transpose this loop up a semitone', /parameter changes|musical redesign/],
    ['Pitch the whole thing up two semitones', /parameter changes|musical redesign/],
    ['Quantize the hats and repeat', /outside the limited passage/],
  ])('%s → reason, next steps, no plan', async (goal, reason) => {
    const { result, plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(result.interpretation.status).toBe('unsupported');
    expect(result.interpretation.explanation).toMatch(reason);
    expect(result.intent).toBeUndefined();
    expect(plan).toBeUndefined();
    expect(result.question).toBeUndefined();
    expect(result.nextSteps?.length).toBeGreaterThan(0);
  });
  it('registers no plan and no task in the engine for rejected wording', async () => {
    const host = new FixtureHost(createFixtureSession());
    const engine = new Engine(host, new MemoryJournal());
    await engine.init();
    const outcome = await engine.planRequest({ goal: 'Make it better.', source, genre });
    expect(outcome.plan).toBeUndefined();
    const snapshot = await engine.snapshot();
    expect(snapshot.plans).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    expect((await host.read()).clips).toHaveLength(6);
  });
  it('"do not remove the lead" keeps the lead instead of omitting it after a rejection', async () => {
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar intro, do not remove the lead',
      source,
      genre,
      workflow: 'intro',
      trackIds: ['kick', 'bass', 'lead'],
    });
    // Either a safe refusal or a plan in which the lead plays every pass; never a lead omission.
    if (plan) {
      expect(result.interpretation.status).toBe('ready');
      expect(plan.status).not.toBe('ready');
      expect(omitted(plan)).not.toHaveProperty('lead');
    } else expect(result.intent).toBeUndefined();
    // With a layer that can change, the same wording plans with the lead protected.
    const full = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar intro, do not remove the lead',
      source,
      genre,
    });
    expect(full.result.interpretation.status).toBe('ready');
    expect(full.plan?.status).toBe('ready');
    expect(full.plan!.intent.protectedTrackIds).toContain('lead');
    expect(omitted(full.plan!)).toEqual({ hats: [0] });
    expect(copiesOn(full.plan!, 'lead')).toBe(2);
    expect(
      parseLocalIntent("Make an intro but don't take the lead out", {
        session: createFixtureSession(),
        baseIntent: { ...full.plan!.intent, variations: [] },
      }).status,
    ).toBe('ready');
  });
  it.each([
    ['Make a 16 bar intro, no lead removal'],
    ['Make a 16 bar intro without removing the lead'],
    ["Make a 16 bar intro, don't take the lead out"],
    ['Make a 16 bar intro and avoid dropping the lead'],
  ])('paraphrased negated removals keep the lead: %s', async (goal) => {
    // Refutation probe: "no lead removal" read as a release once withheld the lead entirely.
    const { result, plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    expect(plan!.intent.protectedTrackIds).toContain('lead');
    expect(omitted(plan!)).toEqual({ hats: [0] });
    expect(copiesOn(plan!, 'lead')).toBe(2);
  });
  it.each([['make it slap'], ['make it groove harder'], ['build something'], ['create a vibe']])(
    'a constructive verb with no passage object is not a request: %s',
    async (goal) => {
      // Refutation probe: "make it slap" once became a ready exact repeat.
      const { result, plan } = await planRequest(createFixtureSession(), { goal, source, genre });
      expect(plan).toBeUndefined();
      expect(result.intent).toBeUndefined();
      expect(result.interpretation.status).toBe('unsupported');
    },
  );
  it.each([
    ['Repeat twice and add reverb'],
    ['Repeat twice and swap the kick sample'],
    ['Make a 16 bar intro at 130 bpm'],
    ['Repeat this and reverse the pad'],
  ])('an unsupported edit mixed into supported wording ends the request: %s', async (goal) => {
    const { result, plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(plan).toBeUndefined();
    expect(result.interpretation.status).toBe('unsupported');
    expect(result.interpretation.explanation).toMatch(/sound or mix edits|outside/);
  });
  it('positive controls: the empty goal repeats, a supported constrained intro plans', async () => {
    const empty = await planRequest(createFixtureSession(), { goal: '', source, genre });
    expect(empty.plan?.status).toBe('ready');
    expect(empty.plan!.operations).toHaveLength(6);
    expect(omitted(empty.plan!)).toEqual({});
    for (const goal of [
      'Build a 32 bar intro',
      'Create 16 bars from this loop',
      'Make 24 bars, with hats after the first pass',
    ])
      expect(
        (await planRequest(createFixtureSession(), { goal, source, genre })).plan?.status,
      ).toBe('ready');
    const intro = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar intro, keep the lead unchanged',
      source,
      genre,
    });
    expect(intro.plan?.status).toBe('ready');
    expect(omitted(intro.plan!)).toEqual({ hats: [0] });
    expect(intro.plan!.intent.protectedTrackIds).toContain('lead');
  });
  it('a model that fails may fall back to the rules only when the rules understand the request, and says so', async () => {
    const failing: Interpreter = async (text, context) => {
      const local = parseLocalIntent(text, context);
      return {
        interpretation: {
          ...local,
          explanation: `The local model did not answer. Interpreted locally instead. ${local.explanation}`,
        },
      };
    };
    const understood = await planRequest(
      createFixtureSession(),
      { goal: 'Make a 16 bar intro', source, genre },
      failing,
    );
    expect(understood.plan?.status).toBe('ready');
    expect(understood.result.interpretation.explanation).toContain('Interpreted locally instead');
    const notUnderstood = await planRequest(
      createFixtureSession(),
      { goal: 'Make it better.', source, genre },
      failing,
    );
    expect(notUnderstood.plan).toBeUndefined();
    expect(notUnderstood.result.interpretation.status).toBe('unsupported');
    const rejectedByModel: Interpreter = async () => ({
      interpretation: {
        status: 'unsupported',
        explanation: 'The local model could not map this wording to a supported operation.',
        mode: 'local-model',
      },
    });
    const rejected = await planRequest(
      createFixtureSession(),
      { goal: 'Make a 16 bar intro', source, genre },
      rejectedByModel,
    );
    expect(rejected.plan).toBeUndefined();
    expect(rejected.result.interpretation.mode).toBe('local-model');
  });
});

describe('F1: a section-specific removal stays in its section', () => {
  const kickPasses = (plan: {
    operations: { type: string; clip?: { trackId: string; start: number } }[];
    intent: { destination: { start: number }; source: { start: number; end: number } };
  }) => {
    const length = plan.intent.source.end - plan.intent.source.start;
    return plan.operations
      .filter((o) => o.type === 'add_clip' && o.clip?.trackId === 'kick')
      .map((o) => (o.clip!.start - plan.intent.destination.start) / length)
      .sort((a, b) => a - b);
  };
  it('the audit wording: kick out of the breakdown only, back in the intro and the returned loop', async () => {
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice',
      source,
      genre,
    });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    expect(plan!.sections!.map((s) => [s.kind, s.firstPass, s.passes])).toEqual([
      ['intro', 0, 2],
      ['contrast', 2, 2],
      ['core', 4, 2],
    ]);
    expect(omitted(plan!).kick).toEqual([2, 3]);
    // The kick is copied into passes 0, 1 (intro) and 4, 5 (loop), never into 2, 3.
    expect(kickPasses(plan!)).toEqual([0, 1, 4, 5]);
    // The breakdown's own decision names the release; the intro keeps its default staging.
    expect(
      plan!.sections![1]!.decisions.some(
        (d) => d.trackId === 'kick' && d.choice === 'withhold_all',
      ),
    ).toBe(true);
    expect(plan!.sections![0]!.decisions.some((d) => d.trackId === 'kick')).toBe(false);
  });
  it.each([
    'A 16 bar intro, then the loop twice, without the kick throughout',
    'Without the kick: a 16 bar intro, then the loop twice',
    'A 16 bar intro, then the loop twice, no kick in every section',
  ])('explicitly global wording releases everywhere: %s', async (goal) => {
    const { plan } = await planRequest(createFixtureSession(), { goal, source, genre });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).kick).toEqual([0, 1, 2, 3]);
    expect(kickPasses(plan!)).toEqual([]);
  });
  it('a keep inside one section protects that section only', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'A 32 bar intro with the hats kept, then a 16 bar outro',
      source,
      genre,
    });
    expect(plan?.status).toBe('ready');
    const hats = omitted(plan!).hats ?? [];
    // Intro passes 0–3: hats never omitted; outro (passes 4–5): hats leave before the last pass.
    expect(hats.filter((p) => p < 4)).toEqual([]);
    expect(hats).toEqual([5]);
    expect(
      parseScopedSections('A 32 bar intro with the hats kept, then a 16 bar outro')?.sections[0]!
        .keepRoles,
    ).toEqual(['hats']);
  });
  it('the scoped parser attaches cues to their segment and reports global text', () => {
    const parsed = parseScopedSections(
      'A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice',
    )!;
    expect(parsed.sections.map((s) => [s.kind, s.releaseRoles])).toEqual([
      ['intro', undefined],
      ['contrast', ['kick']],
      ['core', undefined],
    ]);
    expect(readWordingCues(parsed.globalText).releaseRoles).toEqual([]);
    const global = parseScopedSections(
      'A 16 bar intro, then the loop twice, without the kick throughout',
    )!;
    expect(global.sections.every((s) => !s.releaseRoles)).toBe(true);
    expect(global.globalText).toMatch(/without the kick\s+throughout/);
  });
});

describe('F3: per-track control choices survive section composition or are questioned', () => {
  const sections = [{ kind: 'intro' as const }, { kind: 'core' as const }];
  it('an explicit lead omission over the whole arrangement is honoured', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      layerChoices: [{ trackId: 'lead', choice: 'withhold_all' }],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).lead).toEqual([0, 1, 2, 3]);
    expect(copiesOn(plan!, 'lead')).toBe(0);
    // The knowledge default for the intro still applies to the hats.
    expect(omitted(plan!).hats).toEqual([0]);
    expect(
      plan!.decisions!.some((d) => d.trackId === 'lead' && d.reason.includes('Your choice')),
    ).toBe(true);
  });
  it("the audit's raw pass list for the lead is honoured as whole-arrangement passes", async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      variations: [{ trackId: 'lead', omitPasses: [0, 1] }],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!).lead).toEqual([0, 1]);
    expect(copiesOn(plan!, 'lead')).toBe(2);
  });
  it('an explicit "every pass" for the hats is a keep, so the intro stages another layer', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      layerChoices: [{ trackId: 'hats', choice: 'keep' }],
    });
    expect(plan?.status).toBe('ready');
    expect(omitted(plan!)).not.toHaveProperty('hats');
    expect(copiesOn(plan!, 'hats')).toBe(4);
    expect(omitted(plan!).fx).toEqual([0]);
    // The same explicit keep on a single passage: the intro picks the next layer.
    const single = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar intro',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'keep' }],
    });
    expect(omitted(single.plan!)).toEqual({ fx: [0] });
    // The audit's raw form of the same choice (an empty pass list) behaves the same.
    const raw = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      variations: [{ trackId: 'hats', omitPasses: [] }],
    });
    expect(omitted(raw.plan!)).not.toHaveProperty('hats');
    expect(omitted(raw.plan!).fx).toEqual([0]);
    expect(copiesOn(raw.plan!, 'hats')).toBe(4);
  });
  it('exit and enter choices are resolved against the composed length, not the single passage', async () => {
    const exit = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'outro' }],
      layerChoices: [{ trackId: 'pad', choice: 'exit_final' }],
    });
    expect(omitted(exit.plan!).pad).toEqual([5]);
    const enter = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      layerChoices: [{ trackId: 'pad', choice: 'enter_later' }],
    });
    expect(omitted(enter.plan!).pad).toEqual([0]);
  });
  it('a control that contradicts the wording is one question, not a silent preference', async () => {
    const withSections = await planRequest(createFixtureSession(), {
      goal: 'A 16 bar intro, then a 16 bar breakdown without the hats, then the loop twice',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'keep' }],
    });
    expect(withSections.plan).toBeUndefined();
    expect(withSections.result.question).toMatch(
      /wording says 04 · Open air is left out of the breakdown, but the control says it plays every pass/,
    );
    const single = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice with the hats entering on the second pass',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'withhold_all' }],
    });
    expect(single.plan).toBeUndefined();
    expect(single.result.question).toMatch(
      /wording says 04 · Open air enters after 1 pass, but the control says it is left out entirely/,
    );
    // Agreement is not a conflict.
    const agree = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice with the hats entering on the second pass',
      source,
      genre,
      layerChoices: [{ trackId: 'hats', choice: 'enter_later' }],
    });
    expect(agree.plan?.status).toBe('ready');
    expect(omitted(agree.plan!)).toEqual({ hats: [0] });
  });
  it('a raw pass beyond the composed length asks instead of dropping the choice', async () => {
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: '',
      source,
      genre,
      sections,
      variations: [{ trackId: 'pad', omitPasses: [7] }],
    });
    expect(plan).toBeUndefined();
    expect(result.question).toContain('beyond the 4 repeats');
  });
});
