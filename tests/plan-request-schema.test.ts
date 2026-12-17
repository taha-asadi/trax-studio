import { describe, expect, it } from 'vitest';
import type { PlanRequest } from '../src/engine/request';
import { planRequestSchema } from '../src/desktop/plan-request-schema';

/**
 * The desktop validates renderer plan requests with a strict schema. A field the renderer can
 * send but the schema does not declare rejects the whole request silently; the refutation probe
 * found exactly that for the dependency acknowledgement. This test sends every renderer field.
 */
describe('plan-request IPC schema', () => {
  it('accepts every field the renderer can send', () => {
    const full: PlanRequest = {
      requestId: 'req-abc-12',
      resolution: 'repeat_unchanged',
      goal: 'A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice',
      source: { start: 0, end: 32, unit: 'beats' },
      destination: { start: 64, end: 128, unit: 'beats' },
      destinationBars: 16,
      workflow: 'intro',
      trackIds: ['kick', 'bass'],
      excludeTrackIds: ['fx'],
      sections: [
        { kind: 'intro', bars: 16, keepRoles: ['lead'] },
        { kind: 'contrast', bars: 16, releaseRoles: ['kick'], variation: false },
        { kind: 'core', repeats: 2, variation: true },
      ],
      releaseRoles: ['bass'],
      keepRoles: ['hats'],
      variations: [{ trackId: 'pad', omitPasses: [0, 1] }],
      layerChoices: [
        { trackId: 'hats', choice: 'keep' },
        { trackId: 'fx', choice: 'exit_final' },
      ],
      acknowledgeUnknownDependencies: true,
      genre: 'unspecified',
    };
    const parsed = planRequestSchema.safeParse(full);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
    expect(parsed.success && parsed.data.acknowledgeUnknownDependencies).toBe(true);
    expect(parsed.success && parsed.data.layerChoices?.length).toBe(2);
  });
  it('rejects unknown fields and out-of-range values', () => {
    expect(
      planRequestSchema.safeParse({
        goal: '',
        source: { start: 0, end: 32, unit: 'beats' },
        genre: 'unspecified',
        applyNow: true,
      }).success,
    ).toBe(false);
    expect(
      planRequestSchema.safeParse({
        goal: '',
        source: { start: 0, end: 32, unit: 'beats' },
        genre: 'unspecified',
        layerChoices: [{ trackId: 'hats', choice: 'sideways' }],
      }).success,
    ).toBe(false);
    expect(
      planRequestSchema.safeParse({
        goal: '',
        source: { start: 32, end: 0, unit: 'beats' },
        genre: 'unspecified',
      }).success,
    ).toBe(false);
  });
});
