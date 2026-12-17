import { describe, expect, it } from 'vitest';
import type { Session } from '../src/contracts';
import { createFixtureSession } from '../src/engine';
import { readWordingCues } from '../src/engine/cues';
import { planRequest } from '../src/engine/request';
import { patterns } from '../src/knowledge';

/**
 * Three source-backed behaviours that change what the planner proposes (not only the text under
 * it). Each family has: applicability, an exception, a producer override, and a behavioural
 * difference when the context changes, plus the baseline that must stay unchanged.
 *
 * Sources (paraphrased lesson records, internal analysis only): D080/D081 (V002 262–1226 s),
 * D088/D036 (V002 3098–3322 s, V015 1222–1561 s), D089/D104/D003 (V002 2629–3547 s, V004 88–576 s,
 * V016 51–195 s). None of these is Taha's confirmed preference.
 */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;
const varied = (plan: { intent: { variations: { trackId: string; omitPasses: number[] }[] } }) =>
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

describe('K1 family 1: a longer opening is staged (trax.d080, trax.d081)', () => {
  it('holds extra percussion, effects and pads back until halfway through a 32-bar intro', async () => {
    const { plan, result } = await planRequest(withPercussion(), {
      goal: 'Make a 32 bar intro',
      source,
      genre,
    });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    // First layer after one pass (as before); extras after two of four passes (halfway).
    expect(varied(plan!)).toEqual({ hats: [0], shaker: [0, 1], fx: [0, 1], pad: [0, 1] });
    const staged = plan!.decisions!.filter((d) => d.patternIds.includes('trax.d081'));
    expect(staged.map((d) => d.trackId).sort()).toEqual(['fx', 'pad', 'shaker']);
    expect(staged[0]!.afterBars).toBe(16);
    expect(staged[0]!.reason).toContain('halfway');
    expect(plan!.guidance.map((g) => g.patternId)).toEqual(
      expect.arrayContaining(['trax.d080', 'trax.d081']),
    );
    // The lead and the foundation are never treated as extras.
    expect(varied(plan!)).not.toHaveProperty('lead');
    expect(varied(plan!)).not.toHaveProperty('kick');
  });
  it('exception: a short effect at the section start marks the boundary and stays', async () => {
    const session = withPercussion();
    const fx = session.clips.find((c) => c.trackId === 'fx')!;
    fx.duration = 1;
    fx.loop = { enabled: false, start: 0, end: 1 };
    fx.notes = [{ ...fx.notes[0]!, start: 0, duration: 0.5 }];
    const { plan } = await planRequest(session, { goal: 'Make a 32 bar intro', source, genre });
    expect(varied(plan!)).toEqual({ hats: [0], shaker: [0, 1], pad: [0, 1] });
    const kept = plan!.decisions!.find((d) => d.trackId === 'fx')!;
    expect(kept.choice).toBe('keep');
    expect(kept.overriddenBy).toBe('exception');
    expect(kept.reason).toContain('marks the change');
  });
  it('exception: an extra that drives another track is not held back', async () => {
    const session = withPercussion();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'shaker';
    const { plan } = await planRequest(session, { goal: 'Make a 32 bar intro', source, genre });
    expect(varied(plan!)).toEqual({ hats: [0], fx: [0, 1], pad: [0, 1] });
    expect(plan!.decisions!.find((d) => d.trackId === 'shaker')!.reason).toContain('drives');
  });
  it('producer override: an explicit entry choice replaces the staging', async () => {
    const { plan } = await planRequest(withPercussion(), {
      goal: 'Make a 32 bar intro',
      source,
      genre,
      variations: [{ trackId: 'pad', omitPasses: [0, 1, 2] }],
    });
    expect(varied(plan!)).toEqual({ pad: [0, 1, 2] });
    expect(plan!.decisions![0]!.reason).toContain('Your choice');
  });
  it('behavioural difference: a two-pass opening has one entry point and is unchanged from 0.4.0', async () => {
    const { plan } = await planRequest(withPercussion(), {
      goal: 'Make a 16 bar intro',
      source,
      genre,
    });
    expect(varied(plan!)).toEqual({ hats: [0] });
    // With no extra layer present, a 32-bar intro also stays a single entry.
    const lean = createFixtureSession();
    lean.tracks = lean.tracks.filter((t) => ['kick', 'bass', 'lead', 'hats'].includes(t.id));
    lean.clips = lean.clips.filter((c) => ['kick', 'bass', 'lead', 'hats'].includes(c.trackId));
    const single = await planRequest(lean, { goal: 'Make a 32 bar intro', source, genre });
    expect(varied(single.plan!)).toEqual({ hats: [0] });
  });
});

describe('K1 family 2: a requested variation holds a layer back on the first pass (trax.d088)', () => {
  it('applies when the producer asks for the repeat to differ', async () => {
    const { plan, result } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice with some variation',
      source,
      genre,
    });
    expect(result.question).toBeUndefined();
    expect(plan?.intent.workflow).toBe('develop');
    expect(varied(plan!)).toEqual({ hats: [0] });
    const decision = plan!.decisions!.find((d) => d.trackId === 'hats')!;
    expect(decision.patternIds).toEqual(expect.arrayContaining(['trax.d088', 'trax.d036']));
    expect(decision.reason).toContain('held back on the first pass');
    expect(plan!.guidance.map((g) => g.patternId)).toContain('trax.d088');
    // The original phrase is untouched: every operation copies an existing clip.
    expect(plan!.operations.every((o) => o.type === 'add_clip')).toBe(true);
  });
  it('baseline stays: a plain repeat is unchanged (trax.d042)', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice',
      source,
      genre,
    });
    expect(varied(plan!)).toEqual({});
    expect(plan!.decisions![0]!.reason).toContain('repeats exactly');
  });
  it('exception: with the hats driving another track the next reservable layer is used', async () => {
    const session = createFixtureSession();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'hats';
    const { plan } = await planRequest(session, {
      goal: 'Repeat this twice, keep it interesting',
      source,
      genre,
    });
    expect(varied(plan!)).toEqual({ fx: [0] });
    expect(plan!.decisions!.find((d) => d.trackId === 'hats')!.overriddenBy).toBe('exception');
  });
  it('asks instead of guessing when nothing can be held back', async () => {
    const lean = createFixtureSession();
    lean.tracks = lean.tracks.filter((t) => ['kick', 'bass', 'lead'].includes(t.id));
    lean.clips = lean.clips.filter((c) => ['kick', 'bass', 'lead'].includes(c.trackId));
    const { result, plan } = await planRequest(lean, {
      goal: 'Repeat this twice with variation',
      source,
      genre,
    });
    expect(plan).toBeUndefined();
    expect(result.question).toContain('held back on the first pass');
  });
  it('producer override: naming the layer wins over the reserved default', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice with variation, hats enter on the second pass and keep the fx',
      source,
      genre,
    });
    expect(varied(plan!)).toEqual({ hats: [0] });
    const explicit = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice with variation',
      source,
      genre,
      variations: [{ trackId: 'pad', omitPasses: [0] }],
    });
    expect(varied(explicit.plan!)).toEqual({ pad: [0] });
  });
});

describe('K1 family 3: a breakdown takes the foundation out only when released (trax.d089, trax.d003)', () => {
  it('"without the kick" releases the kick for the breakdown while everything else continues', async () => {
    const { plan, result } = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar breakdown without the kick',
      source,
      genre,
    });
    expect(result.question).toBeUndefined();
    expect(plan?.status).toBe('ready');
    expect(plan?.intent.workflow).toBe('contrast');
    expect(varied(plan!)).toEqual({ kick: [0, 1] });
    expect(plan!.intent.protectedTrackIds).toEqual(['bass']);
    expect(plan!.operations.some((o) => o.type === 'add_clip' && o.clip.trackId === 'kick')).toBe(
      false,
    );
    expect(plan!.guidance.map((g) => g.patternId)).toContain('trax.d089');
  });
  it('baseline stays: a breakdown without a release keeps kick and bass protected and says how to release them', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar breakdown',
      source,
      genre,
    });
    expect(plan!.intent.protectedTrackIds.sort()).toEqual(['bass', 'kick']);
    expect(varied(plan!)).toEqual({ hats: [0, 1] });
    expect(plan!.decisions!.at(-1)!.reason).toContain('without the kick');
  });
  it('exception: a bass ducked from the kick turns the release into one question (silent trigger)', async () => {
    const session = createFixtureSession();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'kick';
    const { result, plan } = await planRequest(session, {
      goal: 'Make a 16 bar breakdown without the kick',
      source,
      genre,
    });
    expect(plan).toBeUndefined();
    expect(result.question).toContain('ducking');
    expect(result.question).toContain('silent trigger');
    expect(result.decisions.find((d) => d.trackId === 'kick')!.patternIds).toContain('trax.d003');
    // Releasing both resolves it: the dependent track leaves the same passes.
    const both = await planRequest(session, {
      goal: 'Make a 16 bar breakdown without the kick and the bass',
      source,
      genre,
    });
    expect(both.plan?.status).toBe('ready');
    expect(varied(both.plan!)).toEqual({ kick: [0, 1], bass: [0, 1] });
  });
  it('producer override and negation: "keep the kick" and "don\'t remove the kick" leave it protected', async () => {
    const kept = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar breakdown, keep the kick going',
      source,
      genre,
    });
    expect(kept.plan!.intent.protectedTrackIds.sort()).toEqual(['bass', 'kick']);
    expect(readWordingCues("Make a breakdown but don't remove the kick").releaseRoles).toEqual([]);
    expect(readWordingCues('Make a breakdown without the kick, keep the lead').keepRoles).toEqual([
      'lead',
    ]);
  });
  it('behavioural difference: the same words in a develop task also release the kick, and a model route cannot', async () => {
    const { plan } = await planRequest(createFixtureSession(), {
      goal: 'Repeat this twice without the kick',
      source,
      genre,
    });
    expect(varied(plan!)).toEqual({ kick: [0, 1] });
    // Only the region and the producer's words set protection; a control can release too.
    const control = await planRequest(createFixtureSession(), {
      goal: 'Make a 16 bar breakdown',
      source,
      genre,
      releaseRoles: ['bass'],
    });
    expect(control.plan!.intent.protectedTrackIds).toEqual(['kick']);
    expect(varied(control.plan!)).toEqual({ bass: [0, 1] });
  });
});

describe('wording cues', () => {
  it('reads releases, keeps, variation and breakdown deterministically', () => {
    expect(readWordingCues('Take the kick out and drop the bass, keep the pads')).toEqual({
      variation: false,
      breakdown: false,
      releaseRoles: ['kick', 'bass'],
      keepRoles: ['pad'],
    });
    expect(readWordingCues('Breakdown with no kick, something different on the repeat')).toEqual({
      variation: true,
      breakdown: true,
      releaseRoles: ['kick'],
      keepRoles: [],
    });
    expect(readWordingCues('Leave the kick out, leave the lead').releaseRoles).toEqual(['kick']);
    expect(readWordingCues('Take the kick and the bass out').releaseRoles).toEqual([
      'kick',
      'bass',
    ]);
    expect(readWordingCues('without kick, bass and pads').releaseRoles).toEqual([
      'kick',
      'bass',
      'pad',
    ]);
    expect(readWordingCues('not removing the kick').releaseRoles).toEqual([]);
    expect(readWordingCues('Leave the kick out, leave the lead').keepRoles).toEqual(['lead']);
    expect(readWordingCues('Repeat the loop').releaseRoles).toEqual([]);
    expect(readWordingCues('Repeat twice, no variation, identical').variation).toBe(false);
    expect(readWordingCues('Repeat twice with variation').variation).toBe(true);
    expect(
      readWordingCues('Make an intro, not the hats though, keep them as they are').keepRoles,
    ).toEqual(['hats']);
  });
  it('every new pattern is source-linked, exception-bearing and not a preference', () => {
    for (const id of ['trax.d080', 'trax.d081', 'trax.d088', 'trax.d089', 'trax.d003']) {
      const pattern = patterns.find((p) => p.id === id)!;
      expect(pattern.citations.length).toBeGreaterThanOrEqual(2);
      expect(pattern.exceptions.length).toBeGreaterThanOrEqual(2);
      expect(pattern.preferenceStatus).toBe('not_a_preference');
    }
  });
});
