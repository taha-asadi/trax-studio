import { describe, expect, it } from 'vitest';
import type { Session } from '../src/contracts';
import { createFixtureSession } from '../src/engine';
import { planRequest, prepareRequest, resolveScope } from '../src/engine/request';
import { discoverMaterial } from '../src/engine/material';

function unlabelled(): Session {
  const session = createFixtureSession();
  session.tracks.forEach((t) => {
    t.role = 'unknown';
    t.roleSource = 'unresolved';
  });
  return session;
}
const source = { start: 0, end: 32, unit: 'beats' as const };

describe('request lifecycle', () => {
  it('turns a region and an empty goal into a safe unchanged proposal without roles', async () => {
    const { result, plan } = await planRequest(unlabelled(), {
      goal: '',
      source,
      genre: 'unspecified',
    });
    expect(result.question).toBeUndefined();
    expect(result.scope.trackIds).toHaveLength(6);
    expect(result.scope.excluded).toEqual([]);
    expect(result.destination).toEqual({ start: 32, end: 64, unit: 'beats' });
    expect(result.interpretation.mode).toBe('none');
    expect(plan?.status).toBe('ready');
    expect(plan?.operations).toHaveLength(6);
    expect(plan?.decisions?.[0]?.reason).toContain('repeats exactly');
  });
  it('interprets wording locally and lets knowledge choose the entering layer', async () => {
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'Create a 16 bar intro',
      source,
      genre: 'tech-house',
    });
    expect(result.interpretation.mode).toBe('local-guided');
    expect(result.intent?.workflow).toBe('intro');
    expect(result.destination.end - result.destination.start).toBe(64);
    expect(result.intent?.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
    expect(plan?.status).toBe('ready');
    expect(plan?.decisions?.find((d) => d.trackId === 'hats')?.choice).toBe('enter_later');
  });
  it('composes named sections in order, and asks one question when the wording is unclear', async () => {
    // Since the section composer, "an intro and an outro" is a two-section plan, not a question.
    const composed = await planRequest(createFixtureSession(), {
      goal: 'Create an intro and an outro',
      source,
      genre: 'tech-house',
    });
    expect(composed.plan?.status).toBe('ready');
    expect(composed.plan?.sections?.map((s) => s.kind)).toEqual(['intro', 'outro']);
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'Create an intro or an outro',
      source,
      genre: 'tech-house',
    });
    expect(plan).toBeUndefined();
    expect(result.question).toContain('Which one section');
  });
  it('gives a reason and next steps, never a substitute plan, when wording is outside the local vocabulary', async () => {
    // Audit F2: a rejected final interpretation used to fall through to a base-intent repeat.
    const { result, plan } = await planRequest(createFixtureSession(), {
      goal: 'make it sound more professional',
      source,
      genre: 'tech-house',
    });
    expect(result.interpretation.status).toBe('unsupported');
    expect(result.interpretation.explanation).toContain('outside this interpreter');
    expect(plan).toBeUndefined();
    expect(result.intent).toBeUndefined();
    expect(result.nextSteps?.length).toBeGreaterThan(0);
  });
  it('reports every automatic exclusion with its reason and follows dependencies', () => {
    const session = unlabelled();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'kick';
    session.clips.find((c) => c.trackId === 'kick')!.unsupportedSemantics = [
      'Kick clip cannot be copied yet.',
    ];
    const material = discoverMaterial(session, source);
    const scope = resolveScope(session, material, {});
    expect(scope.trackIds).not.toContain('kick');
    expect(scope.trackIds).not.toContain('bass');
    expect(scope.excluded.map((e) => [e.name, e.reason])).toEqual([
      ['01 · Foundation', 'Kick clip cannot be copied yet.'],
      ['02 · Sub movement', 'Depends on 01 · Foundation, which cannot be copied yet'],
    ]);
  });
  it('brings a copyable dependency along even when it was not asked for', () => {
    const session = unlabelled();
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'kick';
    const scope = resolveScope(session, discoverMaterial(session, source), { trackIds: ['bass'] });
    expect(scope.trackIds).toEqual(['kick', 'bass']);
  });
  it('places the destination after existing material on the chosen tracks', async () => {
    const session = unlabelled();
    session.clips.push({ ...session.clips[0]!, id: 'later', start: 40, duration: 6 });
    const result = await prepareRequest(session, { goal: '', source, genre: 'unspecified' });
    expect(result.destination.start).toBe(48);
  });
  it('explains an empty region instead of planning', async () => {
    const { result, plan } = await planRequest(unlabelled(), {
      goal: '',
      source: { start: 200, end: 232, unit: 'beats' },
      genre: 'unspecified',
    });
    expect(plan).toBeUndefined();
    expect(result.interpretation.explanation).toContain('no clips in this range');
  });
});
