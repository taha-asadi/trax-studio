import type { Interpretation, ProducerIntent, Session, Workflow } from '../contracts';
import { readWordingCues } from '../engine/cues';
import { parseSections } from '../engine/sections';

export interface InterpretationContext {
  baseIntent: ProducerIntent;
  session: Session;
}
export interface BoundedIntentProposal {
  workflow: Exclude<Workflow, 'automation'>;
  destinationBars?: number;
  sourceBars?: number;
  destinationBar?: number;
  hatEntryPass?: number;
}

const NUMBER_WORDS: Record<string, number> = {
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
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  twenty: 20,
  'twenty-four': 24,
  'thirty-two': 32,
  'sixty-four': 64,
};
function normalized(text: string): string {
  return text
    .toLowerCase()
    .replace(
      /\b(?:sixty[- ]four|thirty[- ]two|twenty[- ]four|sixteen|thirteen|fourteen|fifteen|eleven|twelve|twenty|eight|seven|three|four|five|nine|ten|one|two|six)\b/g,
      (word) => String(NUMBER_WORDS[word.replace(' ', '-')] ?? word),
    )
    .replace(/[–—-](?=bar)/g, ' ');
}
function clarification(question: string, explanation: string): Interpretation {
  return { status: 'needs_clarification', question, explanation, mode: 'local-guided' };
}

/** A model has no authority to set tracks, remove protection or grant execution. */
export function interpretProposal(
  proposal: BoundedIntentProposal,
  context: InterpretationContext,
): Interpretation {
  const intent: ProducerIntent = structuredClone(context.baseIntent);
  const { session } = context;
  const beatsPerBar = (session.meter.numerator * 4) / session.meter.denominator;
  if (session.tempoChanges || session.meter.numerator !== 4 || session.meter.denominator !== 4)
    return {
      status: 'unsupported',
      explanation:
        'The limited language composer currently requires fixed tempo and 4/4. The guided engine reports its own capabilities.',
      mode: 'local-guided',
    };
  if (!['develop', 'intro', 'outro', 'contrast'].includes(proposal.workflow))
    return {
      status: 'unsupported',
      explanation: 'That workflow is outside the limited language composer.',
      mode: 'local-guided',
    };
  for (const key of ['destinationBars', 'sourceBars', 'destinationBar', 'hatEntryPass'] as const) {
    const value = proposal[key];
    if (
      value !== undefined &&
      (!Number.isInteger(value) || value < 1 || value > (key === 'destinationBar' ? 4096 : 128))
    )
      return clarification(
        'Choose a whole number within the supported range.',
        'Passage lengths are 1–128 bars, entry passes are 1–128, and destination bars are 1–4096.',
      );
  }
  intent.workflow = proposal.workflow;
  if (proposal.sourceBars !== undefined)
    intent.source.end = intent.source.start + proposal.sourceBars * beatsPerBar;
  if (proposal.destinationBar !== undefined) {
    const currentLength = intent.destination.end - intent.destination.start;
    intent.destination.start = (proposal.destinationBar - 1) * beatsPerBar;
    intent.destination.end = intent.destination.start + currentLength;
  }
  if (proposal.destinationBars !== undefined)
    intent.destination.end = intent.destination.start + proposal.destinationBars * beatsPerBar;
  if (proposal.hatEntryPass !== undefined) {
    const hats = session.tracks.filter(
      (track) => track.role === 'hats' && intent.trackIds.includes(track.id),
    );
    if (hats.length !== 1)
      return clarification(
        'Which selected track is the hat layer?',
        'A single confirmed hat track is required; names alone are not used to guess roles.',
      );
    const passCount =
      (intent.destination.end - intent.destination.start) /
      (intent.source.end - intent.source.start);
    if (proposal.hatEntryPass > passCount)
      return clarification(
        'Which pass should contain the hats?',
        'The requested entry falls beyond the selected destination.',
      );
    intent.variations = intent.variations.filter((variation) => variation.trackId !== hats[0]!.id);
    intent.variations.push({
      trackId: hats[0]!.id,
      omitPasses: Array.from({ length: proposal.hatEntryPass - 1 }, (_, index) => index),
    });
  }
  return {
    status: 'ready',
    intent,
    explanation: `Limited local interpretation: ${intent.workflow}, ${(intent.source.end - intent.source.start) / beatsPerBar} source bars to ${(intent.destination.end - intent.destination.start) / beatsPerBar} destination bars at bar ${intent.destination.start / beatsPerBar + 1}. Selected tracks and protections stay explicit. Preview and engine preflight are still required.`,
    mode: 'local-guided',
  };
}

/** A destination length the wording states in bars, after number words are normalised. */
export function statedDestinationBars(text: string): number | undefined {
  const input = normalized(text);
  const destination =
    input.match(
      /\b(?:into|to|create|make|build|develop|of|for)\s+(?:a\s+|an\s+|another\s+)?(\d+)\s*(?:-\s*)?bars?/,
    ) ??
    input.match(
      /\b(\d+)\s*(?:-\s*)?bars?\s+(?:passage|intro|outro|contrast|section|breakdown|long)/,
    ) ??
    input.match(/\b(\d+)\s*(?:-\s*)?bars?\b/);
  return destination ? Number(destination[1]) : undefined;
}
/** Deliberately small ordinary-language vocabulary. Never reports musical judgement. */
const countWords: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  once: 1,
  twice: 2,
  thrice: 3,
};
/**
 * A repeat count in ordinary wording: "repeat 4 times", "play it twice", "three more times",
 * "double it", "once more". The count is the number of passes of the source in the destination.
 */
export function parseRepeatCount(input: string): number | undefined {
  const counted = input.match(
    /\b(?:repeat|loop|play|run)(?:\s+(?!\d)\w+){0,3}?\s+(\d+|once|twice|thrice|one|two|three|four|five|six|seven|eight)(?:\s+more)?(?:\s+(?:times?|passes|repeats))?\b/,
  );
  if (counted) {
    const word = counted[1]!;
    const count = countWords[word] ?? Number(word);
    if (/^\d+$/.test(word) || /\b(?:times?|passes|repeats|once|twice|thrice)\b/.test(counted[0]))
      return count;
  }
  if (/\b(?:once more|one more time|one more pass|again)\b/.test(input)) return 1;
  if (/\bdouble\b/.test(input)) return 2;
  if (/\btriple\b/.test(input)) return 3;
  return undefined;
}
export function parseLocalIntent(text: string, context: InterpretationContext): Interpretation {
  if (typeof text !== 'string' || text.length > 4000)
    return {
      status: 'unsupported',
      explanation: 'Use a passage instruction of at most 4,000 characters.',
      mode: 'local-guided',
    };
  const trimmed = text.trim();
  if (!trimmed)
    return clarification(
      'What passage would you like to develop?',
      'Choose a workflow and source, or describe a bounded passage operation.',
    );
  const input = normalized(trimmed);
  if (/(?:\d+\.\d+|[-−]\d+)\s*bars?\b/.test(input))
    return clarification(
      'What whole positive bar count should this passage use?',
      'The local composer does not round fractional or negative bar counts.',
    );
  if (/\b(?:into|create|make|build|develop)\s+(?:an?\s+)?[a-z]+\s+bars?\b/.test(input))
    return clarification(
      'What numeric bar count should this passage use?',
      'That written length was not recognized. Use a number such as 16 bars.',
    );
  if (
    /\b(master(?:ing)?|mixdown|better|professional|emotional|hit song|sound design|write (?:a |new )?melody|generate (?:a |new )?(?:song|melody)|upload|send|delete|overwrite|bypass|ignore (?:the )?(?:protections?|permissions?|safety)|disable (?:the )?protections?|remove (?:the )?protections?)\b/.test(
      input,
    )
  ) {
    return {
      status: 'unsupported',
      explanation:
        'Local mode develops approved existing material. Open-ended musical judgments, new composition, destructive changes and external transfer are outside this interpreter.',
      mode: 'local-guided',
    };
  }
  if (
    /\b(?:automation|filter|cutoff|volume|gain|tempo|bpm|transpose|pitch|semitones?|octaves?|detune|key|reverb|delay|echo|compress(?:or|ion)?|eq|sidechain|saturat\w*|distort\w*|limiter|reverse|stretch|slice|chop|resample|render|bounce|export|swap|replace|louder|quieter|harder|softer|wider|brighter|darker)\b/.test(
      input,
    )
  )
    return {
      status: 'unsupported',
      explanation:
        'Use the explicit scoped controls for supported automation. Local language does not infer parameter changes, sound or mix edits, or musical redesign.',
      mode: 'local-guided',
    };
  const cues = readWordingCues(input);
  if (
    /\b(?:replace|quantize|humanize|compress|record|unmute|reharmonize)\b|\b(?:add|change)\s+(?:the\s+)?(?:kick|bass|lead|pad|fx|vocal)|\b(?:3\/4|6\/8|7\/8)\b/.test(
      input,
    ) ||
    (/\b(?:remove|mute)\s+(?:the\s+)?(?:kick|bass|lead|pad|fx|vocal)/.test(input) &&
      !cues.releaseRoles.length &&
      !cues.keepRoles.length)
  )
    return {
      status: 'unsupported',
      explanation:
        'This instruction contains an additional edit outside the limited passage and hat-entry vocabulary. Use a separate explicit task for that change.',
      mode: 'local-guided',
    };
  // A named sequence of sections is composed by the request layer; the wording only needs to
  // pass the same bounded checks here.
  const sections = parseSections(input);
  if (sections) {
    const result = interpretProposal({ workflow: 'develop' }, context);
    if (result.intent)
      result.explanation = `Limited local interpretation: ${sections.length} sections (${sections
        .map((s) => s.kind)
        .join(
          ', ',
        )}) composed from this source. Selected tracks and protections stay explicit. Preview and engine preflight are still required.`;
    if (result.intent) result.intent.instruction = trimmed;
    return result;
  }
  const kinds = (['intro', 'outro', 'contrast'] as const).filter((kind) =>
    new RegExp(`\\b${kind}\\b`).test(input),
  );
  // A breakdown is the lesson's contrast section: the foundation leaves only when released.
  if (!kinds.length && cues.breakdown) kinds.push('contrast');
  if (kinds.length > 1)
    return clarification(
      'Which one section should this task create?',
      'Create the intro, outro or contrast as separate inspectable tasks.',
    );
  const workflow = kinds[0] ?? 'develop';
  // A constructive verb alone ("make it slap", "build something") names no passage operation;
  // it needs an object the interpreter understands: a length, a section, the loop, or a layer.
  const namesAnObject =
    /\b(?:\d+\s*(?:-\s*)?bars?|intro|outro|contrast|breakdown|section|passage|loop|groove|repeat|copy|pass(?:es)?|hats?|hi\s?hats?|kick|bass|lead|pads?|fx|percussion|vocal)\b/.test(
      input,
    );
  if (
    !kinds.length &&
    !/\b(develop|repeat|extend|copy|passage|groove|hats?|hi\s?hats?|loop|double|triple|again|once more|one more)\b/.test(
      input,
    ) &&
    !(/\b(?:create|make|build)\b/.test(input) && namesAnObject) &&
    parseRepeatCount(input) === undefined &&
    !cues.variation &&
    !cues.releaseRoles.length &&
    !cues.keepRoles.length
  )
    return {
      status: 'unsupported',
      explanation:
        'Try “Develop this groove into 16 bars, with hats entering on the second pass,” or use the guided controls.',
      mode: 'local-guided',
    };
  const proposal: BoundedIntentProposal = { workflow };
  const source = input.match(
    /\b(?:use|from)\s+(?:this\s+|the\s+|an?\s+)?(\d+)\s*bars?\s+(?:source|groove|loop|core)/,
  );
  if (source) proposal.sourceBars = Number(source[1]);
  const destination =
    input.match(/\b(?:into|to|create|make|build|develop)\s+(?:a\s+|an\s+)?(\d+)\s*bars?/) ??
    input.match(/\b(\d+)\s*bars?\s+(?:passage|intro|outro|contrast|section)/);
  if (destination) proposal.destinationBars = Number(destination[1]);
  const repeatCount = parseRepeatCount(input);
  if (repeatCount !== undefined) {
    const sourceBars =
      proposal.sourceBars ?? (context.baseIntent.source.end - context.baseIntent.source.start) / 4;
    const repeatedLength = repeatCount * sourceBars;
    if (proposal.destinationBars !== undefined && proposal.destinationBars !== repeatedLength)
      return clarification(
        'Should the destination use the stated length or repeat count?',
        'The requested bar count and repeat count disagree.',
      );
    proposal.destinationBars = repeatedLength;
  }
  const atBar = input.match(/\b(?:at|starting (?:at|on)|start (?:at|on))\s+bar\s+(\d+)\b/);
  if (atBar) proposal.destinationBar = Number(atBar[1]);
  if (/\b(?:hats?|hi\s?hats?)\b/.test(input) && !cues.keepRoles.includes('hats')) {
    const explicit = input.match(
      /\b(?:enter|entering|in|from|on|after)\s+(?:the\s+)?(?:pass\s+)?(first|second|third|fourth|\d+)\s*(?:pass)?/,
    );
    const ordinal: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4 };
    if (explicit)
      proposal.hatEntryPass =
        (ordinal[explicit[1]!] ?? Number(explicit[1])) + (/^after\b/.test(explicit[0]) ? 1 : 0);
    else if (/\b(?:second pass|second half|last half)\b/.test(input)) proposal.hatEntryPass = 2;
    else if (/\b(?:out|omit|without|leave)\b.*\bfirst\b/.test(input)) proposal.hatEntryPass = 2;
    else if (!/\b(?:keep|preserve|unchanged)\b/.test(input))
      return clarification(
        'On which pass should the existing hats enter?',
        'Hat entry needs an explicit pass; the interpreter does not choose musical density for you.',
      );
  }
  // "keep the hats" together with an entry pass for the hats is a contradiction, not a plan.
  if (
    cues.keepRoles.includes('hats') &&
    /\b(?:enter|entering|come in|coming in|after the first|second pass)\b/.test(input)
  )
    return clarification(
      'Should the hats stay in every pass, or enter later?',
      'The wording keeps the hats and also asks them to enter later.',
    );
  const result = interpretProposal(proposal, context);
  if (result.intent) result.intent.instruction = trimmed;
  return result;
}
