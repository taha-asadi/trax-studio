import { z } from 'zod';

/**
 * The desktop's validation of a renderer plan request. Every field the renderer can send must be
 * declared here: the schema is strict, so a missing field silently rejects the whole request.
 * Kept in its own module so a unit test can exercise it against real renderer payloads.
 */
export const rangeSchema = z
  .object({
    start: z.number().finite().min(0).max(1_000_000),
    end: z.number().finite().min(0).max(1_000_000),
    unit: z.literal('beats'),
  })
  .strict()
  .refine((value) => value.end > value.start);
export const planRequestSchema = z
  .object({
    requestId: z.string().min(1).max(80).optional(),
    resolution: z.literal('repeat_unchanged').optional(),
    acknowledgeUnknownDependencies: z.boolean().optional(),
    goal: z.string().max(4000),
    source: rangeSchema,
    destination: rangeSchema.optional(),
    destinationBars: z.number().int().min(1).max(1024).optional(),
    workflow: z.enum(['develop', 'intro', 'outro', 'contrast', 'automation']).optional(),
    trackIds: z.array(z.string().min(1).max(200)).max(64).optional(),
    excludeTrackIds: z.array(z.string().min(1).max(200)).max(128).optional(),
    sections: z
      .array(
        z
          .object({
            kind: z.enum(['intro', 'core', 'variation', 'outro', 'contrast']),
            bars: z.number().int().min(1).max(1024).optional(),
            repeats: z.number().int().min(1).max(16).optional(),
            releaseRoles: z
              .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
              .max(8)
              .optional(),
            keepRoles: z
              .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
              .max(8)
              .optional(),
            variation: z.boolean().optional(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
    releaseRoles: z
      .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
      .max(8)
      .optional(),
    keepRoles: z
      .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
      .max(8)
      .optional(),
    variations: z
      .array(
        z
          .object({
            trackId: z.string().min(1).max(200),
            omitPasses: z.array(z.number().int().min(0).max(15)).max(16),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    layerChoices: z
      .array(
        z
          .object({
            trackId: z.string().min(1).max(200),
            choice: z.enum(['keep', 'enter_later', 'exit_final', 'withhold_all']),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    genre: z.enum(['tech-house', 'vocal-house', 'future-rave', 'trance', 'unspecified']),
  })
  .strict();
