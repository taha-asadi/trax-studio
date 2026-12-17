import type { ProducerIntent, Session, Track } from '../contracts';
import { makePlan } from './planner';
import { clipRange, copy, EngineError, hasActiveMaterial, overlaps } from './utils';
import { validateIntent, validateSession } from './validation';

export interface NextMoveSuggestion {
  /** A stable interface key only. This is never an operation ID or edit grant. */
  id: string;
  title: string;
  reason: string;
  intent: ProducerIntent;
  evidenceIds: string[];
}
const eligibleRoles: Track['role'][] = ['hats', 'percussion', 'pad', 'fx'];
type Direction = 'entry' | 'exit';
function dependencies(track: Track): string[] {
  return [
    ...track.linkedTrackIds,
    ...(track.routing.midiInputTrackId ? [track.routing.midiInputTrackId] : []),
    ...(track.routing.sidechainSourceId ? [track.routing.sidechainSourceId] : []),
  ];
}

/**
 * Optional, deterministic local proposals. Only explicit structured intent grants scope.
 * No host, history, preference or source mutation occurs. Every choice still needs Preview.
 */
export function proposeNextMoves(session: Session, intent: ProducerIntent): NextMoveSuggestion[] {
  try {
    validateIntent(intent);
    validateSession(session);
  } catch (error) {
    if (error instanceof EngineError && error.code === 'invalid_input') return [];
    throw error;
  }
  if (intent.workflow === 'automation' || intent.automation || !intent.acceptedCore) return [];
  if (!intent.protections.includes('source')) return [];
  const sourceLength = intent.source.end - intent.source.start;
  const passes = (intent.destination.end - intent.destination.start) / sourceLength;
  if (!Number.isInteger(passes) || passes < 2 || passes > 16) return [];
  const selected = new Set(intent.trackIds);
  const varied = new Set(intent.variations.map((variation) => variation.trackId));
  const protectedTracks = new Set(intent.protectedTrackIds);
  const eligible = session.tracks
    .filter(
      (track) =>
        selected.has(track.id) &&
        !track.muted &&
        track.roleSource !== 'unresolved' &&
        eligibleRoles.includes(track.role) &&
        !protectedTracks.has(track.id) &&
        !varied.has(track.id) &&
        session.clips.some(
          (clip) =>
            clip.trackId === track.id &&
            overlaps(clipRange(clip), intent.source) &&
            hasActiveMaterial(clip),
        ) &&
        // makePlan checks selected dependencies. Do not propose changing a trigger used outside scope.
        !session.tracks.some(
          (dependent) => !selected.has(dependent.id) && dependencies(dependent).includes(track.id),
        ),
    )
    .sort(
      (a, b) =>
        eligibleRoles.indexOf(a.role) - eligibleRoles.indexOf(b.role) || a.id.localeCompare(b.id),
    );
  const result: NextMoveSuggestion[] = [];
  const preferred: Direction = intent.workflow === 'outro' ? 'exit' : 'entry';
  const directions: Direction[] =
    intent.workflow === 'intro' || intent.workflow === 'outro'
      ? [preferred]
      : [preferred, preferred === 'entry' ? 'exit' : 'entry'];
  // Offer one direction per track before alternatives, without implying a quality ranking.
  for (const direction of directions)
    for (const track of eligible) {
      const omitPass = direction === 'entry' ? 0 : passes - 1;
      const action =
        direction === 'entry'
          ? `Withhold ${track.name} on pass 1 so it enters on pass 2.`
          : `Withhold ${track.name} on the final pass (${passes}) so it exits before that pass.`;
      const candidate = copy(intent);
      candidate.variations.push({ trackId: track.id, omitPasses: [omitPass] });
      candidate.instruction = `${intent.instruction}\nAdditional optional layer choice: ${action} Retain all previously requested variations and protections.`;
      if (candidate.instruction.length > 4000) continue;
      const plan = makePlan(session, candidate);
      if (plan.status !== 'ready') continue;
      result.push({
        id: `next-move-${direction}-${encodeURIComponent(track.id)}`,
        title:
          direction === 'entry'
            ? `Let ${track.name} enter on pass 2`
            : `Let ${track.name} exit for the final pass`,
        reason: `${action} This selected ${track.role} track has active source events. Your ${intent.variations.length ? 'existing layer choices, ' : ''}source and declared protections remain. Preview and audition to judge whether the change helps.`,
        intent: candidate,
        evidenceIds: [...new Set(plan.musicalBrief?.teaching.map((teaching) => teaching.id) ?? [])],
      });
      if (result.length === 3) return result;
    }
  return result;
}
