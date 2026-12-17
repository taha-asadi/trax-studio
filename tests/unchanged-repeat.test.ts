import { describe, expect, it, vi } from 'vitest';
import { createFixtureSession, Engine, FixtureHost, MemoryJournal } from '../src/engine';
import { planRequest, type PlanRequest } from '../src/engine/request';
import { planRequestSchema } from '../src/desktop/plan-request-schema';

const source = { start: 0, end: 32, unit: 'beats' as const };
const destination = { start: 64, end: 128, unit: 'beats' as const };
const request: PlanRequest = {
  source,
  destination,
  genre: 'unspecified',
  goal: 'Make a 16 bar intro',
};
function unknownDependencies() {
  const session = createFixtureSession();
  session.capabilities.linkedRouting = false;
  session.capabilities.dependencyCoverage = 'unknown';
  return session;
}

describe('explicit unchanged-repeat alternative', () => {
  it('resolves the repeated dependency gate in one fresh preview, without acknowledging it', async () => {
    const session = unknownDependencies();
    const before = structuredClone(session);
    const gated = await planRequest(session, request);
    expect(gated.plan?.status).toBe('cannot_verify_safely');
    expect(gated.plan?.resolutions).toContainEqual(
      expect.objectContaining({ kind: 'repeat_unchanged' }),
    );
    const repeat = await planRequest(session, { ...request, resolution: 'repeat_unchanged' });
    expect(repeat.plan?.status).toBe('ready');
    expect(repeat.plan?.id).not.toBe(gated.plan?.id);
    expect(repeat.plan?.intent.source).toEqual(source);
    expect(repeat.plan?.intent.destination).toEqual(destination);
    expect(repeat.plan?.intent.workflow).toBe('develop');
    expect(repeat.plan?.intent.variations).toEqual([]);
    expect(repeat.plan?.intent.acknowledgedUnknownDependencies).toBeUndefined();
    expect(repeat.plan?.operations).toHaveLength(12);
    expect(session).toEqual(before);
  });
  it('replaces section requests and explicit layer changes, and cannot be reinterpreted by a model', async () => {
    const interpreter = vi.fn(async () => {
      throw new Error('An explicit exact repeat needs no interpretation');
    });
    const resolved = await planRequest(
      unknownDependencies(),
      {
        ...request,
        destination: { ...destination, end: 160 },
        goal: 'An intro, then a breakdown without the kick',
        workflow: 'intro',
        sections: [
          { kind: 'intro', bars: 16 },
          { kind: 'contrast', bars: 8, releaseRoles: ['kick'] },
        ],
        releaseRoles: ['kick'],
        keepRoles: ['lead'],
        variations: [{ trackId: 'hats', omitPasses: [0] }],
        layerChoices: [{ trackId: 'pad', choice: 'withhold_all' }],
        acknowledgeUnknownDependencies: true,
        resolution: 'repeat_unchanged',
      },
      interpreter,
    );
    expect(interpreter).not.toHaveBeenCalled();
    expect(resolved.plan?.status).toBe('ready');
    expect(resolved.plan?.sections).toBeUndefined();
    expect(resolved.plan?.intent.sections).toBeUndefined();
    expect(resolved.plan?.intent.instruction).toBe('Repeat this region unchanged.');
    expect(resolved.plan?.intent.destination).toEqual({ ...destination, end: 160 });
    expect(resolved.plan?.intent.variations).toEqual([]);
    expect(resolved.plan?.operations).toHaveLength(18);
    expect(resolved.plan?.intent.protectedTrackIds).toEqual(
      expect.arrayContaining(['kick', 'bass']),
    );
  });
  it('retains explicit exclusions and reports material that is still unsupported', async () => {
    const session = unknownDependencies();
    session.clips.find((c) => c.trackId === 'fx')!.unsupportedSemantics = [
      'Unverified clip envelope',
    ];
    const { plan, result } = await planRequest(session, {
      ...request,
      excludeTrackIds: ['pad'],
      resolution: 'repeat_unchanged',
    });
    expect(plan?.status).toBe('ready');
    expect(result.scope.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ trackId: 'pad', reason: 'Left out at your request' }),
        expect.objectContaining({
          trackId: 'fx',
          reason: expect.stringContaining('Unverified clip envelope'),
        }),
      ]),
    );
    expect(plan?.operations).toHaveLength(8);
    expect(plan?.intent.trackIds).not.toContain('pad');
    expect(plan?.intent.trackIds).not.toContain('fx');
  });
  it('keeps an explicit track scope narrow instead of adding other eligible tracks', async () => {
    const { plan } = await planRequest(unknownDependencies(), {
      ...request,
      trackIds: ['hats'],
      resolution: 'repeat_unchanged',
    });
    expect(plan?.status).toBe('ready');
    expect(plan?.intent.trackIds).toEqual(['hats']);
    expect(plan?.operations).toHaveLength(2);
  });
  it('still refuses an occupied or non-integral destination rather than silently moving it', async () => {
    for (const dest of [
      { start: 0, end: 64, unit: 'beats' as const },
      { ...destination, end: 110 },
    ]) {
      const { plan } = await planRequest(unknownDependencies(), {
        ...request,
        destination: dest,
        resolution: 'repeat_unchanged',
      });
      expect(plan?.status).not.toBe('ready');
      expect(plan?.operations).toEqual([]);
      expect(plan?.intent.destination).toEqual(dest);
    }
  });
  it('still needs explicit application and preserves ordinary engine apply and restore', async () => {
    const session = unknownDependencies();
    const host = new FixtureHost(session);
    const engine = new Engine(host, new MemoryJournal());
    await engine.init();
    const planned = await engine.planRequest({ ...request, resolution: 'repeat_unchanged' });
    expect((await host.read()).clips).toEqual(session.clips);
    const task = await engine.apply(planned.plan!.id);
    expect(task.status).toBe('verified');
    expect((await engine.restore(task.id)).status).toBe('restored');
    expect((await host.read()).clips).toEqual(session.clips);
  });
  it('passes the explicit resolution through strict desktop IPC and rejects unrecognized resolutions', () => {
    expect(planRequestSchema.parse({ ...request, resolution: 'repeat_unchanged' }).resolution).toBe(
      'repeat_unchanged',
    );
    expect(planRequestSchema.safeParse({ ...request, resolution: 'apply_anyway' }).success).toBe(
      false,
    );
  });
});
