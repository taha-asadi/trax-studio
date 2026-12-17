import type { Role } from '../contracts';

/**
 * Deterministic cues read from the producer's own wording. Ordinary code turns them into scope
 * and permission facts (a released foundation layer, a kept layer, a request for the repeat to
 * differ); no model output ever supplies them. They are hints for the bounded planner, never a
 * grant: every resulting intent still passes the same preflight.
 */
export interface WordingCues {
  /** The producer wants the repeat to differ from the source (a held-back layer, not new notes). */
  variation: boolean;
  /** The producer names a breakdown, which the teaching treats as taking the foundation out. */
  breakdown: boolean;
  /** Roles the producer explicitly takes out of the new section ("without the kick"). */
  releaseRoles: Role[];
  /** Roles the producer explicitly keeps unchanged ("keep the lead as it is"). */
  keepRoles: Role[];
}

const roleWords: [Role, string][] = [
  ['kick', 'kicks?(?: drum)?'],
  ['bass', '(?:sub|bass(?:line)?|low end)'],
  ['lead', '(?:leads?|melod(?:y|ies))'],
  ['hats', '(?:hi[- ]?hats?|hats?)'],
  ['percussion', '(?:perc|percussion|shakers?|claps?|tambourines?)'],
  ['pad', '(?:pads?|chords?)'],
  ['fx', '(?:fx|effects?|risers?|sweeps?)'],
  ['vocal', '(?:vocals?|vox)'],
];
const anyRole = roleWords.map(([, word]) => word).join('|');
const article = '(?:the |all |any |my |those |these |both |a |an )?';
/** One or more named layers: "the kick", "the kick and the bass", "kick, bass and pads". */
const list = `${article}(?:${anyRole})(?:\\s*(?:,|and|&|or|plus)\\s*${article}(?:${anyRole}))*`;
const releaseVerbs = '(?:without|drop|remove|take out|cut|mute|kill|lose|leave out|minus|no|strip)';
const releaseRe = new RegExp(`\\b${releaseVerbs}\\s+(${list})\\b`, 'g');
const trailingRe = new RegExp(
  `\\b(?:take|leave)\\s+(${list})\\s+(?:out|off|away)\\b|\\b(${list})\\s+(?:out|off|drops?\\s+out|goes?\\s+out|leaves?|gone|removed|muted)\\b`,
  'g',
);
const keepRe = new RegExp(
  `\\b(?:keep|preserve|retain|leave)\\s+(${list})\\b(?!\\s+(?:out|off|away))|\\b(${list})\\s+(?:stays?|remains?|throughout|as (?:it|they) (?:is|are)|unchanged|untouched|kept|retained|preserved|staying|in place|running|all the way(?: through)?|the whole (?:time|way)|in every section)\\b`,
  'g',
);
/** The words right before a release verb that turn it into its opposite. */
const negated = /\b(?:don'?t|do not|never|not|without|instead of)\s*$/;

function rolesIn(fragment: string): Role[] {
  return roleWords
    .filter(([, word]) => new RegExp(`\\b${word}\\b`).test(fragment))
    .map(([role]) => role);
}
const order = roleWords.map(([role]) => role);
const sorted = (roles: Iterable<Role>): Role[] =>
  [...new Set(roles)].sort((a, b) => order.indexOf(a) - order.indexOf(b));
/**
 * Roles named by the given patterns. A removal verb right after a negation ("don't remove the
 * lead", "not without the kick") is the opposite instruction, so those roles are returned
 * separately as `negated` (a keep), never as a release.
 */
function collect(text: string, patterns: RegExp[]): { found: Role[]; negated: Role[] } {
  const found = new Set<Role>();
  const kept = new Set<Role>();
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const fragment = match.slice(1).find((group) => group !== undefined) ?? '';
      const target = negated.test(text.slice(Math.max(0, match.index - 24), match.index))
        ? kept
        : found;
      for (const role of rolesIn(fragment)) target.add(role);
    }
  }
  return { found: sorted(found), negated: sorted(kept) };
}

/** Parts the wording names at all (kick, hats, lead…), whatever it says about them. */
export function mentionedRoles(text: string): Role[] {
  const input = text.toLowerCase();
  return roleWords
    .filter(([, word]) => new RegExp(`\\b${word}\\b`).test(input))
    .map(([role]) => role);
}
/** Negated removals in other grammatical shapes: "without removing the lead", "no lead removal". */
const negatedGerundRe = new RegExp(
  `\\b(?:without|no|not|never|don't|do not|avoid)\\s+(?:removing|dropping|taking out|muting|losing|cutting|withholding|leaving out|omitting)\\s+(${list})\\b`,
  'g',
);
const negatedNounRe = new RegExp(
  `\\b(?:no|without(?: any)?|not any|zero)\\s+(${list})\\s+(?:removal|removed|dropped|drops?|cut|muted|withheld|omission|omitted|taken out)\\b`,
  'g',
);
export function readWordingCues(text: string): WordingCues {
  const input = text.toLowerCase().replace(/[’]/g, "'");
  const negatedKeeps = collect(input, [negatedGerundRe, negatedNounRe]).found;
  const releases = collect(input, [releaseRe, trailingRe]);
  // "no lead removal" contains "no lead"; the negated form wins over the release reading.
  const releaseRoles = releases.found.filter((role) => !negatedKeeps.includes(role));
  const keepRoles = sorted([
    ...collect(input, [keepRe]).found,
    ...releases.negated,
    ...negatedKeeps,
  ]).filter((role) => !releaseRoles.includes(role));
  const variationWord =
    /\b(?:vary|variation|variations|varied|variant|keep (?:it|things) interesting|something (?:new|different|fresh)|change (?:it|things) up|switch (?:it|things) up|mix (?:it|things) up|not (?:exactly )?(?:the same|identical)|with a twist|evolv\w*|less repetitive|not just repeat)\b/.exec(
      input,
    );
  // "no variation", "without any variation", "not varied" ask for the opposite.
  const variation =
    !!variationWord &&
    !/\b(?:no|without|not|zero|never)(?:\s+\w+){0,2}\s*$/.test(input.slice(0, variationWord.index));
  const breakdown = /\bbreak ?downs?\b/.test(input);
  // "keep them as they are" after naming one part keeps that part.
  const mentioned = mentionedRoles(input).filter((r) => !releaseRoles.includes(r));
  if (
    !keepRoles.length &&
    mentioned.length === 1 &&
    /\b(?:keep|leave)\s+(?:them|it|those|that)\b(?!\s+(?:out|off|away))/.test(input)
  )
    keepRoles.push(mentioned[0]!);
  return { variation, breakdown, releaseRoles, keepRoles };
}
