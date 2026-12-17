import { describe, expect, it } from 'vitest';
import {
  analyzeAudio,
  decodeWav,
  encodeWav,
  renderFixtureSession,
  type DecodedAudio,
  type AudioAssociation,
} from '../src/audio';
import { processAudioRequest } from '../src/audio/worker';
import { createFixtureSession } from '../src/engine/fixture';
import { Engine, FixtureHost, MemoryJournal, defaultIntent } from '../src/engine';
import { applyFixtureLowPass } from '../src/audio/fixture-filter';

const audio = (channels: number[][] | Float32Array[], sampleRate = 8000): DecodedAudio => ({
  channels: channels.map((channel) => Float32Array.from(channel)),
  sampleRate,
  frameCount: channels[0]!.length,
  format: 'synthetic-float32',
});
function customWav(tag: number, bits: number, values: number[]): ArrayBuffer {
  const bytes = bits / 8,
    padding = (values.length * bytes) % 2;
  const result = new ArrayBuffer(44 + values.length * bytes + padding),
    view = new DataView(result);
  for (const [position, value] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ] as const)
    [...value].forEach((char, i) => view.setUint8(position + i, char.charCodeAt(0)));
  view.setUint32(4, result.byteLength - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, tag, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000 * bytes, true);
  view.setUint16(32, bytes, true);
  view.setUint16(34, bits, true);
  view.setUint32(40, values.length * bytes, true);
  values.forEach((value, i) => {
    const offset = 44 + i * bytes;
    if (tag === 3) {
      if (bits === 32) view.setFloat32(offset, value, true);
      else view.setFloat64(offset, value, true);
    } else if (bits === 8) view.setUint8(offset, value);
    else if (bits === 16) view.setInt16(offset, value, true);
    else if (bits === 24) {
      view.setUint8(offset, value & 255);
      view.setUint8(offset + 1, (value >> 8) & 255);
      view.setUint8(offset + 2, (value >> 16) & 255);
    } else view.setInt32(offset, value, true);
  });
  return result;
}

describe('real bounded WAV decode', () => {
  it.each([8, 16, 24, 32])('decodes signed range correctly for PCM%s', (bits) => {
    const denominator = 2 ** (bits - 1);
    const source = bits === 8 ? [0, 128, 255] : [-denominator, 0, denominator - 1];
    const result = decodeWav(customWav(1, bits, source));
    expect(result.channels[0]![0]).toBe(-1);
    expect(result.channels[0]![1]).toBe(0);
    expect(result.channels[0]![2]).toBeCloseTo((denominator - 1) / denominator, 6);
  });
  it.each([32, 64])('decodes IEEE float%s without peak normalization', (bits) => {
    expect([...decodeWav(customWav(3, bits, [-1.2, 0.25, 0.9])).channels[0]!]).toEqual(
      expect.arrayContaining([expect.closeTo(-1.2, 6), 0.25, expect.closeTo(0.9, 6)]),
    );
  });
  it('round trips interleaved stereo and preserves independent channels', () => {
    const original = audio([
      [0.5, -0.5, 0],
      [0.25, -0.25, 0.75],
    ]);
    const decoded = decodeWav(encodeWav(original));
    expect(decoded.channels).toHaveLength(2);
    expect(decoded.frameCount).toBe(3);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.5, 4);
    expect(decoded.channels[1]![2]).toBeCloseTo(0.75, 4);
  });
  it('rejects malformed file size, truncated chunks, unsupported codec, bad alignment and empty data', () => {
    const valid = customWav(1, 16, [0, 1]);
    const malformed = valid.slice(0);
    new DataView(malformed).setUint32(4, 999, true);
    expect(() => decodeWav(malformed)).toThrow(/size/);
    const truncated = valid.slice(0);
    new DataView(truncated).setUint32(40, 999, true);
    expect(() => decodeWav(truncated)).toThrow(/beyond/);
    const codec = valid.slice(0);
    new DataView(codec).setUint16(20, 6, true);
    expect(() => decodeWav(codec)).toThrow(/PCM/);
    const alignment = valid.slice(0);
    new DataView(alignment).setUint16(32, 6, true);
    expect(() => decodeWav(alignment)).toThrow(/alignment/);
    expect(() => decodeWav(customWav(1, 16, []))).toThrow(/no complete/);
  });
  it('enforces encoded, decoded, duration and channel budgets before allocation', () => {
    const valid = customWav(1, 16, Array(8000).fill(0));
    expect(() => decodeWav(valid, { maxBytes: 44 })).toThrow(/size/);
    expect(() => decodeWav(valid, { maxDecodedBytes: 64 })).toThrow(/memory/);
    expect(() => decodeWav(valid, { maxDurationSeconds: 0.5 })).toThrow(/duration/);
    expect(() => decodeWav(valid, { maxChannels: 0 })).toThrow(/channel/);
  });
  it('rejects non-finite float samples', () => {
    expect(() => decodeWav(customWav(3, 32, [NaN]))).toThrow(/non-finite/);
    expect(() => decodeWav(customWav(3, 64, [Infinity]))).toThrow(/non-finite/);
  });
});

describe('validated sample-domain measurements and peaks', () => {
  it('measures half-amplitude 1kHz sinusoid as -6.02 sample peak and -9.03 RMS dBFS', () => {
    const samples = Float32Array.from(
      { length: 8000 },
      (_, i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 8000),
    );
    const result = analyzeAudio(audio([samples]));
    expect(result.durationSeconds).toBe(1);
    expect(result.samplePeakDbfs).toBeCloseTo(-6.0205999, 5);
    expect(result.rmsDbfs).toBeCloseTo(-9.0309, 4);
    expect(result.measurements[0]!.dcOffset).toBeCloseTo(0, 7);
    expect(result.unavailableMeasurements).toContain('integratedLUFS');
  });
  it('reports digital silence as null dBFS, and DC independently from RMS', () => {
    const result = analyzeAudio(audio([Array(128).fill(0), Array(128).fill(0.25)]));
    expect(result.measurements[0]!.rmsDbfs).toBeNull();
    expect(result.measurements[0]!.samplePeakDbfs).toBeNull();
    expect(result.measurements[1]!.dcOffset).toBe(0.25);
    expect(result.measurements[1]!.rms).toBe(0.25);
    expect(result.rmsDbfs).toBeCloseTo(20 * Math.log10(0.25 / Math.sqrt(2)), 7);
  });
  it('keeps a single-sample transient in every waveform resolution including final partial bucket', () => {
    const samples = new Float32Array(8193);
    samples[8192] = 1;
    samples[1] = -0.5;
    const result = analyzeAudio(audio([samples]));
    expect(result.measurements[0]!.samplesAtOrAboveFullScale).toBe(1);
    for (const level of result.peaks) {
      expect(level.channels[0]![level.channels[0]!.length - 1]).toBe(1);
      expect(level.channels[0]![0]).toBe(-0.5);
    }
  });
  it('does not invent zero baseline for strictly positive buckets or silently ignore NaN', () => {
    expect(analyzeAudio(audio([Array(16).fill(0.5)]), [16]).peaks[0]!.channels[0]![0]).toBe(0.5);
    expect(() => analyzeAudio(audio([[NaN]]))).toThrow(/non-finite/);
  });
});

describe('source-bound original fixture synthesis', () => {
  it('renders verified fixture filter automation as an actual change while preserving source and protected tracks', async () => {
    const engine = new Engine(new FixtureHost(), new MemoryJournal());
    await engine.init();
    const development = await engine.plan(defaultIntent());
    await engine.apply(development.id);
    const baseline = (await engine.snapshot()).session;
    const intent = {
      ...defaultIntent(baseline),
      workflow: 'automation' as const,
      trackIds: ['lead'],
      protectedTrackIds: [],
      protections: ['source', 'notes', 'timing', 'expression', 'routing'] as const,
      variations: [],
      destination: { start: 64, end: 96, unit: 'beats' as const },
      automation: {
        trackId: 'lead',
        deviceId: 'lead-filter',
        parameterId: 'cutoff',
        from: 0,
        to: 1,
        resetTo: 1,
      },
    };
    const automation = await engine.plan({ ...intent, protections: [...intent.protections] });
    expect(automation.status).toBe('ready');
    expect((await engine.apply(automation.id)).status).toBe('verified');
    const current = (await engine.snapshot()).session;
    const render = (
      session: typeof current,
      startBeat: number,
      endBeat: number,
      trackIds?: string[],
    ) => renderFixtureSession({ session, startBeat, endBeat, trackIds, sampleRate: 16000 });
    const before = render(baseline, 64, 68, ['lead']),
      after = render(current, 64, 68, ['lead']);
    expect(after.audio.channels[0]).not.toEqual(before.audio.channels[0]);
    expect(after.renderedAutomationLaneIds).toEqual([
      automation.operations[0]!.type === 'add_automation'
        ? automation.operations[0]!.automation.id
        : 'missing',
    ]);
    expect(render(current, 0, 4).audio.channels[0]).toEqual(
      render(baseline, 0, 4).audio.channels[0],
    );
    expect(render(current, 64, 68, ['kick', 'bass']).audio.channels[0]).toEqual(
      render(baseline, 64, 68, ['kick', 'bass']).audio.channels[0],
    );
    expect(render(current, 96, 100).audio.channels[0]).toEqual(
      render(baseline, 96, 100).audio.channels[0],
    );
  });
  it('changes only the declared filter interval and resets to exact dry bypass at its boundary', () => {
    const track = createFixtureSession().tracks.find((item) => item.id === 'lead')!;
    const signal = Float32Array.from({ length: 16000 }, (_, i) =>
      Math.sin((2 * Math.PI * 4000 * i) / 16000),
    );
    const dry = signal.slice();
    const ids = applyFixtureLowPass(
      signal,
      track,
      [
        {
          id: 'filter-lane',
          trackId: 'lead',
          deviceId: 'lead-filter',
          parameterId: 'cutoff',
          name: 'fixture test',
          range: { start: 1, end: 3, unit: 'beats' },
          unit: 'normalized',
          interpolation: 'step',
          points: [
            { beat: 1, value: 0 },
            { beat: 3, value: 1 },
          ],
        },
      ],
      0,
      16000,
      0.25,
    );
    expect(ids).toEqual(['filter-lane']);
    expect(signal.subarray(0, 4000)).toEqual(dry.subarray(0, 4000));
    expect(signal.subarray(12000)).toEqual(dry.subarray(12000));
    const rms = (samples: Float32Array) =>
      Math.sqrt(samples.reduce((total, value) => total + value * value, 0) / samples.length);
    expect(rms(signal.subarray(5000, 11000))).toBeLessThan(rms(dry.subarray(5000, 11000)) * 0.1);
  });
  it('rejects unknown automation rather than silently auditioning it unchanged', () => {
    const session = createFixtureSession();
    session.automation.push({
      id: 'unknown',
      trackId: 'lead',
      deviceId: 'third-party-effect',
      parameterId: 'magic',
      name: 'unsupported',
      range: { start: 0, end: 4, unit: 'beats' },
      unit: 'normalized',
      interpolation: 'linear',
      points: [
        { beat: 0, value: 0 },
        { beat: 4, value: 1 },
      ],
    });
    expect(() => renderFixtureSession({ session, startBeat: 0, endBeat: 4 })).toThrow(
      /cannot reproduce/,
    );
  });
  it('auditions the engine-applied two-pass task: protected core preserved, first hats absent, second hats return', async () => {
    const engine = new Engine(new FixtureHost(), new MemoryJournal());
    await engine.init();
    const plan = await engine.plan(defaultIntent());
    expect(plan.status).toBe('ready');
    expect((await engine.apply(plan.id)).status).toBe('verified');
    const { session } = await engine.snapshot();
    const render = (startBeat: number, trackIds?: string[]) =>
      renderFixtureSession({
        session,
        startBeat,
        endBeat: startBeat + 4,
        trackIds,
        sampleRate: 16000,
      }).audio.channels[0];
    const core = ['kick', 'bass', 'lead'];
    expect(render(64, core)).toEqual(render(0, core));
    expect(render(96, core)).toEqual(render(0, core));
    expect(render(64)).not.toEqual(render(0));
    expect(render(96)).toEqual(render(0));
    expect(
      analyzeAudio(
        renderFixtureSession({ session, startBeat: 64, endBeat: 68, trackIds: ['hats'] }).audio,
      ).samplePeakDbfs,
    ).toBeNull();
  });
  it('renders deterministic actual fixture notes with source association and finite non-silent audio', () => {
    const session = createFixtureSession(),
      options = { session, startBeat: 0, endBeat: 4, sampleRate: 16000 };
    const first = renderFixtureSession(options),
      second = renderFixtureSession(options);
    expect(first.audio.channels[0]).toEqual(second.audio.channels[0]);
    expect(first.noteEventCount).toBeGreaterThan(10);
    expect(analyzeAudio(first.audio).samplePeakDbfs).toBeGreaterThan(-60);
    expect(first.association.sessionRevision).toBe(session.revision);
    expect(first.association.externalProcessingConsent).toBe(false);
    expect(first.limitations.join(' ')).toContain('not rendered');
  });
  it('honors clip mute, track mute and disabled notes; an empty destination is silent', () => {
    const session = createFixtureSession();
    expect(
      analyzeAudio(renderFixtureSession({ session, startBeat: 64, endBeat: 68 }).audio)
        .samplePeakDbfs,
    ).toBeNull();
    for (const clip of session.clips) clip.notes.forEach((note) => (note.muted = true));
    expect(
      analyzeAudio(renderFixtureSession({ session, startBeat: 0, endBeat: 4 }).audio)
        .samplePeakDbfs,
    ).toBeNull();
    session.clips[0]!.notes[0]!.muted = false;
    session.tracks[0]!.muted = true;
    expect(
      analyzeAudio(renderFixtureSession({ session, startBeat: 0, endBeat: 4 }).audio)
        .samplePeakDbfs,
    ).toBeNull();
  });
  it('renders copied state and omitted hats as an audible actual difference without modifying sources', () => {
    const session = createFixtureSession(),
      original = JSON.stringify(session);
    const withHats = renderFixtureSession({ session, startBeat: 0, endBeat: 4 }).audio;
    const withoutHats = renderFixtureSession({
      session,
      startBeat: 0,
      endBeat: 4,
      trackIds: ['kick', 'bass', 'lead', 'pad', 'fx'],
    }).audio;
    expect(withHats.channels[0]).not.toEqual(withoutHats.channels[0]);
    expect(JSON.stringify(session)).toBe(original);
  });
  it('honors loop repetition and offset rather than regenerating a pattern', () => {
    const session = createFixtureSession();
    session.clips = session.clips.slice(0, 1);
    const clip = session.clips[0]!;
    clip.notes = clip.notes.slice(0, 1);
    clip.notes[0]!.start = 1;
    clip.loop.end = 4;
    clip.startOffset = 1;
    clip.duration = 8;
    const result = renderFixtureSession({ session, startBeat: 0, endBeat: 8, sampleRate: 16000 });
    expect(result.noteEventCount).toBe(2);
    expect(result.audio.channels[0]![10]).not.toBe(0);
  });
  it('refuses native impersonation and unsupported stochastic/expression/audio semantics', () => {
    const session = createFixtureSession();
    session.mode = 'native';
    expect(() => renderFixtureSession({ session, startBeat: 0, endBeat: 4 })).toThrow(/restricted/);
    session.mode = 'fixture';
    session.clips[0]!.notes[0]!.probability = 0.5;
    expect(() => renderFixtureSession({ session, startBeat: 0, endBeat: 4 })).toThrow(
      /probabilistic/,
    );
    session.clips[0]!.notes[0]!.probability = 1;
    session.clips[0]!.kind = 'audio';
    expect(() => renderFixtureSession({ session, startBeat: 0, endBeat: 4 })).toThrow(/audio clip/);
  });
});

describe('worker boundary', () => {
  const association: AudioAssociation = {
    sessionId: 'user-selected-session',
    sessionRevision: 'r1',
    sourceKind: 'user-import',
    scope: 'unknown',
    startBeat: null,
    endBeat: null,
    association: 'user-associated-unverified',
    alignmentUncertaintyMs: null,
    cueOrMonitorIncluded: 'unknown',
    externalProcessingConsent: false,
  };
  it('returns imported PCM and genuine analysis without promoting association', () => {
    const result = processAudioRequest({
      id: 'import-1',
      type: 'analyze-wav',
      buffer: encodeWav(audio([[0, 0.5, 0, -0.5]])),
      association,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.association.association).toBe('user-associated-unverified');
      expect(result.analysis.samplePeakDbfs).toBeCloseTo(-6.02, 2);
    }
  });
  it('returns bounded error data for malformed input and invalid consent', () => {
    expect(
      processAudioRequest({
        id: 'bad',
        type: 'analyze-wav',
        buffer: new ArrayBuffer(2),
        association,
      }).ok,
    ).toBe(false);
    expect(
      processAudioRequest({
        id: 'bad',
        type: 'analyze-wav',
        buffer: encodeWav(audio([[0]])),
        association: {
          ...association,
          externalProcessingConsent: true,
        } as unknown as AudioAssociation,
      }).ok,
    ).toBe(false);
  });
});
