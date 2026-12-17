import type { ProducerIntent, Role, Session, Track } from '../contracts';
import { clipRange, contains, copy, EngineError, hasActiveMaterial, overlaps } from './utils';
import { validateIntent, validateSession } from './validation';

/**
 * Producer-facing "Drums (kick excluded)" control.
 *
 * This is a pure, shell-neutral helper. It creates no musical content: it only decides which
 * selected tracks receive an existing per-track layer entry (ProducerIntent.variations[].omitPasses)
 * that the planner already supports. Membership is derived from observed session data and names;
 * a name or device hint is never a semantic proof, which is why some exclusions are confirmable.
 */
export type DrumExclusionKind =
  | 'kick'
  | 'trigger'
  | 'mixed'
  | 'other-role'
  | 'unresolved'
  | 'no-source'
  | 'partial'
  | 'protected';
export interface DrumGroupMember {
  trackId: string;
  name: string;
  role: Role;
}
export interface DrumGroupExclusion {
  trackId: string;
  name: string;
  role: Role;
  kind: DrumExclusionKind;
  reason: string;
  /** True when the producer may include the track anyway; the exclusion is a hint, not evidence. */
  confirmable: boolean;
}
export interface DrumGroup {
  members: DrumGroupMember[];
  excluded: DrumGroupExclusion[];
}
export type DrumEntry = { mode: 'keep' } | { mode: 'later'; afterBars: number };
export interface DrumEntryDescription {
  mode: 'keep' | 'later' | 'custom';
  afterBars?: number;
  entryBar?: number;
  /** Selected drum-role tracks that carry an omitPasses entry, members first, then excluded tracks. */
  affectedTrackIds: string[];
  affectedNames: string[];
  /** The subset of affectedTrackIds the group currently excludes; any such entry forces mode 'custom'. */
  excludedAffectedTrackIds: string[];
  memberNames: string[];
}

const drumRoles: Role[] = ['hats', 'percussion'];
const triggerName = /\b(trigger|ghost|side ?chain|sc)\b/i;
const drumRackDevice = /drum ?rack/i;
const drumRackClass = /DrumGroupDevice/i;
const fullDrumsName = /\b(drum ?loop|drum ?break|full drums|drum kit|kit|drum ?bus|drum ?group)\b/i;
/** A bare "Drums" / "Beat" name (optionally numbered or prefixed) usually names the whole drum mix. */
const bareDrumsName = /^\s*(\d+\s*[-.\u00b7:]?\s*)?(the\s+)?(drums?|beats?)\s*\d*\s*$/i;
/** A non-kick track whose name mentions the kick may carry it (for example "Perc + Kick"). */
const kickName = /\bkicks?\b/i;
/** Planner bound: more repeats than this are never planned, so no entry option is offered. */
const maxPasses = 16;

/** deviceClasses is an unvalidated native hint; only a well-formed string list counts. */
function hasDrumRackClass(classes: unknown): boolean {
  return (
    Array.isArray(classes) &&
    classes.some((cls) => typeof cls === 'string' && drumRackClass.test(cls))
  );
}
function dependencies(track: Track): string[] {
  return [
    ...track.linkedTrackIds,
    ...(track.routing.midiInputTrackId ? [track.routing.midiInputTrackId] : []),
    ...(track.routing.sidechainSourceId ? [track.routing.sidechainSourceId] : []),
  ];
}
function capitalise(role: Role): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}
function passesOf(intent: ProducerIntent): { sourceBars: number; passes: number } {
  const sourceLength = intent.source.end - intent.source.start;
  if (!(sourceLength > 0)) return { sourceBars: 0, passes: 0 };
  return {
    sourceBars: sourceLength / 4,
    passes: (intent.destination.end - intent.destination.start) / sourceLength,
  };
}
function entryOptionsAvailable(passes: number): boolean {
  return Number.isInteger(passes) && passes >= 2 && passes <= maxPasses;
}
/** Selected hat/percussion tracks the group examined but currently excludes, in session order. */
function excludedDrumTrackIds(group: DrumGroup): string[] {
  return group.excluded
    .filter((exclusion) => drumRoles.includes(exclusion.role))
    .map((exclusion) => exclusion.trackId);
}

/**
 * Decide which selected tracks form the drum group. Tracks outside intent.trackIds are not listed.
 * Session track order is kept. Rules are evaluated in order; the first match decides.
 */
export function drumGroup(
  session: Session,
  intent: ProducerIntent,
  confirmedTrackIds: string[] = [],
): DrumGroup {
  validateIntent(intent);
  validateSession(session);
  const selected = new Set(intent.trackIds);
  const confirmed = new Set(confirmedTrackIds);
  const group: DrumGroup = { members: [], excluded: [] };
  for (const track of session.tracks) {
    if (!selected.has(track.id)) continue;
    const exclude = (kind: DrumExclusionKind, reason: string, confirmable: boolean): void => {
      group.excluded.push({
        trackId: track.id,
        name: track.name,
        role: track.role,
        kind,
        reason,
        confirmable,
      });
    };
    // 1. The kick is what this control keeps in place.
    if (track.role === 'kick') {
      exclude('kick', 'Kick stays as it is.', false);
      continue;
    }
    // 2. Unknown provenance is never assumed to be a drum part.
    if (track.roleSource === 'unresolved' || track.role === 'unknown') {
      exclude('unresolved', "Confirm this track's role first.", false);
      continue;
    }
    // 3. Only hats and percussion belong to the group.
    if (!drumRoles.includes(track.role)) {
      exclude('other-role', `${capitalise(track.role)} is not part of the drum group.`, false);
      continue;
    }
    // 4. A track another track depends on is a trigger or input, not an audible layer to delay.
    const dependents = session.tracks.filter(
      (other) => other.id !== track.id && dependencies(other).includes(track.id),
    );
    if (dependents.length) {
      exclude(
        'trigger',
        `Used as a trigger or input for ${dependents.map((t) => t.name).join(', ')}.`,
        false,
      );
      continue;
    }
    // 5. A protected track cannot receive an entry variation.
    if (intent.protectedTrackIds.includes(track.id)) {
      exclude('protected', 'Protected in this task.', false);
      continue;
    }
    // 6. Without audible source material in the passage there is nothing to delay.
    if (track.muted) {
      exclude('no-source', 'Muted, so it makes no audible change.', false);
      continue;
    }
    const inSource = session.clips.filter(
      (clip) => clip.trackId === track.id && overlaps(clipRange(clip), intent.source),
    );
    if (!inSource.some(hasActiveMaterial)) {
      exclude('no-source', 'No clip in the source range.', false);
      continue;
    }
    if (inSource.some((clip) => !contains(intent.source, clipRange(clip)))) {
      exclude(
        'partial',
        'Its clip crosses the source boundary. Adjust the source to the complete clip.',
        false,
      );
      continue;
    }
    // 7. and 8. Name and device hints, evaluated after the hard exclusions so that a confirmable
    // exclusion is only ever offered when confirming it would actually admit the track.
    let hint: { kind: DrumExclusionKind; reason: string } | undefined;
    if (triggerName.test(track.name))
      hint = {
        kind: 'trigger',
        reason: 'Its name suggests a trigger track. Include it only if it is a real drum part.',
      };
    else if (
      track.devices.some((device) => drumRackDevice.test(device.name)) ||
      hasDrumRackClass(session.native?.deviceClasses?.[track.id])
    )
      hint = {
        kind: 'mixed',
        reason:
          'Uses a Drum Rack, which may include the kick. Include it only if it plays no kick.',
      };
    else if (kickName.test(track.name))
      hint = {
        kind: 'mixed',
        reason:
          'Its name mentions the kick, so it may include the kick. Include it only if it plays no kick.',
      };
    else if (fullDrumsName.test(track.name) || bareDrumsName.test(track.name))
      hint = {
        kind: 'mixed',
        reason:
          'Its name suggests a full drum loop or bus, which may include the kick. Include it only if it plays no kick.',
      };
    if (hint && !confirmed.has(track.id)) {
      exclude(hint.kind, hint.reason, true);
      continue;
    }
    // 9. Member.
    group.members.push({ trackId: track.id, name: track.name, role: track.role });
  }
  return group;
}

/** afterBars values k * sourceBars for k = 1..passes-1; [] when no complete repeat structure exists. */
export function drumEntryOptions(intent: ProducerIntent): number[] {
  const { sourceBars, passes } = passesOf(intent);
  if (!entryOptionsAvailable(passes)) return [];
  return Array.from({ length: passes - 1 }, (_, i) => (i + 1) * sourceBars);
}

/**
 * Apply a drum entry to a copy of the intent. Only member tracks receive an entry. Variations on
 * every selected drum-role track are replaced, including tracks the group currently excludes
 * (muted, protected, partial, trigger or an unconfirmed hint), so that 'keep' truly keeps the drums
 * as they are. Variations of other tracks are preserved exactly. The result is validated before it
 * is returned.
 */
export function applyDrumEntry(
  intent: ProducerIntent,
  group: DrumGroup,
  entry: DrumEntry,
  affectedTrackIds?: string[],
): ProducerIntent {
  validateIntent(intent);
  if (!entry || typeof entry !== 'object' || !['keep', 'later'].includes(entry.mode))
    throw new EngineError('invalid_input', 'Unknown drum entry mode.');
  const memberIds = group.members.map((member) => member.trackId);
  const drumIds = [...memberIds, ...excludedDrumTrackIds(group)];
  // Without an explicit set, keep the producer's saved choice: only members that already carry
  // an entry. A saved hats-only choice is never widened to every member. All members apply only
  // when no member carries an entry yet (a fresh choice).
  const savedChoice = memberIds.filter((id) =>
    intent.variations.some((variation) => variation.trackId === id && variation.omitPasses.length),
  );
  const affected = (affectedTrackIds ?? (savedChoice.length ? savedChoice : memberIds)).filter(
    (id) => memberIds.includes(id),
  );
  const result = copy(intent);
  const others = result.variations.filter((variation) => !drumIds.includes(variation.trackId));
  if (entry.mode === 'keep') {
    result.variations = others;
  } else if (entry.mode === 'later') {
    const { sourceBars, passes } = passesOf(intent);
    if (!entryOptionsAvailable(passes))
      throw new EngineError(
        'invalid_input',
        'A later drum entry needs a destination of two to sixteen complete source repeats.',
      );
    if (typeof entry.afterBars !== 'number' || !Number.isFinite(entry.afterBars))
      throw new EngineError('invalid_input', 'The drum entry delay must be a number of bars.');
    const k = entry.afterBars / sourceBars;
    if (!Number.isInteger(k) || k < 1 || k > passes - 1)
      throw new EngineError(
        'invalid_input',
        `The drum entry delay must be a whole number of source repeats between ${sourceBars} and ${(passes - 1) * sourceBars} bars.`,
      );
    if (!affected.length)
      throw new EngineError(
        'invalid_input',
        'No drum group member is available to receive a later entry.',
      );
    const omitPasses = Array.from({ length: k }, (_, pass) => pass);
    result.variations = [
      ...others,
      ...memberIds
        .filter((id) => affected.includes(id))
        .map((trackId) => ({ trackId, omitPasses: [...omitPasses] })),
    ];
  } else {
    throw new EngineError('invalid_input', 'Unknown drum entry mode.');
  }
  validateIntent(result);
  return result;
}

/**
 * Describe the drum entry already saved in an intent, without widening a partial choice. An entry
 * on a selected drum-role track the group currently excludes is reported as 'custom' and named, so
 * the control never claims the drums are kept while the plan would still withhold that track.
 */
export function describeDrumEntry(
  session: Session,
  intent: ProducerIntent,
  group: DrumGroup,
): DrumEntryDescription {
  const nameOf = (trackId: string, fallback: string): string =>
    session.tracks.find((track) => track.id === trackId)?.name ?? fallback;
  const omitPassesOf = (trackId: string): number[] =>
    [...(intent.variations.find((v) => v.trackId === trackId)?.omitPasses ?? [])].sort(
      (a, b) => a - b,
    );
  const memberNames = group.members.map((member) => nameOf(member.trackId, member.name));
  const varied = group.members
    .map((member) => ({
      trackId: member.trackId,
      name: nameOf(member.trackId, member.name),
      omitPasses: omitPassesOf(member.trackId),
    }))
    .filter((entry) => entry.omitPasses.length > 0);
  const excludedVaried = group.excluded
    .filter((exclusion) => drumRoles.includes(exclusion.role))
    .map((exclusion) => ({
      trackId: exclusion.trackId,
      name: nameOf(exclusion.trackId, exclusion.name),
      omitPasses: omitPassesOf(exclusion.trackId),
    }))
    .filter((entry) => entry.omitPasses.length > 0);
  if (!varied.length && !excludedVaried.length)
    return {
      mode: 'keep',
      affectedTrackIds: [],
      affectedNames: [],
      excludedAffectedTrackIds: [],
      memberNames,
    };
  const affected = [...varied, ...excludedVaried];
  const affectedTrackIds = affected.map((entry) => entry.trackId);
  const affectedNames = affected.map((entry) => entry.name);
  const excludedAffectedTrackIds = excludedVaried.map((entry) => entry.trackId);
  const custom: DrumEntryDescription = {
    mode: 'custom',
    affectedTrackIds,
    affectedNames,
    excludedAffectedTrackIds,
    memberNames,
  };
  if (excludedVaried.length) return custom;
  const { sourceBars, passes } = passesOf(intent);
  const k = varied[0]!.omitPasses.length;
  const isLeadingRun = (omitPasses: number[]): boolean =>
    omitPasses.length === k && omitPasses.every((pass, index) => pass === index);
  if (
    entryOptionsAvailable(passes) &&
    k <= passes - 1 &&
    varied.every((entry) => isLeadingRun(entry.omitPasses))
  ) {
    const afterBars = k * sourceBars;
    return {
      mode: 'later',
      afterBars,
      entryBar: intent.destination.start / 4 + 1 + afterBars,
      affectedTrackIds,
      affectedNames,
      excludedAffectedTrackIds,
      memberNames,
    };
  }
  return custom;
}
