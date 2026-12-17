import type { LayerVariation, ProducerIntent, Role, Session, Workflow } from '../contracts';
import { patterns } from '../knowledge';
import type { RegionMaterial } from './material';
import { discoverMaterial } from './material';

/**
 * Knowledge-informed layer decisions. The imported teaching patterns decide which existing layer
 * changes for an intro, outro or contrast when the producer has not said, and how a later entry
 * is timed. An explicit producer choice always wins, and a relevant exception (a layer that
 * drives another track, or a mixed drum part that may carry the kick) removes a candidate.
 * Evidence never authorizes a write; the result is still an intent that the planner preflights.
 */
export type LayerChoice = 'keep' | 'enter_later' | 'exit_final' | 'withhold_all';
export interface LayerDecision {
  trackId: string;
  name: string;
  choice: LayerChoice;
  afterBars?: number;
  patternIds: string[];
  reason: string;
  overriddenBy?: 'instruction' | 'exception';
}
/** Facts read from the producer's own wording by ordinary code (see engine/cues.ts). */
export interface DecisionCues {
  /** The repeat should differ from the source through an existing layer, not new notes. */
  variation?: boolean;
  /** The producer named a breakdown. */
  breakdown?: boolean;
  /** Tracks the producer explicitly released from the foundation protection. */
  releasedTrackIds?: string[];
}
export interface DecisionInput {
  session: Session;
  intent: ProducerIntent;
  goal: Workflow;
  /** Explicit producer layer choices, from a control or parsed wording. */
  explicit?: LayerVariation[];
  material?: RegionMaterial;
  cues?: DecisionCues;
}
export interface DecisionResult {
  variations: LayerVariation[];
  decisions: LayerDecision[];
  /** Present when a consequential ambiguity remains; the caller asks instead of guessing. */
  question?: string;
}

/** Layers a producer usually lets arrive later or leave first, most decorative first. */
const decorativeOrder: Role[] = ['hats', 'fx', 'percussion', 'pad', 'lead'];
/** Extras an opening holds back until halfway (trax.d080/d081): never the lead, never the first layer. */
const stagedExtras: Role[] = ['percussion', 'fx', 'pad'];
/** Layers reserved on a first pass so the repeat brings something back (trax.d088/d036). */
const reservedOrder: Role[] = ['hats', 'fx', 'percussion', 'pad'];

/**
 * A short FX event at the very start of the region marks the section boundary (the crash that
 * stays in the lesson's opening). It is never held back or withheld by knowledge.
 */
function boundaryMarker(track: RegionMaterial['tracks'][number], regionStart: number): boolean {
  if (track.role.role !== 'fx') return false;
  const active = track.clips.filter((c) => c.active);
  return (
    active.length > 0 &&
    active.every((c) => Math.abs(c.start - regionStart) < 1e-6 && c.duration <= 4)
  );
}
const has = (id: string) => patterns.some((p) => p.id === id);
const cite = (...ids: string[]) => ids.filter(has);

function passesOf(intent: ProducerIntent): { sourceBars: number; passes: number } {
  const sourceLength = intent.source.end - intent.source.start;
  return {
    sourceBars: sourceLength / 4,
    passes:
      sourceLength > 0 ? (intent.destination.end - intent.destination.start) / sourceLength : 0,
  };
}
function describe(choice: LayerChoice, afterBars?: number): string {
  return choice === 'enter_later'
    ? `enters after ${afterBars} bars`
    : choice === 'exit_final'
      ? 'leaves before the final repeat'
      : choice === 'withhold_all'
        ? 'stays out of the new section'
        : 'plays throughout';
}
function choiceOf(variation: LayerVariation, passes: number): LayerChoice {
  const omit = [...variation.omitPasses].sort((a, b) => a - b);
  if (!omit.length) return 'keep';
  if (omit.length >= passes) return 'withhold_all';
  if (omit.length === 1 && omit[0] === passes - 1) return 'exit_final';
  if (omit.every((pass, index) => pass === index)) return 'enter_later';
  return 'withhold_all';
}

export function decideLayers(input: DecisionInput): DecisionResult {
  const { session, intent, goal } = input;
  const { sourceBars, passes } = passesOf(intent);
  const material = input.material ?? discoverMaterial(session, intent.source);
  const names = new Map(session.tracks.map((t) => [t.id, t.name]));
  const selected = new Set(intent.trackIds);
  const decisions: LayerDecision[] = [];
  // 1. Explicit producer choices win outright, with one exception the teaching insists on: a
  // track another selected track depends on (a sidechain trigger, a MIDI input) is not withheld
  // while the dependent track keeps playing those passes. That is a question, not a guess.
  // An explicit "every pass" is a constraint, not a plan: the track is kept out of the knowledge's
  // candidates and the knowledge still decides the rest. Only an explicit change ends the search.
  const explicitAll = (input.explicit ?? []).filter((v) => selected.has(v.trackId));
  const explicitKeeps = explicitAll.filter((v) => !v.omitPasses.length);
  const keptByChoice = new Set(explicitKeeps.map((v) => v.trackId));
  if (explicitAll.some((v) => v.omitPasses.length)) {
    const explicit = explicitAll;
    for (const variation of explicit) {
      if (!variation.omitPasses.length) continue;
      const track = material.tracks.find((t) => t.trackId === variation.trackId);
      const stillPlaying = (track?.requiredBy ?? []).filter((id) => {
        if (!selected.has(id)) return false;
        const dependent = explicit.find((v) => v.trackId === id);
        return !variation.omitPasses.every((pass) => dependent?.omitPasses.includes(pass));
      });
      if (track && stillPlaying.length) {
        const dependents = stillPlaying.map((id) => names.get(id) ?? id).join(', ');
        const ducking = session.tracks.some(
          (t) => stillPlaying.includes(t.id) && t.routing.sidechainSourceId === track.trackId,
        );
        decisions.push({
          trackId: track.trackId,
          name: track.name,
          choice: 'keep',
          patternIds: cite(track.role.role === 'kick' ? 'trax.d003' : 'trax.d073'),
          reason: `${track.name} drives ${dependents}${ducking ? ' (sidechain)' : ''}, so taking it out there would also stop that movement.`,
          overriddenBy: 'exception',
        });
        return {
          variations: [],
          decisions,
          question: `${track.name} drives ${dependents}${ducking ? "'s ducking" : ''}. Should ${dependents} leave the same passes, or should ${track.name} stay?${ducking && track.role.role === 'kick' ? ' (The lesson keeps the pumping with a separate silent trigger, which this operation cannot create.)' : ''}`,
        };
      }
    }
    for (const variation of explicit) {
      const choice = choiceOf(variation, Math.max(1, Math.round(passes)));
      decisions.push({
        trackId: variation.trackId,
        name: names.get(variation.trackId) ?? variation.trackId,
        choice,
        afterBars: choice === 'enter_later' ? variation.omitPasses.length * sourceBars : undefined,
        patternIds: [],
        reason: `Your choice: ${names.get(variation.trackId) ?? variation.trackId} ${describe(choice, variation.omitPasses.length * sourceBars)}.`,
      });
    }
    return { variations: explicit, decisions };
  }
  for (const keep of explicitKeeps)
    decisions.push({
      trackId: keep.trackId,
      name: names.get(keep.trackId) ?? keep.trackId,
      choice: 'keep',
      patternIds: [],
      reason: `Your choice: ${names.get(keep.trackId) ?? keep.trackId} plays throughout.`,
    });
  const wholePasses = Number.isInteger(passes) && passes >= 1 ? passes : 0;
  const eligible = (roles: Role[]) =>
    material.tracks
      .filter(
        (t) =>
          selected.has(t.trackId) &&
          t.contributes &&
          !t.container &&
          !intent.protectedTrackIds.includes(t.trackId) &&
          !keptByChoice.has(t.trackId) &&
          roles.includes(t.role.role),
      )
      // Ties between two layers of the same part are broken by stable track identity, not by
      // the order tracks happen to be listed in, so reordering a set never changes the plan.
      .sort(
        (a, b) =>
          roles.indexOf(a.role.role) - roles.indexOf(b.role.role) ||
          a.trackId.localeCompare(b.trackId),
      );
  const blocked = (candidate: RegionMaterial['tracks'][number]): LayerDecision | undefined => {
    if (candidate.requiredBy.length)
      return {
        trackId: candidate.trackId,
        name: candidate.name,
        choice: 'keep',
        patternIds: cite('trax.d073'),
        reason: `${candidate.name} drives ${candidate.requiredBy.map((id) => names.get(id) ?? id).join(', ')}, so it stays in every repeat.`,
        overriddenBy: 'exception',
      };
    if (candidate.role.mixedDrums)
      return {
        trackId: candidate.trackId,
        name: candidate.name,
        choice: 'keep',
        patternIds: cite('trax.d021'),
        reason: `${candidate.name} may carry the kick with the other drums, so it is not withheld without your say.`,
        overriddenBy: 'exception',
      };
    if (boundaryMarker(candidate, intent.source.start))
      return {
        trackId: candidate.trackId,
        name: candidate.name,
        choice: 'keep',
        patternIds: cite('trax.d080', 'trax.d089'),
        reason: `${candidate.name} is a short event at the section start that marks the change, so it stays.`,
        overriddenBy: 'exception',
      };
    return undefined;
  };
  // 2. Plain development: repeat what exists rather than adding change nobody asked for,
  // unless the producer asked for the repeat to differ (trax.d088: hold a layer back on the
  // first pass so it returns; the original phrase is never edited).
  if (goal === 'develop' && input.cues?.variation && wholePasses >= 2) {
    let reserved: (typeof material.tracks)[number] | undefined;
    for (const candidate of eligible(reservedOrder)) {
      const exception = blocked(candidate);
      if (exception) {
        decisions.push(exception);
        continue;
      }
      reserved = candidate;
      break;
    }
    if (!reserved)
      return {
        variations: [],
        decisions,
        question:
          'Which layer should be held back on the first pass so the repeat brings it in? None of the selected hats, effect, percussion or pad layers can leave on its own.',
      };
    decisions.push({
      trackId: reserved.trackId,
      name: reserved.name,
      choice: 'enter_later',
      afterBars: sourceBars,
      patternIds: cite('trax.d088', 'trax.d036', 'trax.d042'),
      reason: `${reserved.name} (${reserved.role.role}) is held back on the first pass and returns after ${sourceBars} bars, so the repeat brings something back without changing the original phrase. Say “repeat unchanged” for an exact repeat.`,
    });
    return { variations: [{ trackId: reserved.trackId, omitPasses: [0] }], decisions };
  }
  if (goal === 'develop' || goal === 'automation') {
    decisions.push({
      trackId: '',
      name: 'All selected tracks',
      choice: 'keep',
      patternIds: cite('trax.d042'),
      reason:
        'No layer change was requested, so the existing material repeats exactly. You can still bring a layer in later.',
    });
    return { variations: [], decisions };
  }
  // 3. Intro, outro, contrast: knowledge picks the layer to change and how, with exceptions.
  const candidates = eligible(decorativeOrder);
  let chosen: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    const exception = blocked(candidate);
    if (exception) {
      decisions.push(exception);
      continue;
    }
    chosen = candidate;
    break;
  }
  if (!chosen || wholePasses < 1) {
    const question =
      candidates.length === 0
        ? `Which layer should change for the ${goal}? None of the selected tracks is a hats, effect, percussion, pad or lead part that can safely leave.${goal === 'contrast' && input.cues?.breakdown ? ' Say “without the kick” to take the foundation out for the breakdown.' : ''}`
        : `Which layer should change for the ${goal}? The usual candidates drive other tracks or may carry the kick.`;
    return { variations: [], decisions, question };
  }
  let variation: LayerVariation;
  let choice: LayerChoice;
  let afterBars: number | undefined;
  if (goal === 'outro') {
    choice = wholePasses > 1 ? 'exit_final' : 'withhold_all';
    variation = { trackId: chosen.trackId, omitPasses: wholePasses > 1 ? [wholePasses - 1] : [0] };
  } else if (goal === 'intro' && wholePasses > 1) {
    choice = 'enter_later';
    afterBars = sourceBars;
    variation = { trackId: chosen.trackId, omitPasses: [0] };
  } else {
    choice = 'withhold_all';
    variation = {
      trackId: chosen.trackId,
      omitPasses: Array.from({ length: wholePasses }, (_, i) => i),
    };
  }
  decisions.push({
    trackId: chosen.trackId,
    name: chosen.name,
    choice,
    afterBars,
    patternIds: cite(
      'trax.d021',
      goal === 'outro' ? 'trax.d116' : 'trax.d036',
      goal === 'intro' ? 'trax.d116' : '',
    ),
    reason: `${chosen.name} (${chosen.role.role}${chosen.role.confidence === 'confirmed' ? '' : `, ${chosen.role.confidence}`}) ${describe(choice, afterBars)}; the foundation keeps playing. Change it under More options if you want a different layer.${goal === 'contrast' && input.cues?.breakdown ? ' Kick and bass stay protected for this breakdown until you say “without the kick” or “without the bass”.' : ''}`,
  });
  const variations: LayerVariation[] = [variation];
  // 4. A longer opening is staged (trax.d080/d081): the first layer enters after one pass,
  // extra percussion, effects and pads are held back until halfway. Two passes have a single
  // entry point, so nothing extra is held back there; the lead is never treated as an extra.
  if (goal === 'intro' && wholePasses >= 3) {
    const halfway = Math.ceil(wholePasses / 2);
    for (const extra of eligible(stagedExtras)) {
      if (extra.trackId === chosen.trackId) continue;
      const exception = blocked(extra);
      if (exception) {
        if (!decisions.some((d) => d.trackId === extra.trackId)) decisions.push(exception);
        continue;
      }
      variations.push({
        trackId: extra.trackId,
        omitPasses: Array.from({ length: halfway }, (_, i) => i),
      });
      decisions.push({
        trackId: extra.trackId,
        name: extra.name,
        choice: 'enter_later',
        afterBars: halfway * sourceBars,
        patternIds: cite('trax.d081', 'trax.d080'),
        reason: `${extra.name} (${extra.role.role}) is held back until halfway and enters after ${halfway * sourceBars} bars, so the opening builds instead of running flat.`,
      });
    }
  }
  return { variations, decisions };
}
