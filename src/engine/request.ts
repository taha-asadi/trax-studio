import type {
  Interpretation,
  LayerChoice,
  LayerChoiceRequest,
  LayerVariation,
  Plan,
  PlanSection,
  ProducerIntent,
  Range,
  Role,
  SectionRequest,
  Session,
  Workflow,
} from '../contracts';
import type { InterpretationContext } from '../interaction/local';
import { parseLocalIntent } from '../interaction/local';
import {
  describeContextLine,
  describeStartingContext,
  proposeNextSteps,
  readRequestKind,
  type NextStep,
  type StartingContext,
} from './context';
import { readWordingCues } from './cues';
import { composeSections, parseScopedSections, sectionLabels } from './sections';
import { decideLayers, type LayerDecision } from './decisions';
import { defaultScope, discoverMaterial, type Confidence, type RegionMaterial } from './material';
import { makePlan } from './planner';
import { clipRange, copy, overlaps } from './utils';

/**
 * The app-level request lifecycle: a working region and a goal in, a proposal out.
 * Observation (what is in the region) stays separate from interpretation (what it probably
 * is and what the producer means). Every automatic scope decision is reported with its reason;
 * nothing is left out silently, and a single task-consequential question replaces a guess.
 */
export interface PlanRequest {
  /** An explicit producer alternative. It replaces creative choices, never host safety checks. */
  resolution?: 'repeat_unchanged';
  /** Free wording. Empty means "repeat this region unchanged". */
  goal: string;
  source: Range;
  /** Explicit destination; otherwise the request derives one after the existing material. */
  destination?: Range;
  destinationBars?: number;
  /** Explicit goal from a control. Wording can still refine it. */
  workflow?: Workflow;
  /** Explicit scope; otherwise every copyable contributing track is used. */
  trackIds?: string[];
  excludeTrackIds?: string[];
  /** Renderer-side identity of this request, so a superseded reply can be told apart. */
  requestId?: string;
  /** The producer confirmed that nothing is triggered by the withheld tracks (host cannot verify). */
  acknowledgeUnknownDependencies?: boolean;
  /** Explicit layer choices from a control. They override knowledge defaults. */
  variations?: LayerVariation[];
  /**
   * The per-track control choices as the producer made them, valid for the whole destination
   * whatever its length: keep (an explicit "every pass"), enter later, exit before the final
   * pass, or leave out entirely. They are resolved here, never guessed from pass numbers.
   */
  layerChoices?: LayerChoiceRequest[];
  /** Sections to compose in order; otherwise read from the wording when it names a sequence. */
  sections?: SectionRequest[];
  /** Foundation roles the producer releases from protection through a control. */
  releaseRoles?: Role[];
  /** Roles the producer keeps unchanged through a control. */
  keepRoles?: Role[];
  genre: ProducerIntent['genre'];
}
export interface InterpreterOutcome {
  interpretation: Interpretation;
  /** Usage of a real provider call, when one was made. */
  usage?: { requests: number; costReservedUsd: number };
}
export type Interpreter = (
  text: string,
  context: InterpretationContext,
  /** Set when the producer superseded or cancelled this request; a route may stop early. */
  signal?: AbortSignal,
) => Promise<InterpreterOutcome>;
export interface RequestTrackView {
  trackId: string;
  name: string;
  role: Role;
  confidence: Confidence;
  basis: string[];
  kinds: ('midi' | 'audio')[];
  included: boolean;
  reason?: string;
  dependency: boolean;
}
export interface PlanRequestResult {
  region: Range;
  destination: Range;
  summary: string;
  tracks: RequestTrackView[];
  scope: { trackIds: string[]; excluded: { trackId: string; name: string; reason: string }[] };
  interpretation: {
    mode: Interpretation['mode'] | 'none';
    status: Interpretation['status'] | 'not_needed';
    explanation: string;
  };
  decisions: LayerDecision[];
  /** Present for a composed arrangement: each section with its own decisions. */
  sections?: PlanSection[];
  /** What the region looks like to TRAX (provisional) and the next steps that fit it. */
  context?: StartingContext;
  nextSteps?: NextStep[];
  suggestedRegion: Range | null;
  intent?: ProducerIntent;
  /** One question whose answer changes the proposal. Present means no plan was made. */
  question?: string;
}

export const localInterpreter: Interpreter = async (text, context) => ({
  interpretation: parseLocalIntent(text, context),
});

function firstFreeBar(session: Session, trackIds: string[], notBefore: number): number {
  const ends = session.clips
    .filter((c) => trackIds.includes(c.trackId))
    .map((c) => c.start + c.duration);
  const automationEnds = session.automation
    .filter((a) => trackIds.includes(a.trackId))
    .map((a) => a.range.end);
  const last = Math.max(notBefore, ...ends, ...automationEnds);
  return Math.ceil(last / 4) * 4;
}

/** Where a repetition would go by default: after the existing material on the chosen tracks. */
export function suggestDestination(
  session: Session,
  trackIds: string[],
  source: Range,
  bars: number,
): Range {
  const start = firstFreeBar(session, trackIds, source.end);
  return { start, end: start + bars * 4, unit: 'beats' };
}

export function resolveScope(
  session: Session,
  material: RegionMaterial,
  request: Pick<PlanRequest, 'trackIds' | 'excludeTrackIds'>,
): PlanRequestResult['scope'] {
  const known = new Set(session.tracks.map((t) => t.id));
  const excludedByRequest = new Set((request.excludeTrackIds ?? []).filter((id) => known.has(id)));
  const automatic = defaultScope(material);
  const requested = request.trackIds?.filter((id) => known.has(id));
  const included = new Set(
    (requested ?? automatic.trackIds).filter((id) => !excludedByRequest.has(id)),
  );
  const excluded = new Map<string, { trackId: string; name: string; reason: string }>();
  const name = (id: string) => session.tracks.find((t) => t.id === id)?.name ?? id;
  for (const id of excludedByRequest)
    excluded.set(id, { trackId: id, name: name(id), reason: 'Left out at your request' });
  if (!requested)
    for (const item of automatic.excluded)
      if (!excluded.has(item.trackId)) excluded.set(item.trackId, item);
  // Dependencies: a track that drives an included track comes along when it can be copied;
  // otherwise the dependent track is left out with the reason, never silently.
  let changed = true;
  while (changed) {
    changed = false;
    for (const track of material.tracks) {
      if (!included.has(track.trackId)) continue;
      for (const dependency of track.dependsOn) {
        const target = material.tracks.find((t) => t.trackId === dependency);
        if (!target || target.container || included.has(dependency)) continue;
        if (excludedByRequest.has(dependency) || target.copyable !== 'complete') {
          included.delete(track.trackId);
          excluded.set(track.trackId, {
            trackId: track.trackId,
            name: track.name,
            reason: `Depends on ${target.name}, which ${excludedByRequest.has(dependency) ? 'you left out' : 'cannot be copied yet'}`,
          });
          changed = true;
          break;
        }
        included.add(dependency);
        excluded.delete(dependency);
        changed = true;
      }
    }
  }
  return {
    trackIds: session.tracks.map((t) => t.id).filter((id) => included.has(id)),
    excluded: [...excluded.values()],
  };
}

export async function prepareRequest(
  session: Session,
  request: PlanRequest,
  interpreter: Interpreter = localInterpreter,
  signal?: AbortSignal,
): Promise<PlanRequestResult> {
  if (request.resolution === 'repeat_unchanged') {
    // Keep only scope and location. Old wording, sections, releases, model decisions and
    // dependency acknowledgements cannot leak into the producer's explicit exact repeat.
    request = {
      resolution: 'repeat_unchanged',
      requestId: request.requestId,
      goal: 'Repeat this region unchanged.',
      workflow: 'develop',
      source: copy(request.source),
      destination: request.destination ? copy(request.destination) : undefined,
      destinationBars: request.destinationBars,
      trackIds: request.trackIds ? [...request.trackIds] : undefined,
      excludeTrackIds: request.excludeTrackIds ? [...request.excludeTrackIds] : undefined,
      genre: request.genre,
    };
  }
  const material = discoverMaterial(session, request.source);
  const scope = resolveScope(session, material, request);
  const sourceLength = request.source.end - request.source.start;
  const destination: Range = request.destination ?? {
    start: firstFreeBar(session, scope.trackIds, request.source.end),
    end: 0,
    unit: 'beats',
  };
  if (!request.destination)
    destination.end = destination.start + (request.destinationBars ?? sourceLength / 4) * 4;
  // Protection comes from the region and the producer's own words, never from a model: the
  // foundation (kick, bass) is protected unless the producer explicitly releases it, and any
  // layer the producer says to keep is protected as well.
  // When the wording names a sequence of sections, a release or keep inside one section's words
  // belongs to that section; only wording outside the sections (or marked "throughout") is global.
  const scoped = request.sections?.length ? undefined : parseScopedSections(request.goal);
  const cues = readWordingCues(scoped ? scoped.globalText : request.goal);
  const sectionRequests = request.sections?.length ? request.sections : scoped?.sections;
  const locallyReleased = new Set<Role>(
    (sectionRequests ?? []).flatMap((section) => section.releaseRoles ?? []),
  );
  const released = new Set<Role>([...(request.releaseRoles ?? []), ...cues.releaseRoles]);
  const kept = new Set<Role>([...(request.keepRoles ?? []), ...cues.keepRoles]);
  const foundation = new Set<Role>(['kick', 'bass']);
  const inScope = material.tracks.filter((t) => scope.trackIds.includes(t.trackId));
  const baseIntent: ProducerIntent = {
    workflow: request.workflow ?? 'develop',
    source: copy(request.source),
    destination,
    trackIds: scope.trackIds,
    // A part released inside one section is not protected as a whole (the section's omission
    // must pass preflight); it is omitted only in that section's passes, below.
    protectedTrackIds: inScope
      .filter(
        (t) =>
          (foundation.has(t.role.role) &&
            !released.has(t.role.role) &&
            !locallyReleased.has(t.role.role)) ||
          kept.has(t.role.role),
      )
      .map((t) => t.trackId),
    protections: ['source', 'notes', 'timing', 'expression', 'sound', 'routing'],
    variations: [],
    genre: request.genre,
    instruction: request.goal.trim() || 'Repeat this region unchanged.',
    acceptedCore: true,
    ...(request.acknowledgeUnknownDependencies ? { acknowledgedUnknownDependencies: true } : {}),
  };
  const tracks: RequestTrackView[] = material.tracks
    .filter((t) => !t.container)
    .map((t) => ({
      trackId: t.trackId,
      name: t.name,
      role: t.role.role,
      confidence: t.role.confidence,
      basis: t.role.basis,
      kinds: [...new Set(t.clips.map((c) => c.kind))],
      included: scope.trackIds.includes(t.trackId),
      reason: scope.excluded.find((e) => e.trackId === t.trackId)?.reason,
      dependency: t.requiredBy.length > 0,
    }));
  const result: PlanRequestResult = {
    region: copy(request.source),
    destination: copy(destination),
    summary: material.summary,
    tracks,
    scope,
    interpretation: { mode: 'none', status: 'not_needed', explanation: '' },
    decisions: [],
    suggestedRegion: material.suggestedRegion,
  };
  const context = describeStartingContext(material, session);
  result.context = context;
  result.nextSteps = proposeNextSteps(context, material);
  if (material.empty) {
    result.question = undefined;
    result.interpretation.explanation =
      'There are no clips in this range, so there is nothing to copy yet.';
    return result;
  }
  // An open-ended or a creation request is answered with fitting next steps, not a guessed plan.
  const kind = readRequestKind(request.goal);
  if (kind.kind === 'open-ended') {
    result.interpretation = {
      mode: 'none',
      status: 'needs_clarification',
      explanation: `${describeContextLine(context)}.`,
    };
    result.question = `From here TRAX can do the steps below with what is in the region. Which one?`;
    return result;
  }
  if (kind.kind === 'creation') {
    result.interpretation = {
      mode: 'none',
      status: 'unsupported',
      explanation: `TRAX does not write a ${kind.wanted} or choose sounds for you: it copies and arranges what already exists. ${describeContextLine(context)}. The steps below are what it can do from here; Sounds can help you audition a ${kind.wanted} from your own library.`,
    };
    return result;
  }
  let intent = baseIntent;
  if (request.goal.trim() && request.resolution !== 'repeat_unchanged') {
    const outcome = await interpreter(baseIntent.instruction, { baseIntent, session }, signal);
    const interpretation = outcome.interpretation;
    result.interpretation = {
      mode: interpretation.mode,
      status: interpretation.status,
      explanation: interpretation.explanation,
    };
    if (interpretation.status === 'needs_clarification') {
      result.question = interpretation.question ?? interpretation.explanation;
      return result;
    }
    // A rejected final interpretation ends the request: the producer gets the reason and the
    // next steps that fit the material, never a substitute plan built from the base intent.
    if (interpretation.status !== 'ready' || !interpretation.intent) return result;
    {
      intent = interpretation.intent;
      // The wording never widens scope or removes protection; those come from the region.
      intent.trackIds = baseIntent.trackIds;
      intent.protectedTrackIds = baseIntent.protectedTrackIds;
      intent.protections = baseIntent.protections;
      intent.acceptedCore = true;
      if (baseIntent.acknowledgedUnknownDependencies) intent.acknowledgedUnknownDependencies = true;
      if (request.workflow && request.workflow !== 'develop' && intent.workflow === 'develop')
        intent.workflow = request.workflow;
    }
  }
  if (request.workflow === 'automation' || intent.workflow === 'automation') {
    result.question = 'Parameter curves use the separate automation controls.';
    return result;
  }
  // A released layer leaves the whole new section (the breakdown the lesson builds by taking the
  // kick and then the bass out). It is an explicit producer choice and is merged with any other
  // explicit layer choice; the dependency exception is decided below, not silently.
  const sourceBeats = intent.source.end - intent.source.start;
  const passCount =
    sourceBeats > 0
      ? Math.round((intent.destination.end - intent.destination.start) / sourceBeats)
      : 0;
  const releasedTrackIds = inScope
    .filter((t) => released.has(t.role.role) && t.contributes)
    .map((t) => t.trackId);
  const releasedVariations: LayerVariation[] = releasedTrackIds.map((trackId) => ({
    trackId,
    omitPasses: Array.from({ length: Math.max(1, passCount) }, (_, i) => i),
  }));
  // Control choices: resolved by code against the real destination, and checked against the
  // wording. A conflict on the same track is a question, never a silent preference.
  const trackName = (id: string) => session.tracks.find((t) => t.id === id)?.name ?? id;
  // A control on a foundation track is ignored unless the producer released that part for the
  // whole arrangement (the control is disabled in the app); a control that contradicts a part
  // the wording keeps is a question, never a silent preference.
  const foundationProtected = (id: string) => {
    const role = inScope.find((t) => t.trackId === id)?.role.role;
    return !!role && foundation.has(role) && !released.has(role);
  };
  const keptByWording = (id: string) => {
    const role = inScope.find((t) => t.trackId === id)?.role.role;
    return !!role && kept.has(role);
  };
  // A control sends one choice per track; if two arrive, the later one is the producer's last word.
  const latestChoices = [
    ...new Map((request.layerChoices ?? []).map((c) => [c.trackId, c])).values(),
  ];
  for (const c of latestChoices)
    if (
      intent.trackIds.includes(c.trackId) &&
      keptByWording(c.trackId) &&
      c.choice !== 'keep' &&
      !foundationProtected(c.trackId)
    )
      return {
        ...result,
        question: `Your wording keeps ${trackName(c.trackId)}, but the control says it ${c.choice === 'enter_later' ? 'enters after the first pass' : c.choice === 'exit_final' ? 'leaves before the final pass' : 'is left out entirely'}. Which one?`,
      };
  const choices = latestChoices.filter(
    (c) =>
      intent.trackIds.includes(c.trackId) &&
      !foundationProtected(c.trackId) &&
      !(keptByWording(c.trackId) && c.choice !== 'keep'),
  );
  const choiceOf = new Map(choices.map((c) => [c.trackId, c.choice]));
  // Raw omissions from a control (drum control) that contradict a part the wording keeps.
  for (const v of request.variations ?? [])
    if (
      intent.trackIds.includes(v.trackId) &&
      v.omitPasses.length &&
      keptByWording(v.trackId) &&
      !foundationProtected(v.trackId)
    )
      return {
        ...result,
        question: `Your wording keeps ${trackName(v.trackId)}, but the control changes it. Which one?`,
      };
  const choiceWords: Record<LayerChoice, string> = {
    keep: 'plays every pass',
    enter_later: 'enters after the first pass',
    exit_final: 'leaves before the final pass',
    withhold_all: 'is left out entirely',
  };
  const conflict = (trackId: string, wording: string): string =>
    `Your wording says ${trackName(trackId)} ${wording}, but the control says it ${choiceWords[choiceOf.get(trackId)!]}. Which one?`;
  const conflictWord = (trackId: string, wording: string, control: string): string =>
    `Your wording says ${trackName(trackId)} ${wording}, but the control says it ${control}. Which one?`;
  const passesOf = (choice: LayerChoice, total: number): number[] =>
    choice === 'keep'
      ? []
      : choice === 'enter_later'
        ? [0]
        : choice === 'exit_final'
          ? [Math.max(0, total - 1)]
          : Array.from({ length: total }, (_, i) => i);
  const sections = sectionRequests;
  if (sections?.length) {
    // Wording that releases or keeps a part inside a section must not be contradicted by a
    // whole-arrangement control on the same track.
    for (const section of sections) {
      for (const role of section.releaseRoles ?? [])
        for (const t of inScope.filter((x) => x.role.role === role))
          if (choiceOf.has(t.trackId) && choiceOf.get(t.trackId) !== 'withhold_all')
            return {
              ...result,
              question: conflict(
                t.trackId,
                `is left out of the ${sectionLabels[section.kind].toLowerCase()}`,
              ),
            };
      for (const role of section.keepRoles ?? [])
        for (const t of inScope.filter((x) => x.role.role === role))
          if (choiceOf.has(t.trackId) && choiceOf.get(t.trackId) !== 'keep')
            return {
              ...result,
              question: conflict(
                t.trackId,
                `stays in the ${sectionLabels[section.kind].toLowerCase()}`,
              ),
            };
    }
    const composition = composeSections({
      session,
      intent,
      material,
      sections,
      cues: { variation: cues.variation, breakdown: cues.breakdown, releasedTrackIds },
      releasedTrackIds,
      // An explicit "every pass" from a choice or from a raw empty pass list constrains every section.
      keepTrackIds: [
        ...choices.filter((c) => c.choice === 'keep').map((c) => c.trackId),
        ...(request.variations ?? [])
          .filter(
            (v) =>
              !v.omitPasses.length &&
              !choiceOf.has(v.trackId) &&
              intent.trackIds.includes(v.trackId) &&
              !intent.protectedTrackIds.includes(v.trackId),
          )
          .map((v) => v.trackId),
      ],
    });
    result.sections = composition.sections;
    result.decisions = composition.decisions.map((d) => ({ ...d }));
    if (composition.question) {
      result.question = composition.question;
      return result;
    }
    const totalPasses = composition.sections.reduce((sum, s) => sum + s.passes, 0);
    for (const c of choices)
      if ((c.choice === 'enter_later' || c.choice === 'exit_final') && totalPasses < 2)
        return {
          ...result,
          question: `${trackName(c.trackId)} cannot ${c.choice === 'enter_later' ? 'enter after the first pass' : 'leave before the final pass'} in a single repeat. Make the arrangement at least two repeats, or choose “leave out entirely” or “every pass”.`,
        };
    const overrides = new Map<string, number[]>();
    for (const c of choices)
      if (c.choice !== 'keep') overrides.set(c.trackId, passesOf(c.choice, totalPasses));
    // Raw explicit omissions (for example from the drum control) are whole-arrangement passes.
    // One that contradicts a section-local release or keep of the same part is a question.
    for (const v of request.variations ?? []) {
      if (!intent.trackIds.includes(v.trackId) || foundationProtected(v.trackId)) continue;
      if (choiceOf.has(v.trackId)) continue;
      const role = inScope.find((t) => t.trackId === v.trackId)?.role.role;
      const localRelease = sections.find((s) => role && (s.releaseRoles ?? []).includes(role));
      const localKeep = sections.find((s) => role && (s.keepRoles ?? []).includes(role));
      if (localRelease && v.omitPasses.length === 0)
        return {
          ...result,
          question: conflictWord(
            v.trackId,
            `is left out of the ${sectionLabels[localRelease.kind].toLowerCase()}`,
            'plays every pass',
          ),
        };
      if (localKeep && v.omitPasses.length)
        return {
          ...result,
          question: conflictWord(
            v.trackId,
            `stays in the ${sectionLabels[localKeep.kind].toLowerCase()}`,
            'changes',
          ),
        };
      if (v.omitPasses.some((p) => p >= totalPasses))
        return {
          ...result,
          question: `The choice for ${trackName(v.trackId)} names a repeat beyond the ${totalPasses} repeats of these sections. Set it again for this arrangement.`,
        };
      overrides.set(v.trackId, [...v.omitPasses]);
    }
    const variations = composition.variations.filter((v) => !overrides.has(v.trackId));
    // The producer's whole-arrangement choice replaces whatever a section's knowledge decided
    // for that track, in the plan and in the section explanations.
    const overridden = new Set([
      ...overrides.keys(),
      ...choices.filter((c) => c.choice === 'keep').map((c) => c.trackId),
    ]);
    if (overridden.size && result.sections)
      for (const section of result.sections)
        section.decisions = section.decisions.filter((d) => !overridden.has(d.trackId));
    for (const [trackId, omitPasses] of overrides) {
      if (omitPasses.length) variations.push({ trackId, omitPasses });
      const choice = choiceOf.get(trackId) ?? (omitPasses.length ? 'withhold_all' : 'keep');
      result.decisions.push({
        trackId,
        name: trackName(trackId),
        choice,
        patternIds: [],
        reason: `Your choice: ${trackName(trackId)} ${choiceOf.has(trackId) ? choiceWords[choice] : 'changes in the passes you set'} across all sections.`,
      });
    }
    for (const c of choices.filter((x) => x.choice === 'keep'))
      result.decisions.push({
        trackId: c.trackId,
        name: trackName(c.trackId),
        choice: 'keep',
        patternIds: [],
        reason: `Your choice: ${trackName(c.trackId)} plays every pass in every section.`,
      });
    intent.workflow = 'develop';
    intent.destination = composition.destination;
    intent.variations = variations;
    intent.sections = sections.map((s) => ({ ...s }));
    result.intent = intent;
    result.destination = copy(intent.destination);
    return result;
  }
  // Single passage: a control choice on a track the wording also changes is a question.
  const total = Math.max(1, passCount);
  for (const v of intent.variations)
    if (choiceOf.has(v.trackId)) {
      const want = passesOf(choiceOf.get(v.trackId)!, total);
      if (JSON.stringify([...v.omitPasses].sort()) !== JSON.stringify([...want].sort()))
        return {
          ...result,
          question: conflict(
            v.trackId,
            v.omitPasses.length === 0
              ? 'plays every pass'
              : v.omitPasses.length >= total
                ? 'is left out entirely'
                : v.omitPasses.every((p, i) => p === i)
                  ? `enters after ${v.omitPasses.length} ${v.omitPasses.length === 1 ? 'pass' : 'passes'}`
                  : 'changes in the passes you named',
          ),
        };
    }
  for (const role of cues.releaseRoles)
    for (const t of inScope.filter((x) => x.role.role === role))
      if (choiceOf.has(t.trackId) && choiceOf.get(t.trackId) !== 'withhold_all')
        return { ...result, question: conflict(t.trackId, 'is left out') };
  for (const c of choices)
    if ((c.choice === 'enter_later' || c.choice === 'exit_final') && total < 2)
      return {
        ...result,
        question: `${trackName(c.trackId)} cannot ${c.choice === 'enter_later' ? 'enter after the first pass' : 'leave before the final pass'} in a single repeat. Make the destination at least two repeats, or choose “leave out entirely” or “every pass”.`,
      };
  for (const v of request.variations ?? [])
    if (intent.trackIds.includes(v.trackId) && v.omitPasses.some((p) => p >= total))
      return {
        ...result,
        question: `The choice for ${trackName(v.trackId)} names a repeat beyond the ${total} ${total === 1 ? 'repeat' : 'repeats'} of this destination. Set it again for this length.`,
      };
  const fromChoices: LayerVariation[] = choices.map((c) => ({
    trackId: c.trackId,
    omitPasses: passesOf(c.choice, total),
  }));
  const rawControls = (request.variations ?? []).filter(
    (v) => intent.trackIds.includes(v.trackId) && !foundationProtected(v.trackId),
  );
  const base = rawControls.length ? rawControls : intent.variations;
  const chosen = [
    ...base.filter((v) => !choiceOf.has(v.trackId) && !releasedTrackIds.includes(v.trackId)),
    ...fromChoices.filter((v) => !releasedTrackIds.includes(v.trackId)),
  ];
  const merged = [...chosen, ...releasedVariations];
  const explicit = merged.length ? merged : undefined;
  const decided = decideLayers({
    session,
    intent,
    goal: intent.workflow,
    explicit,
    material,
    cues: { variation: cues.variation, breakdown: cues.breakdown, releasedTrackIds },
  });
  result.decisions = decided.decisions;
  if (decided.question) {
    result.question = decided.question;
    return result;
  }
  intent.variations = decided.variations;
  result.intent = intent;
  result.destination = copy(intent.destination);
  return result;
}

/** Attach the interpretation record to a plan so history shows why each layer decision was made. */
export function annotatePlan(plan: Plan, result: PlanRequestResult): Plan {
  plan.decisions = result.decisions.map((d) => ({
    trackId: d.trackId,
    name: d.name,
    choice: d.choice,
    afterBars: d.afterBars,
    patternIds: d.patternIds,
    reason: d.reason,
    overriddenBy: d.overriddenBy,
  }));
  if (result.sections?.length) {
    plan.sections = result.sections.map((s) => ({
      ...s,
      decisions: s.decisions.map((d) => ({ ...d })),
    }));
    plan.title = 'Sections from this loop';
  }
  return plan;
}

/** Convenience for tests and headless checks: request in, plan or question out. */
export async function planRequest(
  session: Session,
  request: PlanRequest,
  interpreter?: Interpreter,
): Promise<{ result: PlanRequestResult; plan?: Plan }> {
  const result = await prepareRequest(session, request, interpreter);
  if (!result.intent) return { result };
  return { result, plan: annotatePlan(makePlan(session, result.intent), result) };
}

/** Occupied ranges on the chosen tracks, for a destination picker that avoids existing material. */
export function occupiedRanges(session: Session, trackIds: string[]): Range[] {
  return session.clips
    .filter((c) => trackIds.includes(c.trackId))
    .map(clipRange)
    .filter((r, i, all) => all.findIndex((o) => overlaps(o, r) && o.start === r.start) === i);
}
