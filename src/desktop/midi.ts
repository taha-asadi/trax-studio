import type { Session } from '../contracts';
import { clipNoteOnsets } from '../audio/midi-events';
import { validateSession } from '../engine/validation';

const PPQ = 480;
const MAX_EVENTS = 100000;
function vlq(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xfffffff)
    throw new Error('MIDI time exceeds supported range.');
  const out = [value & 127];
  while ((value >>>= 7) > 0) out.unshift((value & 127) | 128);
  return out;
}
function chunk(name: string, data: number[]): Uint8Array {
  const result = new Uint8Array(8 + data.length),
    view = new DataView(result.buffer);
  result.set(new TextEncoder().encode(name), 0);
  view.setUint32(4, data.length, false);
  result.set(data, 8);
  return result;
}
/** Standard MIDI contains note timing/velocity, not instrument or audio rendering. */
export function exportSessionMidi(session: Session): Uint8Array {
  validateSession(session);
  if (
    session.mode !== 'fixture' ||
    session.tempoChanges ||
    session.meter.denominator !== 4 ||
    !Number.isInteger(session.meter.numerator)
  )
    throw new Error('MIDI export supports only this fixed-tempo fixture with quarter-note meter.');
  const micros = Math.round(60_000_000 / session.tempo);
  const tempo = [
    0,
    0xff,
    0x51,
    3,
    (micros >> 16) & 255,
    (micros >> 8) & 255,
    micros & 255,
    0,
    0xff,
    0x58,
    4,
    session.meter.numerator,
    2,
    24,
    8,
    0,
    0xff,
    0x2f,
    0,
  ];
  const tracks: number[][] = [tempo];
  let eventCount = 0;
  for (const track of session.tracks) {
    if (track.linkedTrackIds.length || track.routing.midiInputTrackId)
      throw new Error('Linked MIDI routing cannot be represented by this note-only export.');
    const events: { tick: number; bytes: number[]; off: boolean }[] = [];
    for (const clip of session.clips.filter(
      (c) => c.trackId === track.id && !c.muted && !track.muted,
    )) {
      if (clip.kind !== 'midi' || clip.unsupportedSemantics?.length)
        throw new Error('Audio or unsupported clips cannot be exported as MIDI.');
      for (const note of clip.notes) {
        if (note.muted || note.probability === 0 || note.velocity === 0) continue;
        if (note.probability !== 1 || note.velocityDeviation !== 0 || note.expression)
          throw new Error(
            'Expressive or probabilistic playback cannot be flattened into this MIDI export.',
          );
        if (!Number.isInteger(note.velocity) || !Number.isInteger(note.releaseVelocity))
          throw new Error('Fractional note velocity cannot be preserved in standard MIDI.');
        for (const on of clipNoteOnsets(clip, note.start)) {
          if ((eventCount += 2) > MAX_EVENTS)
            throw new Error('MIDI export event count exceeds the supported limit.');
          const end = Math.min(on + note.duration, clip.start + clip.duration);
          const onTick = Math.round(on * PPQ),
            offTick = Math.round(end * PPQ);
          if (offTick <= onTick)
            throw new Error(
              'Note duration is too short for 480 PPQ MIDI without losing its timing.',
            );
          events.push(
            { tick: onTick, bytes: [0x90, note.pitch, note.velocity], off: false },
            { tick: offTick, bytes: [0x80, note.pitch, note.releaseVelocity], off: true },
          );
        }
      }
    }
    events.sort((a, b) => a.tick - b.tick || Number(b.off) - Number(a.off));
    const name = [...new TextEncoder().encode(track.name.slice(0, 80))];
    const data = [0, 0xff, 3, ...vlq(name.length), ...name];
    let previous = 0;
    for (const event of events) {
      data.push(...vlq(event.tick - previous), ...event.bytes);
      previous = event.tick;
    }
    data.push(0, 0xff, 0x2f, 0);
    tracks.push(data);
  }
  const header = [
    0,
    1,
    (tracks.length >> 8) & 255,
    tracks.length & 255,
    (PPQ >> 8) & 255,
    PPQ & 255,
  ];
  const chunks = [chunk('MThd', header), ...tracks.map((track) => chunk('MTrk', track))];
  const result = new Uint8Array(chunks.reduce((size, value) => size + value.length, 0));
  let position = 0;
  for (const value of chunks) {
    result.set(value, position);
    position += value.length;
  }
  return result;
}
