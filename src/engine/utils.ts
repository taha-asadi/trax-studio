import type { Clip, Range, Session } from '../contracts';

export function copy<T>(value: T): T {
  return structuredClone(value);
}
/** Exact, canonical serialization used for equality. This is not a cryptographic proof. */
export function fingerprint(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(fingerprint).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) => JSON.stringify(key) + ':' + fingerprint((value as Record<string, unknown>)[key]),
      )
      .join(',') +
    '}'
  );
}
export function overlaps(a: Range, b: Range): boolean {
  return a.start < b.end && b.start < a.end;
}
export function clipRange(clip: Clip): Range {
  return { start: clip.start, end: clip.start + clip.duration, unit: 'beats' };
}
export function contains(a: Range, b: Range): boolean {
  return a.start <= b.start && a.end >= b.end;
}
function nativeClipState(
  session: Session,
  include: (clip: Clip) => boolean,
): Record<string, string> | undefined {
  if (!session.native?.clipFingerprints) return undefined;
  const ids = new Set(session.clips.filter(include).map((clip) => clip.id));
  return Object.fromEntries(
    Object.entries(session.native.clipFingerprints).filter(([id]) => ids.has(id)),
  );
}
export function sourceFingerprint(session: Session, source: Range, trackIds: string[]): string {
  return fingerprint({
    nativeProtection: session.native?.protectionFingerprint,
    nativeClipState: nativeClipState(
      session,
      (clip) => trackIds.includes(clip.trackId) && overlaps(clipRange(clip), source),
    ),
    nativeTrackState: session.native?.trackFingerprints
      ? Object.fromEntries(
          Object.entries(session.native.trackFingerprints).filter(([id]) => trackIds.includes(id)),
        )
      : undefined,
    tempo: session.tempo,
    meter: session.meter,
    tempoChanges: session.tempoChanges,
    tracks: session.tracks.filter((t) => trackIds.includes(t.id)),
    clips: session.clips.filter(
      (c) => trackIds.includes(c.trackId) && overlaps(clipRange(c), source),
    ),
    automation: session.automation.filter(
      (a) => trackIds.includes(a.trackId) && overlaps(a.range, source),
    ),
  });
}
/**
 * Everything a task protects: musical content, routing, devices, tempo and meter. Display-only
 * fields (a track colour) are left out so a benign cosmetic change does not invalidate a plan;
 * a name change is kept because names carry role evidence.
 */
export function protectedFingerprint(session: Session, excludeIds: string[] = []): string {
  return fingerprint({
    nativeProtection: session.native?.protectionFingerprint,
    nativeClipState: nativeClipState(session, (clip) => !excludeIds.includes(clip.id)),
    nativeTrackState: session.native?.trackFingerprints,
    tempo: session.tempo,
    meter: session.meter,
    tempoChanges: session.tempoChanges,
    tracks: session.tracks.map(({ color: _color, ...track }) => track),
    clips: session.clips.filter((c) => !excludeIds.includes(c.id)),
    automation: session.automation.filter((a) => !excludeIds.includes(a.id)),
  });
}
export function candidateContextFingerprint(
  session: Session,
  range: Range,
  trackIds: string[],
): string {
  return fingerprint({
    nativeProtection: session.native?.protectionFingerprint,
    nativeClipState: nativeClipState(
      session,
      (clip) => trackIds.includes(clip.trackId) && overlaps(clipRange(clip), range),
    ),
    nativeTrackState: session.native?.trackFingerprints
      ? Object.fromEntries(
          Object.entries(session.native.trackFingerprints).filter(([id]) => trackIds.includes(id)),
        )
      : undefined,
    tempo: session.tempo,
    meter: session.meter,
    tracks: session.tracks.filter((t) => trackIds.includes(t.id)),
    clips: session.clips.filter(
      (c) => trackIds.includes(c.trackId) && overlaps(clipRange(c), range),
    ),
    automation: session.automation.filter(
      (a) =>
        trackIds.includes(a.trackId) && a.range.start <= range.end && a.range.end >= range.start,
    ),
  });
}
/** Potential event presence, not an acoustic audibility claim. Notes crossing a boundary may sustain. */
export function hasActiveMaterial(clip: Clip): boolean {
  if (clip.muted) return false;
  if (clip.kind === 'audio') return true;
  return clip.notes.some((note) => {
    if (note.muted || note.velocity <= 0 || note.probability <= 0) return false;
    const start = clip.startOffset,
      end = start + clip.duration;
    if (!clip.loop.enabled) return note.start < end && note.start + note.duration > start;
    const loopLength = clip.loop.end - clip.loop.start;
    const offset =
      start >= clip.loop.end ? clip.loop.start + ((start - clip.loop.start) % loopLength) : start;
    const firstEnd = Math.min(offset + clip.duration, clip.loop.end);
    if (note.start < firstEnd && note.start + note.duration > offset) return true;
    if (clip.duration > clip.loop.end - offset) {
      const nextEnd = Math.min(
        clip.loop.end,
        clip.loop.start + clip.duration - (clip.loop.end - offset),
      );
      return note.start < nextEnd && note.start + note.duration > clip.loop.start;
    }
    return false;
  });
}
export class EngineError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}
/** rejected means the adapter certifies no mutation. Other exceptions are uncertain. */
export class HostOperationError extends EngineError {
  constructor(code: 'rejected' | 'unknown_completion' | 'recovery_conflict', message: string) {
    super(code, message);
    this.name = 'HostOperationError';
  }
}
export function assert(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new EngineError(code, message);
}
export function now(): string {
  return new Date().toISOString();
}
let sequence = 0;
export function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(++sequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
