import { describe, expect, it } from 'vitest';
import { exportSessionMidi } from '../src/desktop/midi';
import { createFixtureSession } from '../src/engine/fixture';
import type { Session } from '../src/contracts';

interface ParsedEvent {
  tick: number;
  type: number;
  data: number[];
}
function parseMidi(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, length: number) =>
    new TextDecoder().decode(bytes.subarray(offset, offset + length));
  expect(text(0, 4)).toBe('MThd');
  expect(view.getUint32(4)).toBe(6);
  const format = view.getUint16(8),
    count = view.getUint16(10),
    ppq = view.getUint16(12);
  let offset = 14;
  const tracks: ParsedEvent[][] = [];
  const vlq = () => {
    let result = 0;
    for (let n = 0; n < 4; n++) {
      const value = bytes[offset++]!;
      result = (result << 7) | (value & 127);
      if (!(value & 128)) return result;
    }
    throw new Error('Invalid VLQ');
  };
  for (let track = 0; track < count; track++) {
    expect(text(offset, 4)).toBe('MTrk');
    const end = offset + 8 + view.getUint32(offset + 4);
    offset += 8;
    let tick = 0;
    const events: ParsedEvent[] = [];
    while (offset < end) {
      tick += vlq();
      const type = bytes[offset++]!;
      if (type === 0xff) {
        const meta = bytes[offset++]!,
          length = vlq();
        events.push({
          tick,
          type: 0xff00 + meta,
          data: [...bytes.subarray(offset, offset + length)],
        });
        offset += length;
      } else {
        expect([0x90, 0x80]).toContain(type);
        events.push({ tick, type, data: [bytes[offset++]!, bytes[offset++]!] });
      }
    }
    expect(offset).toBe(end);
    expect(events.at(-1)!.type).toBe(0xff2f);
    tracks.push(events);
  }
  expect(offset).toBe(bytes.length);
  return { format, ppq, tracks };
}
function oneClip(): Session {
  const session = createFixtureSession();
  session.tracks = session.tracks.slice(0, 1);
  session.clips = session.clips.slice(0, 1);
  session.clips[0]!.notes = session.clips[0]!.notes.slice(0, 2);
  return session;
}
const noteOns = (session: Session) =>
  parseMidi(exportSessionMidi(session)).tracks[1]!.filter((event) => event.type === 0x90);
describe('ordinary standard MIDI export', () => {
  it('writes correct big-endian format-one header, tempo, meter and independently delimited tracks', () => {
    const session = createFixtureSession(),
      result = parseMidi(exportSessionMidi(session));
    expect(result.format).toBe(1);
    expect(result.ppq).toBe(480);
    expect(result.tracks).toHaveLength(7);
    const tempo = result.tracks[0]!.find((event) => event.type === 0xff51)!.data;
    expect((tempo[0]! << 16) + (tempo[1]! << 8) + tempo[2]!).toBe(Math.round(60000000 / 126));
    expect(result.tracks[0]!.find((event) => event.type === 0xff58)!.data).toEqual([4, 2, 24, 8]);
    expect(result.tracks[1]!.filter((event) => event.type === 0x90)).toHaveLength(32);
  });
  it('preserves velocity, release velocity, note boundaries and source offset', () => {
    const session = oneClip(),
      clip = session.clips[0]!;
    clip.loop.enabled = false;
    clip.start = 16;
    clip.duration = 4;
    clip.startOffset = 0.5;
    clip.notes[1]!.velocity = 87;
    clip.notes[1]!.releaseVelocity = 45;
    const events = parseMidi(exportSessionMidi(session)).tracks[1]!;
    expect(events.filter((event) => event.type === 0x90)).toEqual([
      { tick: 16.5 * 480, type: 0x90, data: [36, 87] },
    ]);
    expect(events.find((event) => event.type === 0x80)!.data).toEqual([36, 45]);
  });
  it('honors a pre-loop first segment and repeated loop without repeating pre-loop notes', () => {
    const session = oneClip(),
      clip = session.clips[0]!;
    clip.duration = 8;
    clip.loop = { enabled: true, start: 2, end: 4 };
    clip.startOffset = 0;
    clip.notes[0]!.start = 1;
    clip.notes[1]!.start = 3;
    expect(noteOns(session).map((event) => event.tick / 480)).toEqual([1, 3, 5, 7]);
    clip.startOffset = 3;
    expect(noteOns(session).map((event) => event.tick / 480)).toEqual([0, 2, 4, 6]);
    clip.startOffset = 5;
    expect(noteOns(session).map((event) => event.tick / 480)).toEqual([0, 2, 4, 6]);
  });
  it('omits muted clips/tracks, muted notes, zero probability and velocity-zero notes', () => {
    const session = oneClip(),
      clip = session.clips[0]!;
    clip.notes[0]!.muted = true;
    clip.notes[1]!.probability = 0;
    expect(noteOns(session)).toHaveLength(0);
    clip.notes[0]!.muted = false;
    clip.notes[0]!.velocity = 0;
    expect(noteOns(session)).toHaveLength(0);
    clip.notes[0]!.velocity = 100;
    clip.muted = true;
    expect(noteOns(session)).toHaveLength(0);
    clip.muted = false;
    session.tracks[0]!.muted = true;
    expect(noteOns(session)).toHaveLength(0);
  });
  it('ends notes before retriggering the same pitch at a shared tick', () => {
    const session = oneClip(),
      clip = session.clips[0]!;
    clip.notes[0]!.duration = 1;
    const events = parseMidi(exportSessionMidi(session)).tracks[1]!.filter(
      (event) => event.tick === 480,
    );
    expect(events.map((event) => event.type)).toEqual([0x80, 0x90]);
  });
  it('rejects unsupported semantics, fractional velocity, empty loops and malformed pitch', () => {
    let session = oneClip();
    session.clips[0]!.notes[0]!.probability = 0.5;
    expect(() => exportSessionMidi(session)).toThrow(/probabilistic/);
    session = oneClip();
    session.clips[0]!.notes[0]!.velocity = 90.5;
    expect(() => exportSessionMidi(session)).toThrow(/Fractional/);
    session = oneClip();
    session.clips[0]!.loop.end = 0;
    expect(() => exportSessionMidi(session)).toThrow(/Loop end/);
    session = oneClip();
    session.clips[0]!.notes[0]!.pitch = 128;
    expect(() => exportSessionMidi(session)).toThrow(/pitch/);
    session = oneClip();
    session.mode = 'native';
    expect(() => exportSessionMidi(session)).toThrow(/fixture/);
  });
  it('handles a large valid track without argument-spread stack overflow and refuses event explosions', () => {
    const session = oneClip(),
      clip = session.clips[0]!,
      template = clip.notes[0]!;
    clip.duration = 64;
    clip.loop = { enabled: true, start: 0, end: 64 };
    clip.notes = Array.from({ length: 20000 }, (_, i) => ({
      ...template,
      id: `n-${i}`,
      pitch: 40 + (i % 60),
      start: (i % 1000) / 20,
      duration: 0.025,
    }));
    expect(
      parseMidi(exportSessionMidi(session)).tracks[1]!.filter((event) => event.type === 0x90),
    ).toHaveLength(20000);
    clip.duration = 2048;
    clip.loop.end = 1;
    expect(() => exportSessionMidi(session)).toThrow(/event count/);
  });
});
