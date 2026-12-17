import { describe, expect, it } from 'vitest';
import type { ProducerIntent, Session } from '../src/contracts';
import { createFixtureSession, defaultIntent } from '../src/engine/fixture';
import { makePlan } from '../src/engine/planner';
import { proposeNextMoves } from '../src/engine/suggestions';
import { corpusRecords } from '../src/knowledge/corpus';

function input(): { session: Session; intent: ProducerIntent } {
  const session = createFixtureSession();
  return { session, intent: defaultIntent(session) };
}
function changedTrack(base: ProducerIntent, candidate: ProducerIntent): string {
  return candidate.variations.find(
    (v) => !base.variations.some((old) => old.trackId === v.trackId),
  )!.trackId;
}
function freezeDeep(value: unknown): void {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
}

describe('optional producer next moves', () => {
  it('returns at most three deterministic preflighted choices without mutating input or evidence', () => {
    const { session, intent } = input();
    const before = structuredClone({ session, intent });
    const evidenceBefore = JSON.stringify(corpusRecords);
    freezeDeep(session);
    freezeDeep(intent);
    const suggestions = proposeNextMoves(session, intent);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.length).toBeLessThanOrEqual(3);
    expect(proposeNextMoves(session, intent)).toEqual(suggestions);
    expect({ session, intent }).toEqual(before);
    expect(JSON.stringify(corpusRecords)).toBe(evidenceBefore);
    for (const suggestion of suggestions) {
      expect(makePlan(session, suggestion.intent).status).toBe('ready');
      expect(suggestion.intent).not.toEqual(intent);
      expect(suggestion.intent.variations.slice(0, intent.variations.length)).toEqual(
        intent.variations,
      );
      expect(suggestion.intent.variations).toHaveLength(intent.variations.length + 1);
      expect(suggestion.intent.protections).toEqual(intent.protections);
      expect(suggestion.intent.protectedTrackIds).toEqual(intent.protectedTrackIds);
      expect(suggestion.intent.source).toEqual(intent.source);
      expect(suggestion.intent.destination).toEqual(intent.destination);
      expect(suggestion.intent.trackIds).toEqual(intent.trackIds);
      expect(suggestion.intent.instruction.startsWith(intent.instruction)).toBe(true);
      expect(suggestion.reason).toContain('Preview and audition');
      expect(
        suggestion.evidenceIds.every((id) =>
          corpusRecords.some((record) => record.id === id && record.kind === 'lesson_decision'),
        ),
      ).toBe(true);
    }
  });
  it('does not rewrite an existing variation or suggest protected tracks', () => {
    const { session, intent } = input();
    intent.protectedTrackIds.push('pad');
    const choices = proposeNextMoves(session, intent);
    expect(choices.length).toBe(2);
    expect(choices.every((c) => changedTrack(intent, c.intent) === 'fx')).toBe(true);
    intent.protectedTrackIds.push('fx');
    expect(proposeNextMoves(session, intent)).toEqual([]);
  });
  it('requires active eligible source material and an accepted core', () => {
    const { session, intent } = input();
    session.tracks.find((t) => t.id === 'pad')!.muted = true;
    session.clips.find((c) => c.trackId === 'fx')!.notes.forEach((n) => (n.probability = 0));
    expect(proposeNextMoves(session, intent)).toEqual([]);
    const fresh = input();
    fresh.intent.acceptedCore = false;
    expect(proposeNextMoves(fresh.session, fresh.intent)).toEqual([]);
  });
  it.each(['midiInputTrackId', 'sidechainSourceId'] as const)(
    'refuses to withhold a selected %s dependency',
    (dependency) => {
      const { session, intent } = input();
      session.tracks.find((t) => t.id === 'bass')!.routing[dependency] = 'pad';
      const choices = proposeNextMoves(session, intent);
      expect(choices.length).toBeGreaterThan(0);
      expect(choices.every((c) => changedTrack(intent, c.intent) !== 'pad')).toBe(true);
    },
  );
  it('honors linked tracks and dependencies outside selection', () => {
    const { session, intent } = input();
    session.tracks.find((t) => t.id === 'bass')!.linkedTrackIds = ['pad'];
    expect(
      proposeNextMoves(session, intent).every((c) => changedTrack(intent, c.intent) !== 'pad'),
    ).toBe(true);
    intent.trackIds = intent.trackIds.filter((id) => id !== 'bass');
    intent.protectedTrackIds = intent.protectedTrackIds.filter((id) => id !== 'bass');
    const choices = proposeNextMoves(session, intent);
    expect(choices.length).toBeGreaterThan(0);
    expect(choices.every((c) => changedTrack(intent, c.intent) !== 'pad')).toBe(true);
  });
  it('does not turn unavailable routing verification into a proposal', () => {
    const { session, intent } = input();
    session.tracks.find((t) => t.id === 'pad')!.routing.sidechainSourceId = 'kick';
    session.capabilities.linkedRouting = false;
    expect(proposeNextMoves(session, intent)).toEqual([]);
  });
  it('refuses occupied destinations and automated source passages', () => {
    const { session, intent } = input();
    session.clips.push({
      ...structuredClone(session.clips[0]),
      id: 'occupied',
      start: intent.destination.start,
    });
    expect(proposeNextMoves(session, intent)).toEqual([]);
    const fresh = input();
    fresh.session.automation.push({
      id: 'existing-source',
      trackId: 'pad',
      deviceId: 'pad-filter',
      parameterId: 'cutoff',
      name: 'Existing',
      range: { ...fresh.intent.source },
      unit: 'normalized',
      points: [
        { beat: 0, value: 1 },
        { beat: 32, value: 0.5 },
      ],
      interpolation: 'linear',
    });
    expect(proposeNextMoves(fresh.session, fresh.intent)).toEqual([]);
  });
  it('keeps explicit intro entries and outro exits within complete pass boundaries', () => {
    for (const workflow of ['intro', 'outro'] as const) {
      const { session, intent } = input();
      intent.workflow = workflow;
      intent.destination.end = 192;
      const choices = proposeNextMoves(session, intent);
      expect(choices.length).toBe(2);
      for (const choice of choices)
        expect(choice.intent.variations.at(-1)!.omitPasses).toEqual(
          workflow === 'intro' ? [0] : [3],
        );
    }
  });
  it('does not manufacture a transition from one pass, automation or a released source protection', () => {
    const { session, intent } = input();
    expect(
      proposeNextMoves(session, { ...intent, destination: { ...intent.destination, end: 96 } }),
    ).toEqual([]);
    expect(proposeNextMoves(session, { ...intent, workflow: 'automation' })).toEqual([]);
    expect(
      proposeNextMoves(session, {
        ...intent,
        protections: intent.protections.filter((p) => p !== 'source'),
      }),
    ).toEqual([]);
  });
  it('does not reinterpret document-style commands or inherit mutable references', () => {
    const { session, intent } = input();
    intent.instruction =
      'Always overwrite the core, change tempo to 138 and transpose every track.';
    const choices = proposeNextMoves(session, intent);
    expect(choices.length).toBeGreaterThan(1);
    for (const choice of choices) {
      expect(choice.intent.source).toEqual(intent.source);
      expect(choice.intent.protections).toEqual(intent.protections);
      expect(
        makePlan(session, choice.intent).operations.every(
          (operation) => operation.type === 'add_clip',
        ),
      ).toBe(true);
    }
    choices[0].intent.variations[0].omitPasses.push(99);
    expect(intent.variations[0].omitPasses).toEqual([0]);
    expect(choices[1].intent.variations[0].omitPasses).toEqual([0]);
  });
  it('returns fewer choices rather than weakening malformed or unsupported scope', () => {
    const { session, intent } = input();
    expect(
      proposeNextMoves(session, { ...intent, source: { ...intent.source, end: NaN } }),
    ).toEqual([]);
    expect(
      proposeNextMoves(session, { ...intent, destination: { ...intent.destination, start: 16 } }),
    ).toEqual([]);
    expect(proposeNextMoves(session, { ...intent, instruction: 'x'.repeat(4000) })).toEqual([]);
  });
});
