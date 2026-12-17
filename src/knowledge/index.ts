import type { GuidanceUse, KnowledgePattern, ProducerIntent, Session } from '../contracts';
import rawPatterns from './patterns.json';
import manifest from './import-manifest.json';
import { EngineError } from '../engine/utils';

export function validateKnowledge(value: unknown): asserts value is KnowledgePattern[] {
  if (!Array.isArray(value) || value.length > 128)
    throw new EngineError('knowledge_invalid', 'Knowledge must be a bounded array.');
  const ids = new Set<string>();
  for (const p of value as KnowledgePattern[]) {
    if (
      !p ||
      typeof p.id !== 'string' ||
      ids.has(p.id) ||
      p.version !== 1 ||
      p.rights !== 'internal_analysis_only' ||
      p.preferenceStatus !== 'not_a_preference'
    )
      throw new EngineError(
        'knowledge_invalid',
        'Knowledge identity, provenance or preference classification is invalid.',
      );
    ids.add(p.id);
    if (
      !p.sourceIds.length ||
      !p.citations.length ||
      !p.exceptions.length ||
      !p.attribution ||
      !p.confidence ||
      !p.stages.length
    )
      throw new EngineError('knowledge_invalid', 'Incomplete knowledge provenance.');
    for (const c of p.citations)
      if (
        !c.document.startsWith('Producer-Discovery-2026-09-18/') ||
        c.document.includes('..') ||
        c.document.startsWith('/') ||
        !c.locator
      )
        throw new EngineError(
          'knowledge_invalid',
          'Citation must be a bounded source-relative locator.',
        );
  }
}
validateKnowledge(rawPatterns);
export const patterns: readonly KnowledgePattern[] = rawPatterns;
export const knowledgeSummary = {
  count: patterns.length,
  ids: patterns.map((p) => p.id),
  source: manifest.sourceVersion,
};

/** Context selects evidence; genre never grants permission or invents a preference. */
export function selectGuidance(intent: ProducerIntent, session: Session): GuidanceUse[] {
  const selectedTracks = session.tracks.filter((t) => intent.trackIds.includes(t.id));
  const hasVariation = intent.variations.some((v) => v.omitPasses.length > 0);
  const hasLinks = selectedTracks.some(
    (t) => t.linkedTrackIds.length || t.routing.midiInputTrackId,
  );
  const hasSidechain = selectedTracks.some((t) => t.routing.sidechainSourceId);
  const hasOffGrid = session.clips
    .filter((c) => intent.trackIds.includes(c.trackId))
    .some((c) => c.notes.some((n) => Math.abs(n.start * 4 - Math.round(n.start * 4)) > 1e-8));
  const hasFx = selectedTracks.some(
    (t) => t.role === 'fx' && session.clips.some((c) => c.trackId === t.id),
  );
  const roleOf = new Map(session.tracks.map((t) => [t.id, t.role]));
  const foundationWithheld = intent.variations.some(
    (v) => v.omitPasses.length > 0 && ['kick', 'bass'].includes(roleOf.get(v.trackId) ?? ''),
  );
  const stagedEntries =
    intent.workflow === 'intro' && intent.variations.filter((v) => v.omitPasses.length).length >= 2;
  const applies: Record<string, boolean> = {
    'trax.d003':
      foundationWithheld &&
      selectedTracks.some(
        (t) => t.routing.sidechainSourceId && roleOf.get(t.routing.sidechainSourceId) === 'kick',
      ),
    'trax.d080': stagedEntries,
    'trax.d081': stagedEntries,
    'trax.d088': intent.workflow === 'develop' && hasVariation,
    'trax.d089': intent.workflow === 'contrast' && foundationWithheld,
    'trax.d006': intent.acceptedCore,
    'trax.d021': hasVariation,
    'trax.d034': hasLinks,
    'trax.d035': intent.protections.includes('notes') || intent.protections.includes('timing'),
    'trax.d036': hasVariation,
    'trax.d042': intent.acceptedCore,
    'trax.d043': true,
    'trax.d061': hasOffGrid,
    'trax.d073': hasSidechain,
    'trax.d097': intent.workflow === 'automation',
    'trax.d102': intent.workflow === 'automation',
    'trax.d111': hasFx,
    'trax.d116': intent.workflow === 'intro' || intent.workflow === 'outro',
  };
  return patterns
    .filter((p) => p.stages.includes(intent.workflow) && applies[p.id])
    .map((p) => ({
      patternId: p.id,
      title: p.title,
      reason: `${p.trigger} ${p.genres.includes(intent.genre) ? 'The source genre matches this context.' : 'This is a transferable teaching example; the current instruction controls its use.'}`,
      sourceIds: [...p.sourceIds],
      evidenceKind: p.evidenceKind,
      exceptions: [...p.exceptions],
    }));
}
