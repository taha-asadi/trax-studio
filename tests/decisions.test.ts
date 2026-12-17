import { describe, expect, it } from 'vitest';
import { createFixtureSession, defaultIntent } from '../src/engine';
import { decideLayers } from '../src/engine/decisions';

describe('knowledge-informed layer decisions', () => {
  it('uses the intro fallback without citing unavailable private patterns', () => {
    const session = createFixtureSession();
    const intent = { ...defaultIntent(session), workflow: 'intro' as const, variations: [] };
    const result = decideLayers({ session, intent, goal: 'intro' });
    expect(result.question).toBeUndefined();
    expect(result.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
    const decision = result.decisions.find((d) => d.trackId === 'hats')!;
    expect(decision.choice).toBe('enter_later');
    expect(decision.afterBars).toBe(8);
    expect(decision.patternIds).toEqual([]);
    expect(decision.reason).toContain('04 · Open air');
  });
  it('lets the layer leave before the final repeat for an outro', () => {
    const session = createFixtureSession();
    const intent = { ...defaultIntent(session), workflow: 'outro' as const, variations: [] };
    const result = decideLayers({ session, intent, goal: 'outro' });
    expect(result.variations).toEqual([{ trackId: 'hats', omitPasses: [1] }]);
    expect(result.decisions.at(-1)!.choice).toBe('exit_final');
  });
  it('an explicit producer choice overrides the knowledge default', () => {
    const session = createFixtureSession();
    const intent = { ...defaultIntent(session), workflow: 'intro' as const, variations: [] };
    const result = decideLayers({
      session,
      intent,
      goal: 'intro',
      explicit: [{ trackId: 'pad', omitPasses: [0] }],
    });
    expect(result.variations).toEqual([{ trackId: 'pad', omitPasses: [0] }]);
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]!.reason).toContain('Your choice');
    expect(result.decisions[0]!.patternIds).toEqual([]);
  });
  it('a relevant exception keeps a layer that drives another track', () => {
    const session = createFixtureSession();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'hats';
    const intent = { ...defaultIntent(session), workflow: 'intro' as const, variations: [] };
    const result = decideLayers({ session, intent, goal: 'intro' });
    const kept = result.decisions.find((d) => d.trackId === 'hats')!;
    expect(kept.choice).toBe('keep');
    expect(kept.overriddenBy).toBe('exception');
    expect(kept.reason).toContain('drives 02 · Sub movement');
    expect(result.variations).toEqual([{ trackId: 'fx', omitPasses: [0] }]);
  });
  it('never withholds a mixed drum part that may carry the kick', () => {
    const session = createFixtureSession();
    const hats = session.tracks.find((t) => t.id === 'hats')!;
    hats.name = 'Drums - Main';
    hats.role = 'unknown';
    hats.roleSource = 'observed';
    const intent = {
      ...defaultIntent(session),
      workflow: 'intro' as const,
      variations: [],
      trackIds: ['kick', 'bass', 'lead', 'hats', 'pad'],
    };
    const result = decideLayers({ session, intent, goal: 'intro' });
    const drums = result.decisions.find((d) => d.trackId === 'hats')!;
    expect(drums.choice).toBe('keep');
    expect(drums.reason).toContain('may carry the kick');
    expect(result.variations[0]!.trackId).toBe('pad');
  });
  it('asks instead of guessing when no layer can safely change', () => {
    const session = createFixtureSession();
    const intent = {
      ...defaultIntent(session),
      workflow: 'intro' as const,
      variations: [],
      trackIds: ['kick', 'bass'],
    };
    const result = decideLayers({ session, intent, goal: 'intro' });
    expect(result.variations).toEqual([]);
    expect(result.question).toContain('Which layer should change');
  });
  it('repeats exactly for plain development and says why', () => {
    const session = createFixtureSession();
    const intent = { ...defaultIntent(session), variations: [] };
    const result = decideLayers({ session, intent, goal: 'develop' });
    expect(result.variations).toEqual([]);
    expect(result.decisions[0]!.reason).toContain('repeats exactly');
  });
});
