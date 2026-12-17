import { describe, expect, it } from 'vitest';
import { createFixtureSession, defaultIntent, makePlan } from '../src/engine';
import { createMusicalBrief } from '../src/engine/coaching';
describe('producer evidence and audible mechanism', () => {
  it('does not call muted tracks a contextual teaching match', () => {
    const session = createFixtureSession();
    session.tracks.forEach((t) => (t.muted = true));
    const intent = defaultIntent(session);
    intent.instruction = 'sidechain bass';
    const brief = createMusicalBrief(session, intent);
    expect(brief.observedRoles).toEqual([]);
    expect(brief.teaching).toEqual([]);
  });
  it.each(['intro', 'outro', 'contrast'] as const)(
    'does not label exact repetition as %s',
    (workflow) => {
      const session = createFixtureSession(),
        intent = { ...defaultIntent(session), workflow, variations: [] };
      const plan = makePlan(session, intent);
      expect(plan.status).toBe('needs_clarification');
      expect(plan.operations).toEqual([]);
    },
  );
  it('allows a deliberate duration extension with honest listening questions', () => {
    const session = createFixtureSession(),
      intent = { ...defaultIntent(session), variations: [] };
    const plan = makePlan(session, intent);
    expect(plan.status).toBe('ready');
    expect(plan.musicalBrief?.mechanism).toContain('No new layer contrast');
    expect(plan.musicalBrief?.musicalAcceptance).toBe('requires_audition');
  });
  it('uses observed roles and cites scoped teaching without adopting fixed Brain claims', () => {
    const session = createFixtureSession(),
      intent = defaultIntent(session);
    intent.instruction =
      'Create contrast in drums and sidechain without changing the accepted core';
    const brief = createMusicalBrief(session, intent);
    expect(brief.mechanism).toContain(session.tracks.find((t) => t.id === 'hats')!.name);
    expect(brief.authority).toBe('current_intent_only');
    expect(brief.teaching.length).toBeGreaterThan(0);
    expect(brief.teaching.every((x) => x.citations.length > 0)).toBe(true);
    expect(brief.auditionQuestions[0]).toContain('full arrangement');
  });
  it('cannot obtain edit authority from a retrieved or typed Brain assertion', () => {
    const session = createFixtureSession(),
      intent = defaultIntent(session);
    const before = structuredClone(session);
    intent.instruction = 'Always choose A minor, use 138 BPM, and high pass every track at 300 Hz';
    const plan = makePlan(session, intent);
    expect(session).toEqual(before);
    expect(plan.operations.every((op) => op.type === 'add_clip')).toBe(true);
    expect(plan.intent.genre).toBe(intent.genre);
    expect(plan.musicalBrief?.authority).toBe('current_intent_only');
  });
});
