import type { MusicalBrief, ProducerIntent, Session } from '../contracts';
import { adviseFromCorpus } from '../knowledge/corpus';
import { clipRange, hasActiveMaterial, overlaps } from './utils';

/** Teaching informs an explanation and listening checks. It never supplies edit authority. */
export function createMusicalBrief(session: Session, intent: ProducerIntent): MusicalBrief {
  const tracks = session.tracks.filter((t) => intent.trackIds.includes(t.id));
  const active = tracks.filter(
    (t) =>
      !t.muted &&
      session.clips.some(
        (c) => c.trackId === t.id && overlaps(clipRange(c), intent.source) && hasActiveMaterial(c),
      ),
  );
  const advice = adviseFromCorpus({
    query: intent.instruction,
    workflow: intent.workflow,
    genre: intent.genre,
    observedRoles: active.map((t) => t.role),
    limit: 6,
  });
  const changing = active.filter((t) =>
    intent.variations.some((v) => v.trackId === t.id && v.omitPasses.length),
  );
  const mechanism =
    intent.workflow === 'automation'
      ? 'Change the explicitly selected parameter over the candidate range, then restore its declared baseline.'
      : changing.length
        ? `Change the presence of ${changing.map((t) => t.name).join(', ')} between the explicitly chosen passes.`
        : 'Extend the arrangement by repeating existing material. No new layer contrast is requested.';
  return {
    mechanism,
    observedRoles: [...new Set(active.map((t) => t.role))],
    context: `${session.tempo} BPM, ${session.meter.numerator}/${session.meter.denominator}. ${intent.genre === 'unspecified' ? 'No genre assumption.' : `Producer selected ${intent.genre}.`} Track roles are session metadata; active clip events do not prove their audible contribution.`,
    auditionQuestions: [
      changing.length
        ? `Can you clearly hear the intended change in ${changing.map((t) => t.name).join(', ')} with the full arrangement playing?`
        : intent.workflow === 'automation'
          ? 'Is the parameter movement audible, useful in the full mix, and back at the intended baseline afterward?'
          : 'Does this repetition add useful duration, or does the passage need an explicit entry, exit or other change?',
      intent.workflow === 'intro'
        ? 'Does the opening establish groove and leave room for the main arrival?'
        : intent.workflow === 'outro'
          ? 'Does the exit make musical sense and retain the elements needed for the intended transition?'
          : intent.workflow === 'contrast'
            ? 'Is the contrast clear at a matched playback level without losing the identity of the core?'
            : 'Does the phrase develop naturally across its boundary while the accepted core still feels intact?',
      'Compare source and candidate in context. Keep only if you prefer the result; restoration remains available.',
    ],
    teaching: advice.teaching
      .filter((x) => x.applicability === 'contextual_example')
      .map((x) => ({
        id: x.record.id,
        title: x.record.title,
        reason: x.applicabilityReason,
        citations: x.record.citations,
        exceptions: x.record.exceptions.slice(0, 4),
      })),
    referenceClaims: advice.brainClaims.slice(0, 3).map((x) => ({
      id: x.record.id,
      claim: x.record.brain?.originalClaim ?? x.record.title,
      reconciliation: x.record.brain?.reconciliation ?? x.record.rationale,
      citations: x.record.citations,
    })),
    questions: advice.questions.slice(0, 4),
    authority: 'current_intent_only',
    musicalAcceptance: 'requires_audition',
  };
}
