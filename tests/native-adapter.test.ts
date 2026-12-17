import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, MemoryJournal, copy, fingerprint, makePlan } from '../src/engine';
import {
  candidateContextFingerprint,
  protectedFingerprint,
  sourceFingerprint,
} from '../src/engine/utils';
import type { ProducerIntent, Role } from '../src/contracts';
import { NativeHostAdapter, writeNativeGrant, verifyNativeCopy } from '../src/bridge/native';
import type {
  NativeAdapterJournal,
  NativeAdapterState,
  NativeGrant,
  NativeObservation,
  NativeReadback,
  NativeResult,
  NativeTransport,
} from '../src/bridge/native';
import { BridgeClientError, type NativeBridgeMethod } from '../src/bridge/client';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
class Journal implements NativeAdapterJournal {
  state: NativeAdapterState | null = null;
  async load() {
    return copy(this.state);
  }
  async save(state: NativeAdapterState) {
    this.state = copy(state);
  }
}
class NativeDouble implements NativeTransport {
  connectionId = 'live_connection';
  sessionId = 'native_session';
  savedPath = '';
  clips: NativeReadback[] = [this.source()];
  records = new Map<string, NativeResult>();
  grants: NativeGrant[] = [];
  mutations = 0;
  deletes = 0;
  loseApplyResponse = false;
  statusUnavailable = false;
  partial = false;
  partialError: unknown = {
    code: 'READBACK_MISMATCH',
    message: 'Copied clip differs from the approved source.',
  };
  ambiguous = false;
  playbackState: Record<string, unknown> = {};
  /** When set, the observation carries a second MIDI track whose input routing names the first. */
  midiInputFollower: { id: string; name: string; input: string } | null = null;
  supported = true;
  humanChanged = new Set<string>();
  sourceAuditions: Record<string, unknown>[] = [];
  selectionSupport: Record<string, unknown> = this.selectionFixture();
  selectionFixture(): Record<string, unknown> {
    const member = (present: boolean, callable = false) => ({
      present,
      callable,
      type: present ? (callable ? 'method' : 'float') : null,
    });
    return {
      connectionId: this.connectionId,
      sessionId: this.sessionId,
      hostVersion: '12.0 (test double)',
      coverage: 'Test double attribute presence, not verified Live semantics',
      timeSelection: {
        verified: false,
        reason: 'no arrangement time-selection member found among candidates',
        candidatesPresent: [],
      },
      loopBrace: { readable: true, loopEnabled: false, loopStartBeat: 0, loopLengthBeats: 8 },
      selectedTrack: { id: 'track_midi', name: 'Keys' },
      songViewMembers: { selected_track: member(true), time_selection: member(false) },
      songMembers: {
        loop: member(true),
        loop_start: member(true),
        start_playing: member(true, true),
        stop_playing: member(true, true),
      },
      songViewPublicNames: ['selected_track', 'selected_scene'],
      songPublicNames: ['loop', 'loop_start', 'loop_length', 'start_playing', 'stop_playing'],
    };
  }
  source(): NativeReadback {
    return {
      clipId: 'clip_source',
      nativePointer: '100',
      name: 'Owned source',
      start_time: 0,
      end_time: 8,
      start_marker: 0,
      end_marker: 8,
      loop_start: 0,
      loop_end: 8,
      looping: true,
      muted: false,
      is_midi_clip: true,
      is_arrangement_clip: true,
      has_envelopes: false,
      has_groove: false,
      notes: [
        {
          noteId: '1',
          pitch: 60,
          start_time: 0,
          duration: 1,
          velocity: 90,
          mute: false,
          probability: 1,
          velocity_deviation: 0,
          release_velocity: 64,
        },
        {
          noteId: '2',
          pitch: 64,
          start_time: 4,
          duration: 1,
          velocity: 80,
          mute: false,
          probability: 0.8,
          velocity_deviation: 2,
          release_velocity: 60,
        },
      ],
      grooveContext: { globalAmount: 0, grooves: [] },
      grooveAssociation: null,
    };
  }
  observe(): NativeObservation {
    return {
      connectionId: this.connectionId,
      sessionId: this.sessionId,
      observedRevision: hash(this.clips),
      identity: {
        savedPath: this.savedPath,
        verifiedDisposable: false,
        identityKind: 'connection-scoped-observation',
      },
      tempo: 120,
      tempoChanges: false,
      timeSignature: { numerator: 4, denominator: 4 },
      transport: { playing: false, recording: false },
      selection: {
        selectedTrackId: 'track_midi',
        loopStartBeat: 0,
        loopLengthBeats: 8,
        kind: 'loop-brace-not-verified-time-selection',
      },
      tracks: [
        {
          id: 'track_midi',
          index: 0,
          name: 'Keys',
          muted: false,
          isMidiTrack: true,
          isAudioTrack: false,
          arrangementReadable: true,
          devices: [{ name: 'Instrument', className: 'Operator' }],
          devicesTruncated: false,
          routing: 'unavailable',
          role: 'unknown',
          nativeTrackFingerprint: hash('fixed-track-context'),
          clips: this.clips.map((value) => ({
            id: value.clipId,
            name: value.name,
            startBeat: value.start_time,
            endBeat: value.end_time,
            loopStartBeat: value.loop_start,
            loopEndBeat: value.loop_end,
            startMarkerBeat: value.start_marker,
            looping: value.looping,
            muted: value.muted,
            isMidiClip: true,
            notes: 'unavailable',
            automation: 'unavailable',
            expression: 'unavailable',
            nativeReadback: copy(value),
            nativeFingerprint: hash(value),
            humanChanged: this.humanChanged.has(value.clipId),
            sourceSupport: {
              supported: this.supported && value.clipId === 'clip_source',
              reasons: this.supported ? [] : ['Saved source expression unsupported'],
            },
          })),
        },
        ...(this.midiInputFollower
          ? [
              {
                id: this.midiInputFollower.id,
                index: 1,
                name: this.midiInputFollower.name,
                muted: false,
                isMidiTrack: true,
                isAudioTrack: false,
                arrangementReadable: true,
                devices: [{ name: 'Instrument', className: 'Operator' }],
                devicesTruncated: false,
                routing: 'unavailable',
                role: 'unknown',
                nativeTrackFingerprint: hash('follower-context'),
                nativeContext: {
                  input_routing_type: { displayName: this.midiInputFollower.input },
                },
                clips: [],
              } as never,
            ]
          : []),
      ],
      truncated: false,
      coverage: 'Test double of native standard fields, not real Live evidence',
      protectionFingerprint: hash('fixed-context'),
    };
  }
  async call(
    method: NativeBridgeMethod | 'inspect_selection_api',
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const base = {
      connectionId: this.connectionId,
      sessionId: this.sessionId,
      operationId: String(params.operationId),
    };
    if (method === 'native_passage_observe') return this.observe();
    if (method === 'native_passage_status') {
      if (this.statusUnavailable) throw new Error('Connection temporarily unavailable');
      const record = this.records.get(String(params.operationId));
      if (!record) return { ...base, status: 'not_found' };
      if (record.connectionId !== this.connectionId || record.sessionId !== this.sessionId)
        return { ...record, status: 'conflict' };
      const clip = this.clips.find((value) => value.clipId === record.readback?.clipId);
      if (
        record.status === 'applied' &&
        (!clip || hash(clip) !== record.fingerprint || this.humanChanged.has(clip.clipId))
      )
        return { ...record, status: 'conflict', humanChanged: true };
      return copy(record);
    }
    if (method === 'native_passage_apply') {
      if (!this.grants.some((grant) => grant.grantId === params.grantId))
        throw new Error('Missing scoped grant');
      if (params.expectedRevision !== this.observe().observedRevision)
        throw new Error('Stale revision');
      if (this.records.has(String(params.operationId)))
        return copy(this.records.get(String(params.operationId)));
      const source = this.clips.find((value) => value.clipId === params.sourceClipId)!;
      const value = copy(source);
      const length = source.end_time - source.start_time;
      value.clipId = `native_${++this.mutations}`;
      value.nativePointer = String(1000 + this.mutations);
      value.start_time = Number(params.destinationBeat);
      value.end_time = value.start_time + length;
      value.notes.forEach((note, i) => {
        note.noteId = String(this.mutations * 100 + i);
      });
      if (this.partial) value.notes[0]!.velocity = 17;
      this.clips.push(value);
      const record: NativeResult = {
        ...base,
        taskId: String(params.taskId),
        status: this.ambiguous ? 'unknown_completion' : this.partial ? 'partial' : 'applied',
        ...(this.partial ? { error: this.partialError } : {}),
        readback: copy(value),
        fingerprint: hash(value),
        observedRevision: this.observe().observedRevision,
      };
      this.records.set(String(params.operationId), record);
      if (this.loseApplyResponse) {
        this.statusUnavailable = true;
        throw new Error('Response lost after native mutation');
      }
      return copy(record);
    }
    if (method === 'native_passage_restore') {
      const record = this.records.get(String(params.operationId))!;
      this.clips = this.clips.filter((value) => value.clipId !== record.readback?.clipId);
      this.deletes++;
      record.status = 'restored';
      record.observedRevision = this.observe().observedRevision;
      return copy(record);
    }
    if (
      method === 'native_passage_audition' ||
      method === 'native_passage_stop' ||
      method === 'native_passage_playback_status'
    )
      return {
        connectionId: this.connectionId,
        sessionId: this.sessionId,
        taskId: params.taskId,
        playing: method === 'native_passage_audition',
        completed: false,
        // The real bridge always reports transport ownership state, 'unavailable' when unknown.
        transportRestore: {
          loop: 'unavailable',
          cursor: 'unavailable',
          loopBrace: 'unavailable',
          baselineCursorBeat: null,
          baselineLoopEnabled: null,
        },
        humanTransportChange: false,
        ...this.playbackState,
      };
    if (method === 'native_passage_source_audition') {
      this.sourceAuditions.push(copy(params));
      return {
        connectionId: this.connectionId,
        sessionId: this.sessionId,
        taskId: params.scopeId,
        kind: 'source-preview',
        playing: true,
        completed: false,
        range: { start: params.startBeat, end: params.endBeat, unit: 'beats' },
        transportRestore: {
          loop: 'pending',
          cursor: 'pending',
          loopBrace: 'unchanged',
          baselineCursorBeat: 0,
          baselineLoopEnabled: false,
        },
        humanTransportChange: false,
        ...this.playbackState,
      };
    }
    if (method === 'inspect_selection_api') return copy(this.selectionSupport);
    throw new Error('Unsupported mock method');
  }
}
const intent: ProducerIntent = {
  workflow: 'develop',
  source: { start: 0, end: 8, unit: 'beats' },
  destination: { start: 8, end: 24, unit: 'beats' },
  trackIds: ['track_midi'],
  protectedTrackIds: [],
  protections: ['source', 'notes', 'timing', 'sound', 'routing'],
  variations: [],
  genre: 'unspecified',
  instruction: 'Repeat this accepted passage using its actual clips',
  acceptedCore: true,
};

describe('production native adapter with transport doubles, separate from actual Live evidence', () => {
  let directory: string;
  let server: NativeDouble;
  let journal: Journal;
  let engineJournal: MemoryJournal;
  let baselineSha256: string;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'trax-native-adapter-')));
    server = new NativeDouble();
    server.savedPath = join(directory, 'Owned copy.als');
    await writeFile(server.savedPath, 'Original saved working copy');
    baselineSha256 = createHash('sha256')
      .update(await readFile(server.savedPath))
      .digest('hex');
    journal = new Journal();
    engineJournal = new MemoryJournal();
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const adapter = () =>
    new NativeHostAdapter({
      journal,
      transport: server,
      authorizeSession: async (savedPath) => ({ savedPath, baselineSha256 }),
      writeGrant: async (grant) => {
        server.grants.push(copy(grant));
      },
    });
  async function setup() {
    const host = adapter();
    await host.setRoles({ track_midi: 'lead' });
    const engine = new Engine(host, engineJournal);
    await engine.init();
    return { host, engine, plan: await engine.plan(intent) };
  }
  it('projects unknown dependencies as unknown, reads MIDI input routing from names, and gates omissions', async () => {
    const host = adapter();
    const plain = await host.read();
    expect(plain.capabilities.linkedRouting).toBe(false);
    expect(plain.capabilities.dependencyCoverage).toBe('unknown');
    expect(
      plain.tracks.every((t) => !t.routing.midiInputTrackId && !t.routing.sidechainSourceId),
    ).toBe(true);
    expect(
      plain.capabilities.limitations.some((l) =>
        /Sidechain and linked-track relationships are not readable/.test(l),
      ),
    ).toBe(true);
    // A follower whose MIDI input names the first track becomes a declared dependency.
    server.midiInputFollower = { id: 'track_follow', name: 'Follower', input: 'Keys' };
    const withFollower = await adapter().read();
    expect(withFollower.capabilities.dependencyCoverage).toBe('partial');
    expect(withFollower.tracks.find((t) => t.id === 'track_follow')?.routing.midiInputTrackId).toBe(
      'track_midi',
    );
    // Without a declared dependency the omission needs the producer's word.
    server.midiInputFollower = null;
    await host.setRoles({ track_midi: 'hats' });
    const engine = new Engine(adapter(), engineJournal);
    await engine.init();
    const omit = {
      ...intent,
      workflow: 'intro' as const,
      variations: [{ trackId: 'track_midi', omitPasses: [0] }],
    };
    const gated = await engine.plan(omit);
    expect(gated.status).toBe('cannot_verify_safely');
    expect(gated.resolutions?.[0]?.kind).toBe('acknowledge_unknown_dependencies');
    const acknowledged = await engine.plan({ ...omit, acknowledgedUnknownDependencies: true });
    expect(acknowledged.status).toBe('ready');
    expect(acknowledged.warnings[0]).toContain('Dependencies unverified');
    // A dependency that was declared stays refused even when acknowledged.
    server.midiInputFollower = { id: 'track_follow', name: 'Follower', input: 'Keys' };
    const declared = await engine.plan({
      ...omit,
      trackIds: ['track_midi', 'track_follow'],
      acknowledgedUnknownDependencies: true,
    });
    expect(declared.status).not.toBe('ready');
    expect(declared.summary).toMatch(/depends on|no clips|no active/);
    // The follower outside the copy also blocks the withheld source, acknowledged or not.
    const outside = await engine.plan({ ...omit, acknowledgedUnknownDependencies: true });
    expect(outside.status).toBe('cannot_verify_safely');
    expect(outside.summary).toContain('Follower depends on Keys');
  });
  it('coalesces concurrent active observations without retaining a completed snapshot', async () => {
    const invoke = server.call.bind(server);
    let observations = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.call = async (method, params) => {
      if (method === 'native_passage_observe') {
        observations++;
        await gate;
      }
      return invoke(method, params);
    };
    const host = adapter();
    const pending = Array.from({ length: 5 }, () => host.readObservation());
    await new Promise((resolve) => setImmediate(resolve));
    expect(observations).toBe(1);
    release();
    const results = await Promise.all(pending);
    results[0]!.tracks[0]!.name = 'Caller local change';
    expect(results[1]!.tracks[0]!.name).toBe('Keys');
    server.clips[0]!.notes[0]!.velocity = 72;
    const fresh = await host.readObservation();
    expect(observations).toBe(2);
    expect(fresh.tracks[0]!.clips[0]!.nativeReadback!.notes[0]!.velocity).toBe(72);
  });
  it('fences a pending pre-write observation and shares one fresh read after native mutation', async () => {
    const { host, plan } = await setup();
    await host.preparePlan(plan);
    const invoke = server.call.bind(server);
    const old = server.observe();
    let observations = 0,
      releaseRead!: () => void,
      signalRead!: () => void,
      releaseWrite!: () => void,
      signalWrite!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeStarted = new Promise<void>((resolve) => {
      signalWrite = resolve;
    });
    server.call = async (method, params) => {
      if (method === 'native_passage_observe') {
        observations++;
        if (observations === 1) {
          signalRead();
          await readGate;
          return old;
        }
      }
      if (method === 'native_passage_apply') {
        signalWrite();
        await writeGate;
      }
      return invoke(method, params);
    };
    let staleReturned = false;
    const before = host.readObservation().then((value) => {
      staleReturned = true;
      return value;
    });
    await readStarted;
    const writing = host.apply(plan.operations[0]!, {
      sessionId: plan.sessionId,
      connectionId: plan.connectionId,
      expectedRevision: plan.sourceRevision,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const during = host.readObservation();
    expect(server.mutations).toBe(0);
    expect(observations).toBe(1);
    releaseRead();
    await writeStarted;
    expect(staleReturned).toBe(false);
    expect(observations).toBe(1);
    releaseWrite();
    await writing;
    const [first, second] = await Promise.all([before, during]);
    expect(first.tracks[0]!.clips).toHaveLength(2);
    expect(second.tracks[0]!.clips).toHaveLength(2);
    expect(observations).toBe(2);
    expect(server.mutations).toBe(1);
    await host.readObservation();
    expect(observations).toBe(3);
  });
  it('reads actual standard notes and keeps unapproved reads nonmutating', async () => {
    const host = adapter();
    const session = await host.read();
    expect(session.mode).toBe('native');
    expect(session.clips[0]!.notes[1]!.probability).toBe(0.8);
    // "Keys" is inferred as a pad from its name and marked observed, never producer-confirmed.
    expect(session.tracks[0]!.role).toBe('pad');
    expect(session.tracks[0]!.roleSource).toBe('observed');
    expect(session.capabilities.addAudioClip).toBe(false);
    expect(server.grants).toHaveLength(0);
    expect(session.native?.savedPath).toBe(server.savedPath);
  });
  it('retains tiny and long unrelated native clip bounds without rounding or dropping them', async () => {
    const nativeObserve = server.observe.bind(server);
    server.observe = () => {
      const observation = nativeObserve();
      for (const [clipId, start, end] of [
        ['tiny_audio', 102, 102.00000598359973],
        ['long_audio', 200, 5000],
      ] as const) {
        observation.tracks[0]!.clips.push({
          ...copy(observation.tracks[0]!.clips[0]!),
          id: clipId,
          name: '',
          startBeat: start,
          endBeat: end,
          nativeReadback: null,
          nativeFingerprint: null,
          isMidiClip: false,
          sourceSupport: { supported: false, reasons: ['Native audio editing unavailable'] },
        });
      }
      return observation;
    };
    const session = await adapter().read();
    expect(session.clips).toHaveLength(3);
    expect(session.clips.find((clip) => clip.id === 'tiny_audio')!.duration).toBe(
      102.00000598359973 - 102,
    );
    expect(session.clips.find((clip) => clip.id === 'long_audio')!.duration).toBe(4800);
    expect(session.clips.find((clip) => clip.id === 'tiny_audio')!.unsupportedSemantics).toEqual([
      'Native audio editing unavailable',
    ]);
  });
  it('projects, plans, applies and verifies a complete audio clip copy when the bridge supports it', async () => {
    const audioReadback: NativeReadback = {
      clipId: 'clip_audio',
      nativePointer: '77',
      name: 'Kick loop',
      start_time: 0,
      end_time: 8,
      start_marker: 0,
      end_marker: 8,
      loop_start: 0,
      loop_end: 8,
      looping: true,
      muted: false,
      is_midi_clip: false,
      is_arrangement_clip: true,
      has_envelopes: false,
      has_groove: false,
      notes: [],
      grooveContext: { globalAmount: 0, grooves: [] },
      grooveAssociation: null,
      sample: { sha256: hash('kick.wav'), name: 'kick.wav' },
      audio: {
        warping: true,
        warp_mode: 4,
        gain: 0.5,
        pitch_coarse: 0,
        pitch_fine: 0,
        sample_length: 176400,
        warp_markers: [
          { beat_time: 0, sample_time: 0 },
          { beat_time: 8, sample_time: 176400 },
        ],
      },
    };
    server.clips = [audioReadback];
    const nativeObserve = server.observe.bind(server);
    server.observe = () => {
      const observation = nativeObserve();
      observation.audioEditing = true;
      observation.tracks[0]!.name = 'Audio 3';
      observation.tracks[0]!.isMidiTrack = false;
      observation.tracks[0]!.isAudioTrack = true;
      for (const clip of observation.tracks[0]!.clips) {
        clip.isMidiClip = false;
        clip.sourceSupport = { supported: true, reasons: [] };
      }
      return observation;
    };
    const { host, engine } = await setup();
    const session = await host.read();
    expect(session.capabilities.addAudioClip).toBe(true);
    const clip = session.clips[0]!;
    expect(clip.kind).toBe('audio');
    expect(clip.audio?.sampleName).toBe('kick.wav');
    expect(clip.audio?.markers).toEqual([
      { beat: 0, sample: 0 },
      { beat: 8, sample: 176400 },
    ]);
    expect(clip.unsupportedSemantics).toBeUndefined();
    const plan = await engine.plan({ ...intent, trackIds: ['track_midi'] });
    expect(plan.status).toBe('ready');
    expect(plan.operations).toHaveLength(2);
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('verified');
    expect(server.mutations).toBe(2);
    const after = await host.read();
    expect(after.clips.filter((c) => c.kind === 'audio' && c.ownerTaskId === task.id)).toHaveLength(
      2,
    );
    expect((await engine.restore(task.id)).status).toBe('restored');
  });
  it('accepts float32 rounding of a duplicated audio clip within tolerance and shows the approved values', async () => {
    const audioReadback: NativeReadback = {
      clipId: 'clip_audio',
      nativePointer: '77',
      name: 'Kick one-shot',
      start_time: 0,
      end_time: 0.9626121274558841,
      start_marker: 0,
      end_marker: 0.4512244897959184,
      loop_start: 0,
      loop_end: 0.4512244897959184,
      looping: false,
      muted: false,
      is_midi_clip: false,
      is_arrangement_clip: true,
      has_envelopes: false,
      has_groove: false,
      notes: [],
      grooveContext: { globalAmount: 0, grooves: [] },
      grooveAssociation: null,
      sample: { sha256: hash('kick.wav'), name: 'kick.wav' },
      audio: {
        warping: false,
        warp_mode: 0,
        gain: 0.4,
        pitch_coarse: 0,
        pitch_fine: 0,
        sample_length: 20672,
        warp_markers: [
          { beat_time: 0, sample_time: 0 },
          { beat_time: 0.03125, sample_time: 0.0146484375 },
        ],
      },
    };
    server.clips = [audioReadback];
    const nativeObserve = server.observe.bind(server);
    server.observe = () => {
      const observation = nativeObserve();
      observation.audioEditing = true;
      observation.tracks[0]!.isMidiTrack = false;
      observation.tracks[0]!.isAudioTrack = true;
      for (const clip of observation.tracks[0]!.clips) {
        clip.isMidiClip = false;
        clip.sourceSupport = { supported: true, reasons: [] };
      }
      return observation;
    };
    // Live returns the duplicate with loop_end re-derived from float32 storage.
    const invoke = server.call.bind(server);
    server.call = async (method, params) => {
      const result = (await invoke(method, params)) as NativeResult;
      if (method === 'native_passage_apply' && result.readback) {
        result.readback.loop_end = 0.45122443474494567;
        result.readback.end_marker = 0.45122443474494567;
        const stored = server.clips.find((clip) => clip.clipId === result.readback!.clipId)!;
        stored.loop_end = 0.45122443474494567;
        stored.end_marker = 0.45122443474494567;
        result.fingerprint = hash(stored);
      }
      return result;
    };
    const { host, engine } = await setup();
    const plan = await engine.plan({
      ...intent,
      source: { start: 0, end: 4, unit: 'beats' },
      destination: { start: 8, end: 12, unit: 'beats' },
      trackIds: ['track_midi'],
    });
    expect(plan.status).toBe('ready');
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('verified');
    expect(task.receipts[0]!.completion).toBeUndefined();
    const session = await host.read();
    const owned = session.clips.find((clip) => clip.ownerTaskId === task.id)!;
    expect(owned.loop.end).toBe(0.4512244897959184);
    expect(owned.unsupportedSemantics).toBeUndefined();
    // A difference of a whole sample or more is still a change.
    const stored = server.clips.find((clip) => clip.clipId !== 'clip_audio')!;
    stored.loop_end = 0.4512244897959184 - 0.001;
    const changed = (await host.read()).clips.find((clip) => clip.ownerTaskId === task.id)!;
    expect(changed.unsupportedSemantics).toEqual([
      'Task-owned native object changed since receipt',
    ]);
  });
  it('observes the whole set only at task boundaries, never between serial operations', async () => {
    const invoke = server.call.bind(server);
    const observes: string[] = [];
    server.call = async (method, params) => {
      if (method === 'native_passage_observe') observes.push('observe');
      return invoke(method, params);
    };
    const host = adapter();
    await host.setRoles({ track_midi: 'lead' });
    const engine = new Engine(host, engineJournal);
    await engine.init();
    const plan = await engine.plan({
      ...intent,
      destination: { start: 8, end: 32, unit: 'beats' },
    });
    expect(plan.status).toBe('ready');
    expect(plan.operations).toHaveLength(3);
    observes.length = 0;
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('verified');
    // One complete observation before the first write, one for the final verification.
    expect(observes).toHaveLength(2);
    expect(server.mutations).toBe(3);
    // Between operations the engine still saw each accepted clip and the reported revision.
    const between = await host.readBetweenOperations();
    expect(between.clips.filter((c) => c.ownerTaskId === task.id)).toHaveLength(3);
    expect(between.revision).toBe(task.receipts.at(-1)!.revision);
    // Observers during a task are served without a new observation; a normal read observes.
    observes.length = 0;
    await engine.snapshot();
    expect(observes).toHaveLength(1);
    observes.length = 0;
    const restored = await engine.restore(task.id);
    expect(restored.status).toBe('restored');
    expect(restored.events.at(-2)!.message).toContain('Complete readback after Revert matches');
    // One complete observation before the first removal, one to close the task.
    expect(observes).toHaveLength(2);
    expect(server.deletes).toBe(3);
  });
  it('rejects arbitrary role identities and invalid role values', async () => {
    const host = adapter();
    await expect(host.setRoles({ missing: 'lead' })).rejects.toThrow('invalid');
    await expect(host.setRoles({ track_midi: 'wrong' as Role })).rejects.toThrow('invalid');
    expect(server.mutations).toBe(0);
  });
  it('rejects native source and destination spans beyond 256 beats during Preview', async () => {
    const { host } = await setup();
    const session = await host.read();
    for (const ranges of [
      {
        source: { start: 0, end: 264, unit: 'beats' as const },
        destination: { start: 264, end: 528, unit: 'beats' as const },
      },
      { source: intent.source, destination: { start: 8, end: 272, unit: 'beats' as const } },
    ]) {
      const plan = makePlan(session, { ...intent, ...ranges });
      expect(plan.status).toBe('unsupported_capability');
      expect(plan.reasons.join(' ')).toContain('256 beats');
      expect(plan.operations).toHaveLength(0);
    }
    expect(server.grants).toHaveLength(0);
  });
  it('preflights the native 256-operation cap before creating a write grant', async () => {
    const { host } = await setup();
    const session = await host.read();
    const source = session.clips[0]!,
      track = session.tracks[0]!;
    session.tracks = Array.from({ length: 17 }, (_, i) => ({ ...copy(track), id: `track_${i}` }));
    session.clips = session.tracks.map((item, i) => ({
      ...copy(source),
      id: `source_${i}`,
      trackId: item.id,
    }));
    const requested = {
      ...intent,
      trackIds: session.tracks.map((item) => item.id),
      destination: { start: 8, end: 136, unit: 'beats' as const },
    };
    const plan = makePlan(session, requested);
    expect(plan.status).toBe('unsupported_capability');
    expect(plan.reasons.join(' ')).toContain('256-object');
    expect(plan.operations).toHaveLength(0);
    expect(makePlan({ ...session, mode: 'fixture' }, requested).status).toBe('ready');
  });
  it('does not infer edit permission from a transport or valid operation', async () => {
    const { host, plan } = await setup();
    await expect(
      host.apply(plan.operations[0]!, {
        sessionId: plan.sessionId,
        connectionId: plan.connectionId,
        expectedRevision: plan.sourceRevision,
      }),
    ).rejects.toThrow('approved task scope');
    expect(server.mutations).toBe(0);
  });
  it('executes full planner passage, maps actual note IDs, and restores after desktop restart', async () => {
    const { engine, plan } = await setup();
    expect(plan.status).toBe('ready');
    expect(plan.operations).toHaveLength(2);
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('verified');
    expect(server.mutations).toBe(2);
    expect(server.grants).toHaveLength(1);
    expect(journal.state!.mappings[0]!.noteIds).toEqual({
      '100': 'clip_source_note_1',
      '101': 'clip_source_note_2',
    });
    const restartedHost = adapter();
    const restarted = new Engine(restartedHost, engineJournal);
    await restarted.init();
    expect((await restarted.snapshot()).tasks[0]!.producerVerdict).toBe('pending');
    const restored = await restarted.restore(task.id);
    expect(restored.status).toBe('restored');
    expect(server.deletes).toBe(2);
    expect(server.clips).toEqual([server.source()]);
    expect(server.mutations).toBe(2);
  });
  it('reconciles a response lost after mutation on restart without duplicating it', async () => {
    const { engine, plan } = await setup();
    server.loseApplyResponse = true;
    const pending = await engine.apply(plan.id);
    expect(pending.status).toBe('unknown_completion');
    expect(server.mutations).toBe(1);
    server.loseApplyResponse = false;
    server.statusUnavailable = false;
    const restarted = new Engine(adapter(), engineJournal);
    await restarted.init();
    const recovered = (await restarted.snapshot()).tasks[0]!;
    expect(recovered.status).toBe('stopped');
    expect(recovered.receipts).toHaveLength(1);
    expect(server.mutations).toBe(1);
    expect((await restarted.apply(plan.id)).status).toBe('verified');
    expect(server.mutations).toBe(2);
    expect((await restarted.restore(recovered.id)).status).toBe('restored');
  });
  it('does not replay when the bridge reports a lost receipt for a remembered native attempt', async () => {
    const { engine, plan } = await setup();
    server.loseApplyResponse = true;
    expect((await engine.apply(plan.id)).status).toBe('unknown_completion');
    server.loseApplyResponse = false;
    server.statusUnavailable = false;
    server.records.delete(plan.operations[0]!.id);
    const invoke = server.call.bind(server);
    server.call = async (method, params) =>
      method === 'native_passage_status' && params.operationId === plan.operations[0]!.id
        ? {
            connectionId: server.connectionId,
            sessionId: server.sessionId,
            operationId: params.operationId,
            status: 'unknown_completion',
          }
        : invoke(method, params);
    const restarted = new Engine(adapter(), engineJournal);
    await restarted.init();
    expect((await restarted.snapshot()).tasks[0]!.status).toBe('unknown_completion');
    expect((await restarted.apply(plan.id)).status).toBe('unknown_completion');
    expect(server.mutations).toBe(1);
    expect(server.clips).toHaveLength(2);
    expect(server.deletes).toBe(0);
  });
  it('never replays an ambiguous native operation with uncertain completion', async () => {
    const { engine, plan } = await setup();
    server.ambiguous = true;
    expect((await engine.apply(plan.id)).status).toBe('unknown_completion');
    expect((await engine.apply(plan.id)).status).toBe('unknown_completion');
    expect(server.mutations).toBe(1);
    expect(server.deletes).toBe(0);
  });
  it('records exact partial native failure without passing verification and restores after restart', async () => {
    const { engine, plan } = await setup();
    server.partial = true;
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('partial_failure');
    expect(task.error).toContain(
      'READBACK_MISMATCH: Copied clip differs from the approved source.',
    );
    expect(task.receipts[0]!.hostError).toEqual(server.partialError);
    expect(task.receipts).toHaveLength(1);
    expect(task.receipts[0]!.completion).toBe('partial');
    expect(task.receipts[0]!.fingerprint).not.toBe(
      fingerprint(plan.operations[0]!.type === 'add_clip' ? plan.operations[0]!.clip : null),
    );
    expect(task.verification).toBeUndefined();
    expect(server.mutations).toBe(1);
    await expect(engine.apply(plan.id)).rejects.toThrow('partially');
    expect((await engine.stop(task.id)).status).toBe('partial_failure');
    await expect(engine.apply(plan.id)).rejects.toThrow('partially');
    const restarted = new Engine(adapter(), engineJournal);
    await restarted.init();
    expect((await restarted.snapshot()).tasks[0]!.status).toBe('partial_failure');
    expect((await restarted.snapshot()).tasks[0]!.error).toBe(task.error);
    expect((await restarted.restore(task.id)).status).toBe('restored');
    expect(server.clips).toEqual([server.source()]);
    expect(server.deletes).toBe(1);
  });
  it('retains an uncertain native return cause through restoration', async () => {
    const { engine, plan } = await setup();
    server.partial = true;
    server.partialError = {
      code: 'NATIVE_RETURN_UNCERTAIN',
      message: 'Live raised after creating the copy.',
    };
    const task = await engine.apply(plan.id);
    expect(task.status).toBe('partial_failure');
    expect(task.error).toContain('NATIVE_RETURN_UNCERTAIN: Live raised after creating the copy.');
    expect(task.error).toContain('No later operation ran.');
    expect((await engine.restore(task.id)).status).toBe('restored');
    expect((await engine.snapshot()).tasks[0]!.receipts[0]!.hostError).toEqual(server.partialError);
  });
  it.each([
    undefined,
    { code: 42 },
    { code: 'X'.repeat(81), message: 'Too long' },
    { code: 'READBACK_MISMATCH', message: 'X'.repeat(1001) },
  ])(
    'keeps recovery available with a missing or malformed optional bridge diagnostic (%j)',
    async (diagnostic) => {
      const { engine, plan } = await setup();
      server.partial = true;
      server.partialError = diagnostic;
      const task = await engine.apply(plan.id);
      expect(task.status).toBe('partial_failure');
      expect(task.receipts[0]!.hostError).toBeUndefined();
      expect(task.error).toContain('The native result did not complete');
      expect(task.error).not.toContain('undefined');
      expect((await engine.restore(task.id)).status).toBe('restored');
    },
  );
  it('keeps a partial result without revision uncertain until fresh host reconciliation qualifies it', async () => {
    const { engine, plan } = await setup();
    server.partial = true;
    const invoke = server.call.bind(server);
    let qualify = false;
    server.call = async (method, params) => {
      const result = (await invoke(method, params)) as Record<string, unknown>;
      if (!qualify && result.status === 'partial') {
        delete result.observedRevision;
        delete result.revision;
      }
      return result;
    };
    expect((await engine.apply(plan.id)).status).toBe('unknown_completion');
    expect(server.mutations).toBe(1);
    expect(server.deletes).toBe(0);
    qualify = true;
    const restarted = new Engine(adapter(), engineJournal);
    await restarted.init();
    const recovered = (await restarted.snapshot()).tasks[0]!;
    expect(recovered.status).toBe('partial_failure');
    expect(recovered.receipts[0]!.completion).toBe('partial');
    expect(server.mutations).toBe(1);
    expect((await restarted.restore(recovered.id)).status).toBe('restored');
  });
  it('reconciles lost partial response on restart into a recoverable failure, without replay', async () => {
    const { engine, plan } = await setup();
    server.partial = true;
    server.loseApplyResponse = true;
    expect((await engine.apply(plan.id)).status).toBe('unknown_completion');
    server.statusUnavailable = false;
    server.loseApplyResponse = false;
    const restarted = new Engine(adapter(), engineJournal);
    await restarted.init();
    const recovered = (await restarted.snapshot()).tasks[0]!;
    expect(recovered.status).toBe('partial_failure');
    expect(recovered.error).toContain('READBACK_MISMATCH');
    expect(recovered.receipts[0]!.hostError).toEqual(server.partialError);
    expect(server.mutations).toBe(1);
    expect((await restarted.restore(recovered.id)).status).toBe('restored');
  });
  it('invalidates an earlier native audition when exposed master or return context changes', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    await engine.markAuditioned(task.id);
    const before = server.observe.bind(server);
    server.observe = () => ({
      ...before(),
      protectionFingerprint: hash('human changed master device'),
    });
    await expect(engine.keep(task.id)).rejects.toThrow('source changed');
    expect(server.deletes).toBe(0);
  });
  it('detects a source native marker change after application before producer acceptance', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    server.clips[0]!.end_marker += 1;
    await expect(engine.markAuditioned(task.id)).rejects.toThrow('source changed');
  });
  it('preserves later unrelated human material during targeted restoration', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    const human = server.source();
    human.clipId = 'human_clip';
    human.nativePointer = 'human';
    human.start_time = 100;
    human.end_time = 108;
    server.clips.push(human);
    expect((await engine.restore(task.id)).status).toBe('restored');
    expect(server.clips.map((clip) => clip.clipId)).toEqual(['clip_source', 'human_clip']);
  });
  it('preserves a changed owned object and prevents its previous acceptance', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    server.clips[1]!.notes[0]!.velocity = 12;
    expect((await engine.restore(task.id)).status).toBe('recovery_conflict');
    expect(server.deletes).toBe(0);
    await expect(engine.markAuditioned(task.id)).rejects.toThrow();
  });
  it('detects an opaque edit event even if exposed note values return to baseline', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    server.humanChanged.add(server.clips[1]!.clipId);
    expect((await engine.restore(task.id)).status).toBe('recovery_conflict');
    expect(server.deletes).toBe(0);
  });
  it('rejects stale source state before creating a scoped grant', async () => {
    const { engine, plan } = await setup();
    server.clips[0]!.notes[0]!.velocity = 45;
    expect((await engine.apply(plan.id)).status).toBe('failed');
    expect(server.grants).toHaveLength(0);
    expect(server.mutations).toBe(0);
  });
  it('does not flatten unsupported saved expression to make planning pass', async () => {
    server.supported = false;
    const { plan } = await setup();
    expect(plan.status).toBe('unsupported_capability');
    expect(plan.operations).toHaveLength(0);
  });
  it('loses write and restore association on a changed Live connection', async () => {
    const { engine, plan } = await setup();
    const task = await engine.apply(plan.id);
    server.connectionId = 'other_live';
    expect((await engine.restore(task.id)).status).toBe('recovery_conflict');
    expect(server.deletes).toBe(0);
    expect((await adapter().operationStatus(plan.operations[0]!.id)).status).toBe('unknown');
  });
  it('refuses new scope if the saved working-copy baseline changed', async () => {
    const { engine, plan } = await setup();
    await writeFile(server.savedPath, 'Different saved set');
    expect((await engine.apply(plan.id)).status).toBe('failed');
    expect(server.grants).toHaveLength(0);
  });
  it('does not recover a missing adapter mapping by matching clip names', async () => {
    const { engine, plan } = await setup();
    await engine.apply(plan.id);
    journal.state = null;
    expect(await adapter().operationStatus(plan.operations[0]!.id)).toEqual({ status: 'unknown' });
    expect(server.deletes).toBe(0);
  });
  it('uses supported Live transport without recording a producer verdict', async () => {
    const { host, engine, plan } = await setup();
    await engine.apply(plan.id);
    expect((await host.playback('start', plan.taskId, intent.destination)).playing).toBe(true);
    expect((await host.playback('stop', plan.taskId)).playing).toBe(false);
    expect((await engine.snapshot()).tasks[0]!.producerVerdict).toBe('pending');
  });
  it('preserves pending Live startup separately from actual transport playback', async () => {
    const { host, engine, plan } = await setup();
    await engine.apply(plan.id);
    server.playbackState = { playing: false, starting: true, transportPlaying: false };
    expect(await host.playback('start', plan.taskId, intent.destination)).toMatchObject({
      playing: false,
      starting: true,
      transportPlaying: false,
      completed: false,
    });
    server.playbackState = { playing: true, starting: false, transportPlaying: true };
    expect(await host.playback('status', plan.taskId)).toMatchObject({
      playing: true,
      starting: false,
      transportPlaying: true,
      completed: false,
    });
    server.playbackState = { starting: 'true', transportPlaying: false };
    await expect(host.playback('status', plan.taskId)).rejects.toThrow();
    expect((await engine.snapshot()).tasks[0]!.producerVerdict).toBe('pending');
  });
  it('writes a private durable exact-scope grant, separate from connection credentials', async () => {
    const { engine, plan } = await setup();
    await engine.apply(plan.id);
    const grant = server.grants[0]!;
    const target = join(directory, 'grants');
    await writeNativeGrant(grant, target);
    expect(JSON.parse(await readFile(join(target, `${grant.grantId}.json`), 'utf8'))).toEqual(
      grant,
    );
    await verifyNativeCopy({ savedPath: server.savedPath, baselineSha256 });
    expect(fingerprint(grant)).not.toContain('token');
  });
  describe('pre-Apply source preview on the actual Live transport', () => {
    const range = { start: 0, end: 8 };
    it('refuses to start when the copy is not authorized, before any bridge audition call', async () => {
      const host = new NativeHostAdapter({
        journal,
        transport: server,
        authorizeSession: async () => {
          throw new Error('Unregistered verified copy');
        },
      });
      await expect(host.previewPlayback('start', range)).rejects.toThrow('Unregistered');
      expect(server.sourceAuditions).toHaveLength(0);
      expect(server.mutations).toBe(0);
    });
    it('refuses to start while the human transport is playing or recording', async () => {
      const observe = server.observe.bind(server);
      for (const transport of [
        { playing: true, recording: false },
        { playing: false, recording: true },
      ]) {
        server.observe = () => ({ ...observe(), transport });
        await expect(adapter().previewPlayback('start', range)).rejects.toThrow('stopped');
      }
      expect(server.sourceAuditions).toHaveLength(0);
    });
    it('refuses ranges beyond 256 beats, inverted, negative or non-finite ranges', async () => {
      const host = adapter();
      for (const invalid of [
        { start: 0, end: 257 },
        { start: 8, end: 4 },
        { start: 4, end: 4 },
        { start: -1, end: 4 },
        { start: 0, end: Number.NaN },
        { start: 999_990, end: 1_000_100 },
        undefined,
      ])
        await expect(host.previewPlayback('start', invalid)).rejects.toThrow('range is invalid');
      expect(server.sourceAuditions).toHaveLength(0);
    });
    it('rejects source-preview answers without transport ownership state or with a misreported human change', async () => {
      const host = adapter();
      await host.previewPlayback('start', range);
      const invoke = server.call.bind(server);
      type Method = Parameters<typeof invoke>[0];
      server.call = async (method: Method, params: Record<string, unknown>) => {
        const value = (await invoke(method, params)) as Record<string, unknown>;
        if (method === 'native_passage_playback_status') delete value.transportRestore;
        return value;
      };
      await expect(host.previewPlayback('status')).rejects.toThrow('transport ownership state');
      server.call = async (method: Method, params: Record<string, unknown>) => {
        const value = (await invoke(method, params)) as Record<string, unknown>;
        if (method === 'native_passage_playback_status')
          Object.assign(value, {
            transportRestore: {
              loop: 'restored',
              cursor: 'human_changed',
              loopBrace: 'unchanged',
              baselineCursorBeat: 0,
              baselineLoopEnabled: true,
            },
            humanTransportChange: false,
          });
        return value;
      };
      await expect(host.previewPlayback('status')).rejects.toThrow('misreports human transport');
      server.call = invoke;
      const stopped = await host.previewPlayback('stop');
      expect(stopped.transportRestore?.loop).toBe('unavailable');
    });
    it('starts with a derived scope id and reuses it for status and stop', async () => {
      const host = adapter();
      const started = await host.previewPlayback('start', range);
      expect(started.kind).toBe('source-preview');
      expect(started.playing).toBe(true);
      expect(started.taskId).toMatch(/^source_[a-f0-9]{32}$/);
      expect(started.transportRestore).toMatchObject({ loop: 'pending', cursor: 'pending' });
      expect(server.sourceAuditions).toEqual([
        { scopeId: started.taskId, sessionId: server.sessionId, startBeat: 0, endBeat: 8 },
      ]);
      expect((await host.previewPlayback('status')).taskId).toBe(started.taskId);
      const stopped = await host.previewPlayback('stop');
      expect(stopped.taskId).toBe(started.taskId);
      expect(stopped.playing).toBe(false);
      expect(server.grants).toHaveLength(0);
      expect(server.mutations).toBe(0);
    });
    it('keeps the earlier scope when a second start is refused, so stop still targets the running preview', async () => {
      const host = adapter();
      const first = await host.previewPlayback('start', range);
      const invoke = server.call.bind(server);
      const stops: unknown[] = [];
      server.call = async (method, params) => {
        if (method === 'native_passage_source_audition')
          throw new BridgeClientError(
            'AUDITION_ACTIVE',
            'The bridge rejected this request. No automatic retry was performed.',
          );
        if (method === 'native_passage_stop') stops.push(params.taskId);
        return invoke(method, params);
      };
      await expect(host.previewPlayback('start', { start: 8, end: 16 })).rejects.toMatchObject({
        code: 'AUDITION_ACTIVE',
      });
      expect((await host.previewPlayback('status')).taskId).toBe(first.taskId);
      expect((await host.previewPlayback('stop')).taskId).toBe(first.taskId);
      expect(stops).toEqual([first.taskId]);
      expect(server.sourceAuditions).toHaveLength(1);
    });
    it('does not adopt a refused first start; stop and status stay benign without a bridge call', async () => {
      const host = adapter();
      const invoke = server.call.bind(server);
      let transportCalls = 0;
      server.call = async (method, params) => {
        if (method === 'native_passage_source_audition')
          throw new BridgeClientError(
            'AUDITION_ACTIVE',
            'The bridge rejected this request. No automatic retry was performed.',
          );
        if (method === 'native_passage_stop' || method === 'native_passage_playback_status')
          transportCalls++;
        return invoke(method, params);
      };
      await expect(host.previewPlayback('start', range)).rejects.toMatchObject({
        code: 'AUDITION_ACTIVE',
      });
      expect((await host.previewPlayback('stop')).taskId).toBe('none');
      expect((await host.previewPlayback('status')).taskId).toBe('none');
      expect(transportCalls).toBe(0);
    });
    it('keeps a timed-out first start stoppable, but never lets a timed-out second start replace the earlier scope', async () => {
      const host = adapter();
      const invoke = server.call.bind(server);
      let timeOut = true;
      const stops: unknown[] = [];
      server.call = async (method, params) => {
        if (method === 'native_passage_source_audition' && timeOut)
          throw new BridgeClientError('TIMEOUT', 'The Live operation response timed out.');
        if (method === 'native_passage_stop') stops.push(params.taskId);
        return invoke(method, params);
      };
      await expect(host.previewPlayback('start', range)).rejects.toMatchObject({ code: 'TIMEOUT' });
      const unknownScope = `source_${createHash('sha256')
        .update(`${server.sessionId}:0:8`)
        .digest('hex')
        .slice(0, 32)}`;
      expect((await host.previewPlayback('stop')).taskId).toBe(unknownScope);
      timeOut = false;
      const second = await host.previewPlayback('start', { start: 8, end: 16 });
      timeOut = true;
      await expect(host.previewPlayback('start', { start: 16, end: 24 })).rejects.toMatchObject({
        code: 'TIMEOUT',
      });
      expect((await host.previewPlayback('stop')).taskId).toBe(second.taskId);
      expect(stops).toEqual([unknownScope, second.taskId]);
    });
    it('answers stop and status benignly without a bridge call when nothing was started', async () => {
      let calls = 0;
      const invoke = server.call.bind(server);
      server.call = async (method, params) => {
        calls++;
        return invoke(method, params);
      };
      const host = adapter();
      for (const action of ['stop', 'status'] as const)
        expect(await host.previewPlayback(action)).toEqual({
          connectionId: 'none',
          sessionId: 'none',
          taskId: 'none',
          kind: 'source-preview',
          playing: false,
          completed: false,
          message: 'No source playback has been started by this app.',
        });
      expect(calls).toBe(0);
    });
    it('rejects identity, range and kind mismatches from the bridge', async () => {
      const host = adapter();
      for (const state of [
        { sessionId: 'other_session' },
        { connectionId: 'other_live' },
        { taskId: 'source_0000' },
        { range: { start: 0, end: 4, unit: 'beats' } },
        { kind: 'task-audition' },
      ]) {
        server.playbackState = state;
        await expect(host.previewPlayback('start', range)).rejects.toThrow();
      }
    });
    it('rejects an invalid transportRestore value', async () => {
      const host = adapter();
      server.playbackState = {
        transportRestore: {
          loop: 'maybe',
          cursor: 'pending',
          loopBrace: 'unchanged',
          baselineCursorBeat: 0,
          baselineLoopEnabled: false,
        },
      };
      await expect(host.previewPlayback('start', range)).rejects.toThrow();
      server.playbackState = {
        transportRestore: {
          loop: 'pending',
          cursor: 'pending',
          loopBrace: 'unchanged',
          baselineCursorBeat: Number.POSITIVE_INFINITY,
          baselineLoopEnabled: false,
        },
      };
      await expect(host.previewPlayback('start', range)).rejects.toThrow();
    });
    it('passes a completed status with a restored cursor through unchanged', async () => {
      const host = adapter();
      const started = await host.previewPlayback('start', range);
      server.playbackState = {
        kind: 'source-preview',
        playing: false,
        completed: true,
        range: { start: 0, end: 8, unit: 'beats' },
        transportRestore: {
          loop: 'restored',
          cursor: 'restored',
          loopBrace: 'unchanged',
          baselineCursorBeat: 16,
          baselineLoopEnabled: true,
        },
        humanTransportChange: false,
      };
      const status = await host.previewPlayback('status');
      expect(status).toMatchObject({
        taskId: started.taskId,
        kind: 'source-preview',
        completed: true,
        transportRestore: { cursor: 'restored', loop: 'restored', baselineCursorBeat: 16 },
        humanTransportChange: false,
      });
      server.playbackState = { completed: true };
      await expect(host.previewPlayback('status')).rejects.toThrow('range');
    });
    it('does not let a preview scope satisfy task playback authorization', async () => {
      const host = adapter();
      const started = await host.previewPlayback('start', range);
      await expect(host.playback('status', started.taskId)).rejects.toThrow('scoped task');
    });
  });
  describe('observed selection context', () => {
    it('projects selection and device classes without fingerprint influence', async () => {
      const { engine, plan } = await setup();
      const host = adapter();
      const before = await host.read();
      expect(before.native?.selection).toEqual({
        selectedTrackId: 'track_midi',
        loopStartBeat: 0,
        loopLengthBeats: 8,
        kind: 'loop-brace-not-verified-time-selection',
      });
      expect(before.native?.deviceClasses).toEqual({ track_midi: ['Operator'] });
      const fullObserve = server.observe.bind(server);
      server.observe = () => {
        const value = fullObserve();
        value.tracks[0]!.devicesTruncated = true;
        return value;
      };
      // A truncated device list is never presented as complete: the track has no entry at all.
      expect((await adapter().read()).native?.deviceClasses).toEqual({});
      server.observe = fullObserve;
      const observe = server.observe.bind(server);
      server.observe = () => ({
        ...observe(),
        selection: {
          selectedTrackId: null,
          loopStartBeat: 32,
          loopLengthBeats: 4,
          kind: 'loop-brace-not-verified-time-selection',
        },
      });
      const after = await host.read();
      expect(after.native?.selection?.loopStartBeat).toBe(32);
      expect(sourceFingerprint(after, intent.source, intent.trackIds)).toBe(
        sourceFingerprint(before, intent.source, intent.trackIds),
      );
      expect(protectedFingerprint(after)).toBe(protectedFingerprint(before));
      expect(candidateContextFingerprint(after, intent.destination, intent.trackIds)).toBe(
        candidateContextFingerprint(before, intent.destination, intent.trackIds),
      );
      expect(plan.sourceFingerprint).toBe(sourceFingerprint(after, intent.source, intent.trackIds));
      expect((await engine.apply(plan.id)).status).toBe('verified');
      expect(server.mutations).toBe(2);
    });
    it('bounds device class projection', async () => {
      const observe = server.observe.bind(server);
      server.observe = () => {
        const observation = observe();
        observation.tracks[0]!.devices = [{ name: 'Long', className: 'x'.repeat(256) }];
        return observation;
      };
      const session = await adapter().read();
      expect(session.native?.deviceClasses?.track_midi).toEqual(['x'.repeat(256)]);
    });
  });
  describe('read-only selection API introspection', () => {
    it('returns unverified time selection support without invoking anything', async () => {
      let mutations = 0;
      const invoke = server.call.bind(server);
      server.call = async (method, params) => {
        if (method !== 'inspect_selection_api') mutations++;
        return invoke(method, params);
      };
      const support = await adapter().selectionSupport();
      expect(support.timeSelection.verified).toBe(false);
      expect(support.timeSelection.candidatesPresent).toEqual([]);
      expect(support.loopBrace.loopLengthBeats).toBe(8);
      expect(support.selectedTrack).toEqual({ id: 'track_midi', name: 'Keys' });
      expect(support.songMembers.start_playing).toEqual({
        present: true,
        callable: true,
        type: 'method',
      });
      expect(mutations).toBe(0);
      expect(server.grants).toHaveLength(0);
    });
    it('rejects a selection answer from a different session when the caller names one', async () => {
      await expect(
        adapter().selectionSupport({ connectionId: server.connectionId, sessionId: 'other' }),
      ).rejects.toThrow(/session/i);
      const same = await adapter().selectionSupport({
        connectionId: server.connectionId,
        sessionId: server.sessionId,
      });
      expect(same.sessionId).toBe(server.sessionId);
    });
    it('rejects claimed verification and oversized member listings', async () => {
      const fixture = server.selectionFixture();
      for (const invalid of [
        { timeSelection: { ...(fixture.timeSelection as object), verified: true } },
        { songPublicNames: Array.from({ length: 257 }, (_, i) => `name_${i}`) },
        { songViewPublicNames: ['y'.repeat(81)] },
        {
          songMembers: Object.fromEntries(
            Array.from({ length: 65 }, (_, i) => [
              `member_${i}`,
              { present: true, callable: false, type: 'float' },
            ]),
          ),
        },
        { coverage: 'c'.repeat(4001) },
        { selectedTrack: { id: 'track_midi' } },
      ]) {
        server.selectionSupport = { ...fixture, ...invalid };
        await expect(adapter().selectionSupport()).rejects.toThrow('schema validation');
      }
    });
  });
});
