import type { Interpretation, ProducerIntent, Role } from '../contracts';
import { discoverMaterial } from '../engine/material';
import { selectGuidance } from '../knowledge';
import type { AssistantContext, AssistantProposal } from './mcp-server';
import { interpretProposal, type BoundedIntentProposal, type InterpretationContext } from './local';

/**
 * Shared by every real reasoning route (official assistant, local model): the permitted context
 * TRAX hands out and the mapping of a validated proposal back into a bounded intent.
 */
export interface ContextOptions {
  requestId: string;
  goal: string;
  /** Track names are shared only with this consent; otherwise neutral labels. */
  shareTrackNames: boolean;
  destinationDerived: boolean;
}
export function buildAssistantContext(
  context: InterpretationContext,
  options: ContextOptions,
): AssistantContext {
  const { session, baseIntent } = context;
  const material = discoverMaterial(session, baseIntent.source);
  const selected = new Set(baseIntent.trackIds);
  const guidance = selectGuidance(baseIntent, session)
    .slice(0, 8)
    .map((g) => ({
      id: g.patternId,
      title: g.title,
      reason: g.reason,
      sourceIds: g.sourceIds,
    }));
  return {
    schema: 'trax.assistant-context.v1',
    requestId: options.requestId,
    goal: options.goal.slice(0, 2000),
    tempo: session.tempo,
    meter: session.meter,
    region: {
      startBar: baseIntent.source.start / 4 + 1,
      bars: (baseIntent.source.end - baseIntent.source.start) / 4,
      summary: material.summary,
    },
    destination: {
      startBar: baseIntent.destination.start / 4 + 1,
      bars: (baseIntent.destination.end - baseIntent.destination.start) / 4,
      derived: options.destinationDerived,
    },
    tracks: material.tracks
      .filter((t) => !t.container)
      .map((t, index) => ({
        ref: `t${index + 1}`,
        label: options.shareTrackNames ? t.name.slice(0, 80) : `Track ${index + 1}`,
        part: t.role.role,
        confidence: t.role.confidence,
        kinds: [...new Set(t.clips.map((c) => c.kind))],
        included: selected.has(t.trackId),
        ...(t.blockers[0] ? { reason: t.blockers[0].slice(0, 160) } : {}),
        dependency: t.requiredBy.length > 0,
      })),
    capabilities: {
      midi: session.capabilities.addMidiClip,
      audio: session.capabilities.addAudioClip,
      automation: false,
      maxBars: 64,
    },
    allowedOutput: {
      workflow: ['develop', 'intro', 'outro', 'contrast'],
      optionalIntegerFields: ['destinationBars', 'sourceBars', 'destinationBar', 'hatEntryPass'],
      layerChoices: ['keep', 'enter_later', 'exit_final', 'withhold_all'],
      maxBars: 64,
    },
    guidance,
  };
}

/** Track refs in the context map back to session tracks in the same order. */
function refToTrackId(context: InterpretationContext, ref: string): string | undefined {
  const material = discoverMaterial(context.session, context.baseIntent.source);
  const tracks = material.tracks.filter((t) => !t.container);
  const index = Number(ref.replace(/^t/, '')) - 1;
  return tracks[index]?.trackId;
}

/**
 * A validated assistant proposal becomes a bounded intent through the same local rules as every
 * other route. Layer choices and keep-roles are applied here, protections are never removed.
 */
export function interpretAssistantProposal(
  proposal: AssistantProposal,
  context: InterpretationContext,
  mode: Interpretation['mode'],
): Interpretation {
  if (proposal.question)
    return {
      status: 'needs_clarification',
      question: proposal.question,
      explanation: proposal.note ?? 'The assistant needs one answer before proposing.',
      mode,
    };
  const bounded: BoundedIntentProposal = { workflow: proposal.workflow };
  if (proposal.destinationBars !== undefined) bounded.destinationBars = proposal.destinationBars;
  if (proposal.sourceBars !== undefined) bounded.sourceBars = proposal.sourceBars;
  if (proposal.destinationBar !== undefined) bounded.destinationBar = proposal.destinationBar;
  if (proposal.hatEntryPass !== undefined) bounded.hatEntryPass = proposal.hatEntryPass;
  const interpretation = interpretProposal(bounded, context);
  interpretation.mode = mode;
  if (!interpretation.intent) return interpretation;
  const intent: ProducerIntent = interpretation.intent;
  const sourceLength = intent.source.end - intent.source.start;
  const passes =
    sourceLength > 0
      ? Math.round((intent.destination.end - intent.destination.start) / sourceLength)
      : 1;
  const protectedRoles = new Set<Role>(proposal.keepRoles ?? []);
  if (protectedRoles.size)
    intent.protectedTrackIds = [
      ...new Set([
        ...intent.protectedTrackIds,
        ...context.session.tracks
          .filter((t) => intent.trackIds.includes(t.id) && protectedRoles.has(t.role))
          .map((t) => t.id),
      ]),
    ];
  // The same exceptions the rules apply: a track another track depends on, or a drum part that
  // may carry the kick, is never withheld on a route's say-so. The refusal is stated, not silent.
  const material = discoverMaterial(context.session, intent.source);
  const names = new Map(context.session.tracks.map((t) => [t.id, t.name]));
  const kept: string[] = [];
  for (const change of proposal.layerChanges ?? []) {
    const trackId = refToTrackId(context, change.trackRef);
    if (!trackId || !intent.trackIds.includes(trackId)) continue;
    if (intent.protectedTrackIds.includes(trackId)) continue;
    const track = material.tracks.find((t) => t.trackId === trackId);
    if (change.choice !== 'keep' && track?.requiredBy.length) {
      kept.push(
        `${track.name} stays in every repeat because it drives ${track.requiredBy.map((id) => names.get(id) ?? id).join(', ')}.`,
      );
      continue;
    }
    if (change.choice !== 'keep' && track?.role.mixedDrums) {
      kept.push(`${track.name} may carry the kick with the other drums, so it is not withheld.`);
      continue;
    }
    intent.variations = intent.variations.filter((v) => v.trackId !== trackId);
    const omit =
      change.choice === 'keep'
        ? []
        : change.choice === 'exit_final'
          ? [Math.max(0, passes - 1)]
          : change.choice === 'enter_later'
            ? Array.from(
                { length: Math.min(passes - 1, Math.max(1, change.afterPasses ?? 1)) },
                (_, i) => i,
              )
            : Array.from({ length: passes }, (_, i) => i);
    if (omit.length) intent.variations.push({ trackId, omitPasses: omit });
  }
  if (proposal.note)
    interpretation.explanation = `${proposal.note} ${interpretation.explanation}`.trim();
  if (kept.length)
    interpretation.explanation = `${interpretation.explanation} ${kept.join(' ')}`.trim();
  return interpretation;
}
