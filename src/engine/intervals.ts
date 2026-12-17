import type { AutomationLane, Clip, Range } from '../contracts';

/**
 * Pure interval semantics for the operations the native driver does not perform yet: copying
 * only the part of a clip that lies inside a region (interval-aware copy), mapping automation
 * points into a destination, and section-boundary handling. Nothing here touches a host. Every
 * range is half-open in beats: [start, end). These transforms feed a future bridge operation
 * (duplicate a whole clip, then trim the duplicate's markers) and its verification; they are
 * tested against the fixture, not against Live.
 */
export const EPSILON = 1e-6;

export function halfOpen(start: number, end: number): Range {
  if (!(end > start)) throw new RangeError(`Empty or inverted range [${start}, ${end}).`);
  return { start, end, unit: 'beats' };
}
export function intersect(a: Range, b: Range): Range | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return end - start > EPSILON ? { start, end, unit: 'beats' } : null;
}
export function within(range: Range, beat: number): boolean {
  return beat >= range.start - EPSILON && beat < range.end - EPSILON;
}

/** How a clip meets a region: entirely inside, crossing one edge, or spanning both. */
export type Relation = 'inside' | 'crosses_start' | 'crosses_end' | 'spans' | 'outside';
export function relation(clip: Pick<Clip, 'start' | 'duration'>, region: Range): Relation {
  const end = clip.start + clip.duration;
  if (end <= region.start + EPSILON || clip.start >= region.end - EPSILON) return 'outside';
  const before = clip.start < region.start - EPSILON;
  const after = end > region.end + EPSILON;
  return before && after ? 'spans' : before ? 'crosses_start' : after ? 'crosses_end' : 'inside';
}

/**
 * The interval-aware copy of one clip: the part of the clip inside `region`, placed at the same
 * relative position inside `destination`. Returned as the duplicate-then-trim recipe Live's
 * Object Model supports: duplicate the whole clip to a pre-offset position, then move the
 * duplicate's start/end markers (or its loop markers when looping) so only the wanted part
 * plays. `sourceOffsetBeats` is the clip-time offset of the wanted part, which is what the
 * markers must be set to; warped audio and MIDI use beat time, unwarped audio uses seconds via
 * the clip's own sample mapping and is reported as unsupported here.
 */
export interface IntervalCopy {
  clipId: string;
  /** Arrangement span the copy occupies inside the destination. */
  span: Range;
  /** Where the whole-clip duplicate must be placed so that the wanted part lands on `span`. */
  duplicateStart: number;
  /** Temporary full-length span the duplicate occupies before trimming; must be free. */
  temporarySpan: Range;
  /** Clip-time offset and length of the wanted part (marker positions after trimming). */
  markers: { start: number; end: number };
  /** Notes (MIDI) that start inside the wanted part, clip-relative; tails past the end are clipped. */
  notesInside?: number;
  /** A note that starts before the wanted part but sounds into it (a pickup or tail) is dropped. */
  droppedPickups?: number;
  unsupported?: string;
}
export function intervalCopy(clip: Clip, region: Range, destination: Range): IntervalCopy | null {
  const clipSpan = halfOpen(clip.start, clip.start + clip.duration);
  const wanted = intersect(clipSpan, region);
  if (!wanted) return null;
  if (destination.end - destination.start + EPSILON < region.end - region.start)
    throw new RangeError('The destination is shorter than the region.');
  const offset = destination.start - region.start;
  const span = halfOpen(wanted.start + offset, wanted.end + offset);
  const duplicateStart = clip.start + offset;
  const temporarySpan = halfOpen(duplicateStart, duplicateStart + clip.duration);
  const localStart = wanted.start - clip.start + clip.startOffset;
  const localEnd = wanted.end - clip.start + clip.startOffset;
  const result: IntervalCopy = {
    clipId: clip.id,
    span,
    duplicateStart,
    temporarySpan,
    markers: { start: localStart, end: localEnd },
  };
  if (clip.kind === 'audio' && clip.audio && !clip.audio.warp)
    result.unsupported =
      'Unwarped audio maps beats to seconds through the clip’s own sample mapping; trimming it by beat is not supported by this transform.';
  if (clip.kind === 'midi') {
    const loopLength = clip.loop.enabled ? clip.loop.end - clip.loop.start : Infinity;
    let inside = 0;
    let dropped = 0;
    for (const note of clip.notes) {
      if (note.muted) continue;
      const startsAt = clip.loop.enabled
        ? ((((note.start - clip.startOffset) % loopLength) + loopLength) % loopLength) +
          clip.startOffset
        : note.start;
      if (startsAt >= localStart - EPSILON && startsAt < localEnd - EPSILON) inside++;
      else if (startsAt < localStart && startsAt + note.duration > localStart + EPSILON) dropped++;
    }
    result.notesInside = inside;
    result.droppedPickups = dropped;
  }
  return result;
}

/**
 * Check that the temporary full-length duplicates of an interval-copy plan do not collide with
 * existing material or with each other on the same track, before any trim happens.
 */
export function temporaryCollisions(
  copies: (IntervalCopy & { trackId: string })[],
  occupied: { trackId: string; range: Range }[],
): { clipId: string; with: string }[] {
  const collisions: { clipId: string; with: string }[] = [];
  for (const copy of copies) {
    for (const item of occupied)
      if (item.trackId === copy.trackId && intersect(item.range, copy.temporarySpan))
        collisions.push({ clipId: copy.clipId, with: `existing material at ${item.range.start}` });
    for (const other of copies)
      if (
        other !== copy &&
        other.trackId === copy.trackId &&
        intersect(other.temporarySpan, copy.temporarySpan)
      )
        collisions.push({ clipId: copy.clipId, with: other.clipId });
  }
  return collisions;
}

/**
 * Automation time mapping: the points of a lane inside `region`, shifted into `destination`,
 * with explicit boundary values (the lane's value at the region edges, interpolated) so a copy
 * neither inherits a ramp from before the region nor leaves a step at its end. Baseline is the
 * value the parameter had before the region; restoration means removing the copied points and
 * the two boundary points. Conflicts: a destination that already holds points for the same
 * parameter. This is a plan, not a write: Live exposes no arrangement-envelope API today.
 */
export interface AutomationMapping {
  parameter: { trackId: string; deviceId: string; parameterId: string };
  points: { beat: number; value: number }[];
  baseline: number;
  boundary: { start: { beat: number; value: number }; end: { beat: number; value: number } };
  conflicts: number[];
  restoreBy: 'remove_points_in_destination';
}
export function valueAt(
  points: { beat: number; value: number }[],
  beat: number,
  baseline: number,
): number {
  const sorted = [...points].sort((a, b) => a.beat - b.beat);
  if (!sorted.length) return baseline;
  if (beat <= sorted[0]!.beat) return sorted[0]!.value;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!,
      b = sorted[i]!;
    if (beat <= b.beat) {
      const t = b.beat === a.beat ? 1 : (beat - a.beat) / (b.beat - a.beat);
      return a.value + (b.value - a.value) * t;
    }
  }
  return sorted.at(-1)!.value;
}
export function mapAutomation(
  lane: AutomationLane,
  region: Range,
  destination: Range,
  existingInDestination: { beat: number }[] = [],
  /** The parameter's value before the region; the lane's first point when not observed. */
  baseline: number = lane.points[0]?.value ?? 0,
): AutomationMapping {
  const offset = destination.start - region.start;
  const points = lane.points
    .filter((p) => within(region, p.beat))
    .map((p) => ({ beat: p.beat + offset, value: p.value }));
  const startValue = valueAt(lane.points, region.start, baseline);
  const endValue = valueAt(lane.points, region.end, baseline);
  const conflicts = existingInDestination
    .map((p) => p.beat)
    .filter((beat) => within(destination, beat));
  return {
    parameter: { trackId: lane.trackId, deviceId: lane.deviceId, parameterId: lane.parameterId },
    points,
    baseline,
    boundary: {
      start: { beat: destination.start, value: startValue },
      end: { beat: destination.end, value: endValue },
    },
    conflicts,
    restoreBy: 'remove_points_in_destination',
  };
}

/**
 * Section boundaries: consecutive half-open ranges from a start and a list of lengths; the end
 * of one is the start of the next, so a clip ending exactly on a boundary belongs to the earlier
 * section and a clip starting there to the later one.
 */
export function sectionBoundaries(start: number, lengths: number[]): Range[] {
  const out: Range[] = [];
  let cursor = start;
  for (const length of lengths) {
    out.push(halfOpen(cursor, cursor + length));
    cursor += length;
  }
  return out;
}
export function sectionOf(sections: Range[], beat: number): number {
  return sections.findIndex((s) => within(s, beat));
}
