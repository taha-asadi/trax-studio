import type { Session, MidiNote, Role } from '../contracts';
import type { AudioAssociation, DecodedAudio } from './types';
import { AudioValidationError } from './wav';
import { clipNoteOnsets } from './midi-events';
import { applyFixtureLowPass } from './fixture-filter';

export interface FixtureRenderOptions {
  session: Session;
  startBeat: number;
  endBeat: number;
  sampleRate?: number;
  trackIds?: string[];
}
export interface FixtureRender {
  audio: DecodedAudio;
  association: AudioAssociation;
  noteEventCount: number;
  renderer: 'original-synthetic-instruments-v1';
  renderedAutomationLaneIds: string[];
  limitations: string[];
}

function seedFor(value: string): number {
  let seed = 2166136261;
  for (let i = 0; i < value.length; i++) seed = Math.imul(seed ^ value.charCodeAt(i), 16777619);
  return seed >>> 0;
}

function synth(role: Role, note: MidiNote, t: number, gateSeconds: number, seed: number): number {
  const frequency = 440 * 2 ** ((note.pitch - 69) / 12);
  if (role === 'kick') {
    const phase = 2 * Math.PI * (48 * t + 95 * 0.025 * (1 - Math.exp(-t / 0.025)));
    return Math.sin(phase) * Math.exp(-t / 0.12) * 0.56;
  }
  if (role === 'hats' || role === 'percussion' || role === 'fx') {
    // Each sample is a pure hash of its event and time, preserving repeatability.
    const index = Math.floor(t * 192000);
    let hash = Math.imul(seed ^ index, 0x45d9f3b);
    hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
    const noise = ((hash ^ (hash >>> 16)) >>> 0) / 2147483648 - 1;
    return noise * Math.exp(-t / (role === 'hats' ? 0.027 : 0.12)) * (role === 'hats' ? 0.13 : 0.1);
  }
  const attack = Math.min(1, t / (role === 'pad' ? 0.07 : 0.006));
  const release =
    t <= gateSeconds ? 1 : Math.exp(-(t - gateSeconds) / (role === 'pad' ? 0.16 : 0.035));
  const phase = 2 * Math.PI * frequency * t;
  if (role === 'bass')
    return (Math.sin(phase) + 0.17 * Math.sin(2 * phase)) * attack * release * 0.23;
  if (role === 'pad')
    return (Math.sin(phase) + 0.22 * Math.sin(phase * 1.002)) * attack * release * 0.07;
  return (
    (Math.sin(phase) + 0.22 * Math.sin(2 * phase) + 0.11 * Math.sin(3 * phase)) *
    attack *
    release *
    Math.exp(-t / 0.28) *
    0.15
  );
}

/**
 * Renders the actual fixture clip/note state with original simple instruments.
 * Never renders a native session or pretends to reproduce plugin DSP/routing.
 */
export function renderFixtureSession(options: FixtureRenderOptions): FixtureRender {
  const { session, startBeat, endBeat } = options;
  const sampleRate = options.sampleRate ?? 22050;
  if (session.mode !== 'fixture')
    throw new AudioValidationError(
      'Synthetic audition is restricted to the clearly labeled fixture session.',
    );
  if (
    !Number.isFinite(session.tempo) ||
    session.tempo < 20 ||
    session.tempo > 400 ||
    session.tempoChanges
  )
    throw new AudioValidationError('Fixture rendering requires one supported fixed tempo.');
  if (![16000, 22050, 44100, 48000].includes(sampleRate))
    throw new AudioValidationError('Unsupported fixture sample rate.');
  if (
    ![startBeat, endBeat].every(Number.isFinite) ||
    startBeat < 0 ||
    endBeat <= startBeat ||
    endBeat - startBeat > 512
  )
    throw new AudioValidationError('Choose a fixture range between zero and 512 beats long.');
  const secondsPerBeat = 60 / session.tempo;
  const durationSeconds = (endBeat - startBeat) * secondsPerBeat;
  if (durationSeconds > 180)
    throw new AudioValidationError('Fixture audition is limited to three minutes.');
  const frameCount = Math.ceil(durationSeconds * sampleRate);
  const channels = [new Float32Array(frameCount), new Float32Array(frameCount)];
  const selected = options.trackIds ? new Set(options.trackIds) : null;
  if (
    selected &&
    (selected.size !== options.trackIds!.length ||
      [...selected].some((id) => !session.tracks.some((track) => track.id === id)))
  )
    throw new AudioValidationError('Unknown or duplicate fixture track selection.');
  if (session.clips.length > 10000 || session.tracks.length > 128)
    throw new AudioValidationError('Fixture session exceeds rendering limits.');
  let noteEventCount = 0;
  const renderedAutomationLaneIds: string[] = [];
  for (const track of session.tracks) {
    if (track.muted || (selected && !selected.has(track.id))) continue;
    if (!Number.isFinite(track.gainDb) || track.gainDb < -120 || track.gainDb > 12)
      throw new AudioValidationError('Fixture gain is outside supported bounds.');
    const gain = 10 ** (track.gainDb / 20) * 0.72;
    const pan = track.role === 'hats' ? 0.18 : track.role === 'lead' ? -0.08 : 0;
    const leftGain = Math.sqrt((1 - pan) / 2) * gain;
    const rightGain = Math.sqrt((1 + pan) / 2) * gain;
    const trackSignal = new Float32Array(frameCount);
    for (const clip of session.clips) {
      if (
        clip.trackId !== track.id ||
        clip.muted ||
        clip.start >= endBeat ||
        clip.start + clip.duration <= startBeat
      )
        continue;
      if (clip.kind !== 'midi' || clip.audio)
        throw new AudioValidationError(
          'Synthetic fixture rendering cannot substitute for an audio clip.',
        );
      if (
        clip.unsupportedSemantics?.length ||
        track.linkedTrackIds.length ||
        track.routing.midiInputTrackId
      )
        throw new AudioValidationError(
          'This fixture contains a linked or unsupported synthesis dependency.',
        );
      if (
        ![clip.start, clip.duration, clip.startOffset, clip.loop.start, clip.loop.end].every(
          Number.isFinite,
        ) ||
        clip.duration <= 0 ||
        clip.duration > 4096 ||
        clip.notes.length > 10000
      )
        throw new AudioValidationError('Invalid or oversized fixture clip.');
      const loopLength = clip.loop.end - clip.loop.start;
      if (clip.loop.enabled && loopLength <= 0)
        throw new AudioValidationError('Invalid fixture loop range.');
      for (const note of clip.notes) {
        if (note.muted || note.probability === 0) continue;
        if (
          ![note.pitch, note.start, note.duration, note.velocity].every(Number.isFinite) ||
          note.pitch < 0 ||
          note.pitch > 127 ||
          note.duration <= 0 ||
          note.velocity < 0 ||
          note.velocity > 127
        )
          throw new AudioValidationError('Invalid fixture MIDI note.');
        if (note.probability !== 1 || note.velocityDeviation !== 0 || note.expression)
          throw new AudioValidationError(
            'Fixture synthesizer does not reproduce probabilistic notes or expressive plugin playback.',
          );
        for (const onset of clipNoteOnsets(clip, note.start)) {
          if (onset < clip.start || onset >= clip.start + clip.duration || onset >= endBeat)
            continue;
          const gateSeconds = note.duration * secondsPerBeat;
          const soundDuration = ['kick', 'hats', 'percussion', 'fx'].includes(track.role)
            ? 0.7
            : gateSeconds + 0.5;
          const finish = Math.min(
            clip.start + clip.duration,
            onset + soundDuration / secondsPerBeat,
          );
          if (finish <= startBeat) continue;
          if (++noteEventCount > 100000)
            throw new AudioValidationError('Fixture note event limit exceeded.');
          const beginFrame = Math.max(
            0,
            Math.ceil((onset - startBeat) * secondsPerBeat * sampleRate),
          );
          const endFrame = Math.min(
            frameCount,
            Math.ceil((finish - startBeat) * secondsPerBeat * sampleRate),
          );
          const onsetSeconds = (onset - startBeat) * secondsPerBeat;
          // Clip IDs intentionally excluded: a copied note has the same original timbre.
          const seed = seedFor(`${track.id}:${note.pitch}:${note.start}`);
          for (let frame = beginFrame; frame < endFrame; frame++) {
            const t = frame / sampleRate - onsetSeconds;
            const sample = (synth(track.role, note, t, gateSeconds, seed) * note.velocity) / 127;
            trackSignal[frame] += sample;
          }
        }
      }
    }
    renderedAutomationLaneIds.push(
      ...applyFixtureLowPass(
        trackSignal,
        track,
        session.automation,
        startBeat,
        sampleRate,
        secondsPerBeat,
      ),
    );
    for (let frame = 0; frame < frameCount; frame++) {
      channels[0]![frame] += trackSignal[frame]! * leftGain;
      channels[1]![frame] += trackSignal[frame]! * rightGain;
    }
  }
  return {
    audio: { sampleRate, frameCount, channels, format: 'synthetic-float32' },
    noteEventCount,
    association: {
      sessionId: session.id,
      sessionRevision: session.revision,
      sourceKind: 'synthetic-fixture',
      scope: selected?.size === 1 ? 'track' : 'mix',
      startBeat,
      endBeat,
      association: 'fixture-derived',
      alignmentUncertaintyMs: 1000 / sampleRate,
      cueOrMonitorIncluded: 'no',
      externalProcessingConsent: false,
    },
    renderer: 'original-synthetic-instruments-v1',
    renderedAutomationLaneIds,
    limitations: [
      'Original simple synthetic instruments. Not Ableton or third-party plugin rendering.',
      `Track gains, MIDI timing and the original Fixture low-pass are rendered; ${renderedAutomationLaneIds.length} scoped filter automation lane(s) in this passage. Other device effects, sidechain and routing are not rendered.`,
      'Fixture filter state starts at the audition boundary; this is not a full-project render or a third-party filter emulation.',
      'No producer musical acceptance or equal-length A/B claim.',
    ],
  };
}
