import type {
  LayerVariation,
  PlanLayerDecision,
  PlanSection,
  ProducerIntent,
  Range,
  SectionKind,
  SectionRequest,
  Session,
  Workflow,
} from '../contracts';
import { mentionedRoles, readWordingCues } from './cues';
import { decideLayers, type DecisionCues } from './decisions';
import type { RegionMaterial } from './material';

/**
 * Multi-section composition over the existing single-block planner. A short sequence of sections
 * (intro, the loop, a variation, an outro) is compiled into one bounded intent: consecutive
 * destination ranges, each section's layer decisions made by the same knowledge-informed rules,
 * and the omitted passes shifted into the whole destination. The planner, receipts, permissions
 * and restoration are unchanged; a section plan is one task with one ownership graph.
 *
 * This is an editable development plan from existing material, not a finished song.
 */
export const sectionLabels: Record<SectionKind, string> = {
  intro: 'Intro',
  core: 'Loop',
  variation: 'Variation',
  outro: 'Outro',
  contrast: 'Breakdown',
};
const sectionGoal: Record<SectionKind, Workflow> = {
  intro: 'intro',
  core: 'develop',
  variation: 'develop',
  outro: 'outro',
  contrast: 'contrast',
};
/** Default length in passes of the source when the producer states none. */
const defaultPasses: Record<SectionKind, number> = {
  intro: 2,
  core: 2,
  variation: 2,
  outro: 2,
  contrast: 2,
};
/** Whole repeats of the source in one task, the existing planner bound. */
const MAX_PASSES = 16;

export interface CompositionInput {
  session: Session;
  /** The base intent: source, destination start, scope and protections already resolved. */
  intent: ProducerIntent;
  material: RegionMaterial;
  sections: SectionRequest[];
  cues?: DecisionCues;
  /** Tracks the producer released for the whole arrangement; they leave every section. */
  releasedTrackIds?: string[];
  /** Tracks the producer's controls keep through the whole arrangement; no section changes them. */
  keepTrackIds?: string[];
}
export interface Composition {
  sections: PlanSection[];
  variations: LayerVariation[];
  destination: Range;
  decisions: PlanLayerDecision[];
  /** One question whose answer changes the composition. Present means no plan. */
  question?: string;
}

export function composeSections(input: CompositionInput): Composition {
  const { session, intent, material, sections } = input;
  const sourceBeats = intent.source.end - intent.source.start;
  const sourceBars = sourceBeats / 4;
  const empty: Composition = {
    sections: [],
    variations: [],
    destination: { ...intent.destination },
    decisions: [],
  };
  if (!sections.length) return empty;
  if (sourceBeats <= 0 || !Number.isInteger(sourceBars))
    return { ...empty, question: 'Choose a whole-bar source before composing sections.' };
  if (sections.length > 8)
    return { ...empty, question: 'Compose at most eight sections in one task.' };
  const planned: PlanSection[] = [];
  const merged = new Map<string, Set<number>>();
  const selectedIds = new Set(intent.trackIds);
  const decisions: PlanLayerDecision[] = [];
  let cursor = intent.destination.start;
  let firstPass = 0;
  for (const section of sections) {
    const label = sectionLabels[section.kind];
    const bars =
      section.bars ??
      (section.repeats !== undefined
        ? section.repeats * sourceBars
        : defaultPasses[section.kind] * sourceBars);
    if (bars <= 0 || bars % sourceBars !== 0) {
      const lower = Math.max(1, Math.floor(bars / sourceBars)) * sourceBars;
      const upper = Math.ceil(bars / sourceBars) * sourceBars;
      return {
        ...empty,
        question: `The ${label.toLowerCase()} is ${bars} bars, which is not a whole number of ${sourceBars}-bar repeats. Use ${[...new Set([lower, upper])].join(' or ')} bars for it?`,
      };
    }
    const passes = bars / sourceBars;
    if (firstPass + passes > MAX_PASSES)
      return {
        ...empty,
        question: `The sections add up to more than ${MAX_PASSES} repeats of the source (${MAX_PASSES * sourceBars} bars). Shorten a section, or split the arrangement into two tasks.`,
      };
    const range: Range = { start: cursor, end: cursor + bars * 4, unit: 'beats' };
    const goal = sectionGoal[section.kind];
    const sectionIntent: ProducerIntent = {
      ...intent,
      workflow: goal,
      destination: range,
      variations: [],
    };
    // Releases and keeps stated for this section stay in this section; a release stated for the
    // whole arrangement (input.releasedTrackIds) reaches every section. Kept parts are protected
    // here only, so the knowledge picks another layer for this section.
    const localReleased = material.tracks
      .filter(
        (t) =>
          selectedIds.has(t.trackId) &&
          t.contributes &&
          (section.releaseRoles ?? []).includes(t.role.role),
      )
      .map((t) => t.trackId);
    const releasedHere = [...new Set([...(input.releasedTrackIds ?? []), ...localReleased])];
    const keptHere = material.tracks
      .filter(
        (t) =>
          selectedIds.has(t.trackId) &&
          (section.keepRoles ?? []).includes(t.role.role) &&
          !releasedHere.includes(t.trackId),
      )
      .map((t) => t.trackId);
    sectionIntent.protectedTrackIds = [
      ...new Set([
        ...intent.protectedTrackIds.filter((id) => !releasedHere.includes(id)),
        ...keptHere,
      ]),
    ];
    const released = releasedHere.map((trackId) => ({
      trackId,
      omitPasses: Array.from({ length: passes }, (_, i) => i),
    }));
    const explicitLocal = [
      ...(section.variations ?? []).filter((v) => !released.some((r) => r.trackId === v.trackId)),
      ...released,
      // Whole-arrangement keeps from the controls constrain every section.
      ...(input.keepTrackIds ?? [])
        .filter(
          (id) =>
            !releasedHere.includes(id) && !(section.variations ?? []).some((v) => v.trackId === id),
        )
        .map((trackId) => ({ trackId, omitPasses: [] as number[] })),
    ];
    const decided = decideLayers({
      session,
      intent: sectionIntent,
      goal,
      explicit: explicitLocal.length ? explicitLocal : undefined,
      material,
      cues: {
        ...input.cues,
        variation: section.kind === 'variation' || section.variation === true,
        breakdown: section.kind === 'contrast' || input.cues?.breakdown,
        releasedTrackIds: releasedHere,
      },
    });
    const sectionDecisions: PlanLayerDecision[] = decided.decisions.map((d) => ({
      trackId: d.trackId,
      name: d.name,
      choice: d.choice,
      afterBars: d.afterBars,
      patternIds: d.patternIds,
      reason: `${label}: ${d.reason}`,
      overriddenBy: d.overriddenBy,
    }));
    if (decided.question)
      return {
        ...empty,
        decisions: [...decisions, ...sectionDecisions],
        question: `${label}: ${decided.question}`,
      };
    for (const variation of decided.variations) {
      const set = merged.get(variation.trackId) ?? new Set<number>();
      for (const pass of variation.omitPasses) set.add(pass + firstPass);
      merged.set(variation.trackId, set);
    }
    planned.push({
      kind: section.kind,
      label,
      range,
      passes,
      firstPass,
      decisions: sectionDecisions,
    });
    decisions.push(...sectionDecisions);
    cursor = range.end;
    firstPass += passes;
  }
  // Native hosts copy at most 256 beats in one task; say so in section terms before preflight.
  const totalBeats = cursor - intent.destination.start;
  if (session.mode === 'native' && totalBeats > 256)
    return {
      ...empty,
      sections: planned,
      decisions,
      question: `The sections add up to ${totalBeats / 4} bars; one Live task copies at most 64 bars. Shorten a section (for example ${planned.map((s) => `${s.label.toLowerCase()} ${Math.max(sourceBars, Math.floor(64 / planned.length / sourceBars) * sourceBars)}`).join(', ')}), or run the arrangement as two tasks.`,
    };
  return {
    sections: planned,
    variations: [...merged.entries()]
      .filter(([, passes]) => passes.size)
      .map(([trackId, passes]) => ({ trackId, omitPasses: [...passes].sort((a, b) => a - b) })),
    destination: { start: intent.destination.start, end: cursor, unit: 'beats' },
    decisions,
  };
}

const numberWords: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
  sixteen: 16,
  twenty: 20,
  'twenty-four': 24,
  'thirty-two': 32,
  'forty-eight': 48,
  'sixty-four': 64,
  once: 1,
  twice: 2,
  thrice: 3,
};
const sectionWords: [SectionKind, RegExp][] = [
  ['intro', /\b(?:intro|opening(?: section)?)\b/g],
  [
    'core',
    /\b(?:the loop|main loop|the groove|the core|core|main section|the drop|the main part|the hook)\b/g,
  ],
  ['variation', /\b(?:a variation|variation|varied repeat|variant|a change)\b/g],
  ['outro', /\b(?:outro|ending|end section|the end)\b/g],
  ['contrast', /\b(?:breakdown|break ?down|a break)\b/g],
];
const sequencing =
  /\b(?:then|followed by|after that|after it|finally|next|before (?:the|an?)|and (?:an?|the) (?:intro|outro|variation|breakdown|loop))\b|→/;

/**
 * Sections named in order in the producer's wording ("a 32 bar intro, then the loop twice, a
 * variation, then a 16 bar outro"). Only an explicit sequence counts: a single section, or an
 * intro "that builds into the loop", is not a composition.
 */
/** Words that make a cue apply to the whole arrangement rather than to one section. */
const globalScope =
  /\b(?:throughout|everywhere|in (?:every|all) sections?|all the way(?: through)?|the whole (?:time|way|arrangement|thing)|for all of it|across (?:all|every)(?: sections?)?|in each section|overall)\b/g;

export interface ParsedSections {
  sections: SectionRequest[];
  /** Wording outside any section, or marked as applying to all sections: read as global cues. */
  globalText: string;
}
/**
 * Sections with the wording that belongs to each: the segment from a section's name up to the
 * next section's name. Releases, keeps and variation words inside a segment apply to that
 * section only; text before the first section, and segments marked "throughout" or the like,
 * apply to the whole arrangement.
 */
export function parseScopedSections(text: string): ParsedSections | undefined {
  const parsed = parseSectionsWithSpans(text);
  if (!parsed) return undefined;
  const { input, spans } = parsed;
  const sections: SectionRequest[] = spans.map((span) => ({ ...span.section }));
  const globalParts: string[] = [];
  // Clauses are the unit of scope: text between separators (commas, "then", "followed by",
  // sentence ends). A clause that names a section carries that section's cues wherever the
  // cue sits in the clause ("then without the kick a 16 bar breakdown"). A clause that only
  // refers to a section ("take the kick out of the breakdown") attaches to the last section
  // of that kind. A clause with no section at all is global. Inside a clause, a "throughout"
  // marker makes only the parts named right before it global.
  const separator =
    /\s*(?:[,;:.!?]|\bthen\b|\bfollowed by\b|\bafter that\b|\bnext\b|\bfinally\b|→)\s*/g;
  const clauses: { text: string; start: number }[] = [];
  let cursor = 0;
  for (let m = separator.exec(input); m; m = separator.exec(input)) {
    if (m.index > cursor) clauses.push({ text: input.slice(cursor, m.index), start: cursor });
    cursor = m.index + m[0].length;
  }
  if (cursor < input.length) clauses.push({ text: input.slice(cursor), start: cursor });
  const owned = new Set<number>();
  for (const clause of clauses) {
    const end = clause.start + clause.text.length;
    // Sections whose name sits inside this clause (created by the span parser).
    const inside = spans
      .map((span, index) => ({ span, index }))
      .filter(
        ({ span }) => span.index >= clause.start && span.index < end && !owned.has(span.index),
      );
    let target: number | undefined;
    if (inside.length) {
      target = inside[0]!.index;
      for (const item of inside) owned.add(item.span.index);
    } else {
      // A reference to an existing section ("of the breakdown", "in the intro").
      const reference =
        /\b(?:of|in|for|during|from|to|within)\s+(?:the|that|this)\s+(intro|opening|breakdown|break|outro|ending|loop|core|variation)\b/.exec(
          clause.text,
        );
      if (reference) {
        const kind = referenceKind[reference[1]!];
        const last = [...sections.entries()].reverse().find(([, s]) => s.kind === kind);
        target = last?.[0];
      }
    }
    // The part named right before a "throughout"-style marker is global whatever the clause;
    // the phrase from its verb ("without the hats", "with the hats") travels with it and the
    // rest of the clause stays local.
    let local = clause.text;
    for (let g = globalScope.exec(local); g; g = globalScope.exec(local)) {
      const before = local.slice(0, g.index);
      const phrase =
        /(?:\b(?:without|with|no|drop|remove|keep|leave|take|minus|and)\s+)?(?:the |a |an |all )?(?:kicks?|sub|bass(?:line)?|leads?|melod(?:y|ies)|hi[- ]?hats?|hats?|perc|percussion|shakers?|claps?|pads?|chords?|fx|effects?|vocals?|vox)\s*$/i.exec(
          before,
        );
      if (phrase && mentionedRoles(phrase[0]).length) {
        globalParts.push(`${phrase[0]} ${g[0]}`);
        local = before.slice(0, phrase.index) + local.slice(g.index + g[0].length);
      } else local = before + local.slice(g.index + g[0].length);
      globalScope.lastIndex = 0;
    }
    if (target === undefined) {
      globalParts.push(local);
      continue;
    }
    const cues = readWordingCues(local);
    const section = sections[target]!;
    if (cues.releaseRoles.length)
      section.releaseRoles = [...new Set([...(section.releaseRoles ?? []), ...cues.releaseRoles])];
    if (cues.keepRoles.length)
      section.keepRoles = [...new Set([...(section.keepRoles ?? []), ...cues.keepRoles])];
    if (cues.variation) section.variation = true;
  }
  return { sections, globalText: globalParts.join(' . ') };
}
const referenceKind: Record<string, SectionKind> = {
  intro: 'intro',
  opening: 'intro',
  breakdown: 'contrast',
  break: 'contrast',
  outro: 'outro',
  ending: 'outro',
  loop: 'core',
  core: 'core',
  variation: 'variation',
};
export function parseSections(text: string): SectionRequest[] | undefined {
  return parseSectionsWithSpans(text)?.spans.map((span) => span.section);
}
function parseSectionsWithSpans(
  text: string,
): { input: string; spans: { index: number; end: number; section: SectionRequest }[] } | undefined {
  const input = text
    .toLowerCase()
    .replace(
      /\b(?:sixty[- ]four|forty[- ]eight|thirty[- ]two|twenty[- ]four|sixteen|twelve|twenty|eight|seven|three|four|five|nine|ten|one|two|six|once|twice|thrice)\b/g,
      (word) =>
        word === 'once' || word === 'twice' || word === 'thrice'
          ? `${numberWords[word]} times`
          : String(numberWords[word.replace(' ', '-')] ?? word),
    );
  const found: { kind: SectionKind; index: number; end: number }[] = [];
  for (const [kind, pattern] of sectionWords) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(input); match; match = pattern.exec(input)) {
      const before = input.slice(0, match.index);
      // "builds into the loop", "out of the breakdown", "in the intro" name a target or an
      // existing section, not a new one.
      if (kind === 'core' && /\b(?:into|to|from|of)\s+$/.test(before)) continue;
      if (/\b(?:of|in|for|during|from|within)\s+(?:the|that|this)\s+$/.test(before)) continue;
      found.push({ kind, index: match.index, end: match.index + match[0].length });
    }
  }
  found.sort((a, b) => a.index - b.index);
  const distinct = new Set(found.map((f) => f.kind));
  if (found.length < 2) return undefined;
  // Two explicitly sequenced core sections carry separate repeat counts. Treating
  // 'the loop twice, then the loop once' as a single instruction loses the last pass.
  if (distinct.size < 2 && found.some((section) => section.kind !== 'core')) return undefined;
  if (distinct.size < 3 && !sequencing.test(input)) return undefined;
  const spans: { index: number; end: number; section: SectionRequest }[] = [];
  const sections: SectionRequest[] = [];
  for (const [i, item] of found.entries()) {
    // The same kind twice in a row is one section unless the wording asks for another one.
    if (
      sections.length &&
      sections.at(-1)!.kind === item.kind &&
      item.kind !== 'core' &&
      !/\b(?:another|a second|one more|second|again|new)\s+(?:\d+\s*(?:-\s*)?bars?\s+)?$/.test(
        input.slice(Math.max(0, item.index - 24), item.index),
      ) &&
      !/[,;.]|\bthen\b/.test(input.slice(found[i - 1]?.end ?? 0, item.index))
    )
      continue;
    const before = input.slice(Math.max(0, item.index - 24), item.index);
    const after = input.slice(item.end, found[i + 1] ? found[i + 1]!.index : input.length);
    const barsBefore = /(\d+)\s*(?:-\s*)?bars?\s+(?:long\s+)?(?:of\s+)?$/.exec(before);
    const barsAfter =
      /^(?:\s*(?:,|of|\(|for|lasting|that is|is|:)?\s*)(\d+)\s*(?:-\s*)?bars?\b/.exec(after);
    const repeats =
      /^\s*(?:,\s*)?(?:(\d+)\s*(?:times?|x|repeats|passes)|(?:played|repeated)\s+(\d+)\s+times?)\b/.exec(
        after,
      );
    const section: SectionRequest = { kind: item.kind };
    const bars = barsBefore?.[1] ?? barsAfter?.[1];
    if (bars) section.bars = Number(bars);
    else if (repeats) section.repeats = Number(repeats[1] ?? repeats[2]);
    sections.push(section);
    spans.push({ index: item.index, end: item.end, section });
  }
  return sections.length >= 2 ? { input, spans } : undefined;
}
