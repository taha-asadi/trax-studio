import type { Clip } from '../contracts';

/** Absolute note onsets, honoring an initial pre-loop segment before wrapping. */
export function* clipNoteOnsets(clip: Clip, noteStart: number): Generator<number> {
  if (!clip.loop.enabled) {
    const onset = clip.start + noteStart - clip.startOffset;
    if (onset >= clip.start && onset < clip.start + clip.duration) yield onset;
    return;
  }
  const loopLength = clip.loop.end - clip.loop.start;
  if (!Number.isFinite(loopLength) || loopLength <= 0) throw new Error('Invalid MIDI loop range.');
  const offset =
    clip.startOffset < clip.loop.end
      ? clip.startOffset
      : clip.loop.start +
        ((((clip.startOffset - clip.loop.start) % loopLength) + loopLength) % loopLength);
  if (noteStart >= offset && noteStart < clip.loop.end) {
    const first = clip.start + noteStart - offset;
    if (first < clip.start + clip.duration) yield first;
  }
  if (noteStart < clip.loop.start || noteStart >= clip.loop.end) return;
  const initial = clip.start + (clip.loop.end - offset) + (noteStart - clip.loop.start);
  const count = Math.ceil(clip.duration / loopLength) + 1;
  if (count > 16384) throw new Error('MIDI loop repetition exceeds supported limits.');
  for (let repeat = 0; repeat < count; repeat++) {
    const onset = initial + repeat * loopLength;
    if (onset >= clip.start + clip.duration) break;
    if (onset >= clip.start) yield onset;
  }
}
