import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import type {
  ApplyContext,
  Clip,
  HostAdapter,
  Operation,
  OperationReceipt,
  OperationStatus,
  Plan,
  Role,
  Session,
} from '../../contracts';
import { inferRole } from '../../engine/material';
import { copy, fingerprint, HostOperationError } from '../../engine/utils';
import { validateClip, validateSession } from '../../engine/validation';
import { BridgeClientError, callBridge, type NativeBridgeMethod } from '../client';
import { verifyNativeCopy, writeNativeGrant } from './grants';
import type {
  NativeAdapterOptions,
  NativeAdapterState,
  NativeGrant,
  NativeMapping,
  NativeObservation,
  NativePlaybackResult,
  NativeReadback,
  NativeResult,
  NativeSelectionSupport,
} from './types';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const finite = z.number().finite();
const nativeReadbackSchema = z
  .object({
    clipId: id,
    nativePointer: z.string().min(1).max(100),
    name: z.string().max(1000),
    start_time: finite,
    end_time: finite,
    start_marker: finite,
    end_marker: finite,
    loop_start: finite,
    loop_end: finite,
    looping: z.boolean(),
    muted: z.boolean(),
    is_midi_clip: z.boolean(),
    is_arrangement_clip: z.boolean(),
    has_envelopes: z.boolean(),
    has_groove: z.boolean(),
    notes: z
      .array(
        z.object({
          noteId: id,
          pitch: finite,
          start_time: finite,
          duration: finite,
          velocity: finite,
          mute: z.boolean(),
          probability: finite,
          velocity_deviation: finite,
          release_velocity: finite,
        }),
      )
      .max(32768),
    grooveContext: z.unknown(),
    grooveAssociation: z.unknown(),
    sample: z.object({ sha256: hash, name: z.string().max(256) }).optional(),
    audio: z
      .object({
        warping: z.boolean(),
        warp_mode: finite,
        gain: finite,
        pitch_coarse: finite,
        pitch_fine: finite,
        sample_length: finite.nullable(),
        warp_markers: z.array(z.object({ beat_time: finite, sample_time: finite })).max(4096),
      })
      .optional(),
  })
  .passthrough()
  .refine((value) => value.is_midi_clip || (value.sample && value.audio), {
    message: 'Audio readback requires sample identity and audio semantics.',
  });
const observedClip = z
  .object({
    id,
    name: z.string().max(1000),
    startBeat: finite.nullable(),
    endBeat: finite.nullable(),
    loopStartBeat: finite.nullable(),
    loopEndBeat: finite.nullable(),
    startMarkerBeat: finite.nullable(),
    looping: z.boolean().nullable(),
    muted: z.boolean().nullable(),
    isMidiClip: z.boolean().nullable(),
    nativeReadback: nativeReadbackSchema.nullable().optional(),
    nativeFingerprint: hash.nullable().optional(),
    sourceSupport: z
      .object({ supported: z.boolean(), reasons: z.array(z.string().max(500)).max(64) })
      .optional(),
    duplicationSupported: z.boolean().optional(),
    unsupportedSemantics: z.array(z.string().max(500)).max(64).optional(),
    observedEditEvent: z.boolean().optional(),
    humanChanged: z.boolean().optional(),
  })
  .passthrough();
const observationSchema = z
  .object({
    connectionId: id,
    sessionId: id,
    observedRevision: hash,
    identity: z.object({ savedPath: z.string().max(4096).nullable() }).passthrough(),
    tempo: finite,
    tempoChanges: z.boolean().optional(),
    timeSignature: z.object({ numerator: finite, denominator: finite }),
    transport: z.object({ playing: z.boolean(), recording: z.boolean() }).passthrough(),
    selection: z
      .object({
        selectedTrackId: id.nullable(),
        loopStartBeat: finite.nullable(),
        loopLengthBeats: finite.nullable(),
      })
      .passthrough(),
    tracks: z
      .array(
        z
          .object({
            id,
            index: z.number().int(),
            name: z.string().max(1000),
            muted: z.boolean(),
            clips: z.array(observedClip).max(1024),
            arrangementReadable: z.boolean(),
            devicesTruncated: z.boolean(),
            devices: z
              .array(z.object({ name: z.string().max(1000), className: z.string().max(256) }))
              .max(128),
            nativeTrackFingerprint: hash.optional(),
          })
          .passthrough(),
      )
      .max(128),
    truncated: z.boolean(),
    coverage: z.string().max(4000),
    protectionFingerprint: hash.optional(),
    nativeProtection: z
      .object({ fingerprint: hash, coverage: z.string().max(4000) })
      .passthrough()
      .optional(),
    limitations: z.array(z.string().max(1000)).max(64).optional(),
    audioEditing: z.boolean().optional(),
  })
  .passthrough();
/** Loosely read display-only context the bridge attaches to each track. Never part of fingerprints. */
const trackHintSchema = z
  .object({
    is_foldable: z.boolean().nullable().optional(),
    output_routing_type: z
      .object({ displayName: z.string().max(256).nullable() })
      .nullable()
      .optional(),
    input_routing_type: z
      .object({ displayName: z.string().max(256).nullable() })
      .nullable()
      .optional(),
  })
  .passthrough();
const hostErrorSchema = z.object({
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(1000),
});
const resultSchema = z
  .object({
    connectionId: id,
    sessionId: id,
    operationId: id,
    taskId: id.optional(),
    status: z.enum([
      'applied',
      'restored',
      'not_found',
      'partial',
      'unknown_completion',
      'conflict',
    ]),
    readback: nativeReadbackSchema.optional(),
    fingerprint: hash.optional(),
    observedRevision: hash.optional(),
    revision: hash.optional(),
    appliedAt: z.union([finite, z.string().max(100)]).optional(),
    humanChanged: z.boolean().optional(),
  })
  .passthrough();
const meterSchema = z.object({
  output_meter_level: finite.min(0).max(32).optional(),
  output_meter_left: finite.min(0).max(32).optional(),
  output_meter_right: finite.min(0).max(32).optional(),
});
/** Bridge-reported outcome of the transport state TRAX changed for one bounded audition. */
const transportRestoreSchema = z.object({
  loop: z.enum(['restored', 'unchanged', 'human_changed', 'pending', 'unavailable']),
  cursor: z.enum(['restored', 'human_changed', 'pending', 'unavailable']),
  loopBrace: z.enum(['unchanged', 'human_changed', 'unavailable']),
  baselineCursorBeat: finite.nullable(),
  baselineLoopEnabled: z.boolean().nullable(),
});
/** Shared by task auditions and pre-Apply source previews; only the range bound differs. */
const playbackResultSchema = (maxBeats: number) =>
  z.object({
    connectionId: id,
    sessionId: id,
    taskId: id,
    kind: z.enum(['task-audition', 'source-preview']).optional(),
    playing: z.boolean(),
    starting: z.boolean().optional(),
    transportPlaying: z.boolean().optional(),
    completed: z.boolean(),
    range: z
      .object({ start: finite.min(0), end: finite.max(1_000_000), unit: z.literal('beats') })
      .refine((value) => value.end > value.start && value.end - value.start <= maxBeats)
      .optional(),
    message: z.string().max(500).optional(),
    route: z.literal('actual-live-transport').optional(),
    nativeAudioCapture: z.literal(false).optional(),
    producerAcceptance: z.literal('pending').optional(),
    transportRestore: transportRestoreSchema.optional(),
    humanTransportChange: z.boolean().optional(),
    outputMeters: z
      .object({
        master: meterSchema,
        selectedTracks: z.array(z.object({ trackId: id, meters: meterSchema })).max(128),
        maximumObserved: finite.min(0).max(32),
        observedAt: finite.min(0),
        evidence: z.string().max(1000),
      })
      .optional(),
  });
const memberName = z.string().max(80);
const publicNames = z.array(memberName).max(256);
const selectionMemberSchema = z.object({
  present: z.boolean(),
  callable: z.boolean(),
  type: z.string().max(200).nullable(),
});
const selectionMembers = z
  .record(memberName, selectionMemberSchema)
  .refine((value) => Object.keys(value).length <= 64);
/** Read-only host introspection. Presence is never semantic verification, so verified is fixed false. */
const selectionSupportSchema = z.object({
  connectionId: id,
  sessionId: id,
  hostVersion: z.string().max(4000),
  coverage: z.string().max(4000),
  timeSelection: z.object({
    verified: z.literal(false),
    reason: z.string().max(4000),
    candidatesPresent: publicNames,
  }),
  loopBrace: z.object({
    readable: z.boolean(),
    loopEnabled: z.boolean().nullable(),
    loopStartBeat: finite.nullable(),
    loopLengthBeats: finite.nullable(),
  }),
  selectedTrack: z.object({ id, name: z.string().max(1000) }).nullable(),
  songViewMembers: selectionMembers,
  songMembers: selectionMembers,
  songViewPublicNames: publicNames,
  songPublicNames: publicNames,
});
const SOURCE_PREVIEW_MAX_BEATS = 256;
const roles = new Set<Role>([
  'kick',
  'bass',
  'lead',
  'hats',
  'percussion',
  'pad',
  'fx',
  'vocal',
  'unknown',
]);
function fail(message: string): never {
  throw new HostOperationError('rejected', message);
}
function unknown(message: string): never {
  throw new HostOperationError('unknown_completion', message);
}
const roleKey = (observation: Pick<NativeObservation, 'connectionId' | 'sessionId'>) =>
  `${observation.connectionId}/${observation.sessionId}`;
const noteValues = (note: Clip['notes'][number]) => {
  const value = { ...note };
  delete (value as Partial<typeof value>).id;
  return value;
};
/**
 * Unwarped audio clips keep their markers in sample time; Live re-derives a duplicate's beat
 * values from float32 storage, so loop and marker positions can differ from the source by about
 * 1e-7 beats (observed on Live 12.4.6: loop_end 0.45122449 became 0.45122443). Within this
 * tolerance, far below one sample, the readback is the approved clip and is shown as such; the
 * native fingerprint of the actual readback still fences later changes exactly.
 */
const AUDIO_TIMING_TOLERANCE = 1e-6;
const close = (a: number, b: number) =>
  Math.abs(a - b) <= AUDIO_TIMING_TOLERANCE * Math.max(1, Math.abs(a), Math.abs(b));
function audioTimingMatches(actual: Clip, approved: Clip): boolean {
  if (actual.kind !== 'audio' || approved.kind !== 'audio' || !actual.audio || !approved.audio)
    return false;
  const markers = actual.audio.markers,
    expected = approved.audio.markers;
  return (
    close(actual.duration, approved.duration) &&
    close(actual.startOffset, approved.startOffset) &&
    close(actual.loop.start, approved.loop.start) &&
    close(actual.loop.end, approved.loop.end) &&
    markers.length === expected.length &&
    markers.every(
      (marker, index) =>
        close(marker.beat, expected[index]!.beat) && close(marker.sample, expected[index]!.sample),
    )
  );
}
/** The approved clip's timing values when the readback matches them within tolerance. */
function snapAudioTiming(actual: Clip, approved: Clip): Clip {
  if (!audioTimingMatches(actual, approved)) return actual;
  return {
    ...actual,
    duration: approved.duration,
    startOffset: approved.startOffset,
    loop: { ...actual.loop, start: approved.loop.start, end: approved.loop.end },
    audio: { ...actual.audio!, markers: approved.audio!.markers.map((marker) => ({ ...marker })) },
  };
}

/** Production bridge adapter. Persistence and native observation, never synthetic audio or clips. */
export class NativeHostAdapter implements HostAdapter {
  private state: NativeAdapterState = { version: 1, mappings: [], scopes: [], roles: {} };
  private initialized?: Promise<void>;
  private writes = Promise.resolve();
  private observationGeneration = 0;
  private observationFlight?: { generation: number; promise: Promise<NativeObservation> };
  private mutationBarrier?: Promise<void>;
  /**
   * The picture between two serial operations of one task: the last complete observation with
   * the results this adapter accepted since applied to it (a clip added or removed, the revision
   * the bridge reported for that state). It never outlives the next complete observation, any
   * other mutation, or a result that was not accepted, and it is only served through
   * readBetweenOperations(); read() always observes.
   */
  private between?: { observation: NativeObservation; results: number; generation: number };
  /**
   * Pre-Apply source preview ownership, memory only. A desktop restart intentionally loses it;
   * the bridge bounds the audition itself.
   */
  private previewScope?: {
    scopeId: string;
    connectionId: string;
    sessionId: string;
    range: { start: number; end: number };
  };
  constructor(private readonly options: NativeAdapterOptions) {}

  private async init(): Promise<void> {
    this.initialized ??= (async () => {
      const saved = await this.options.journal.load();
      if (!saved) return;
      if (
        saved.version !== 1 ||
        !Array.isArray(saved.mappings) ||
        !Array.isArray(saved.scopes) ||
        saved.mappings.length > 10000 ||
        saved.scopes.length > 1000 ||
        !saved.roles ||
        typeof saved.roles !== 'object'
      )
        throw new Error('Native receipt storage is invalid. It has not been reset.');
      const ids = new Set<string>();
      for (const mapping of saved.mappings) {
        if (
          !mapping.operation ||
          mapping.operation.type !== 'add_clip' ||
          ids.has(mapping.operation.id) ||
          !['pending', 'applied', 'partial', 'restored'].includes(mapping.state) ||
          !mapping.connectionId ||
          !mapping.sessionId ||
          !mapping.grantId
        )
          throw new Error('Native receipt ownership is invalid. It has not been reset.');
        validateClip(mapping.operation.clip);
        ids.add(mapping.operation.id);
        if (
          mapping.receipt &&
          (mapping.receipt.operationId !== mapping.operation.id ||
            mapping.receipt.taskId !== mapping.operation.taskId ||
            mapping.receipt.objectId !== mapping.operation.clip.id)
        )
          throw new Error('Native receipt mapping is inconsistent.');
      }
      this.state = copy(saved);
    })();
    await this.initialized;
  }
  private async persist(): Promise<void> {
    const state = copy(this.state);
    const saving = this.writes.then(() => this.options.journal.save(state));
    this.writes = saving.catch(() => undefined);
    await saving;
  }
  private async call(
    method: NativeBridgeMethod | 'inspect_selection_api',
    params: Record<string, unknown>,
    context?: Pick<ApplyContext, 'connectionId' | 'sessionId'>,
  ): Promise<unknown> {
    const options = {
      ...this.options.clientOptions,
      ...(context
        ? { expectedConnectionId: context.connectionId, expectedSessionId: context.sessionId }
        : {}),
    };
    const invoke = () =>
      this.options.transport
        ? this.options.transport.call(method, params, options)
        : callBridge(method, options, params);
    // Transport requests change state the between-operations picture does not model.
    if (
      ['native_passage_audition', 'native_passage_source_audition', 'native_passage_stop'].includes(
        method,
      )
    )
      this.between = undefined;
    return [
      'native_passage_apply',
      'native_passage_restore',
      'native_passage_audition',
      'native_passage_source_audition',
      'native_passage_stop',
    ].includes(method)
      ? this.withMutation(invoke)
      : invoke();
  }
  private async withMutation<T>(invoke: () => Promise<T>): Promise<T> {
    if (this.mutationBarrier)
      return fail(
        'Another native mutation is active. Wait for its known result before continuing.',
      );
    const pendingRead = this.observationFlight;
    let release!: () => void;
    this.mutationBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.observationGeneration++;
    this.observationFlight = undefined;
    try {
      // Drain a read already sent to Live instead of queuing a write and more reads behind it.
      // The native write still validates its own fresh revision and exact scoped source.
      await pendingRead?.promise.catch(() => undefined);
      return await invoke();
    } finally {
      this.observationGeneration++;
      this.observationFlight = undefined;
      this.mutationBarrier = undefined;
      release();
    }
  }
  async readObservation(): Promise<NativeObservation> {
    await this.init();
    for (;;) {
      await this.mutationBarrier;
      if (this.mutationBarrier) continue;
      const generation = this.observationGeneration;
      let flight = this.observationFlight;
      if (!flight || flight.generation !== generation) {
        flight = { generation, promise: this.observeNative() };
        this.observationFlight = flight;
        const started = flight;
        // Share only active requests. A completed observation is never a freshness cache.
        void started.promise
          .finally(() => {
            if (this.observationFlight === started) this.observationFlight = undefined;
          })
          .catch(() => undefined);
      }
      try {
        const observation = await flight.promise;
        if (generation !== this.observationGeneration) continue;
        this.between = { observation: copy(observation), results: 0, generation };
        return copy(observation);
      } catch (error) {
        if (generation !== this.observationGeneration) continue;
        throw error;
      }
    }
  }
  private async observeNative(): Promise<NativeObservation> {
    const parsed = observationSchema.safeParse(await this.call('native_passage_observe', {}));
    if (!parsed.success)
      throw new BridgeClientError(
        'INVALID_RESPONSE',
        'Native passage observation failed schema validation.',
      );
    const observation = parsed.data as unknown as NativeObservation;
    const ids = new Set<string>();
    for (const track of observation.tracks) {
      if (ids.has(track.id)) throw new Error('Duplicate native track identity.');
      ids.add(track.id);
      for (const clip of track.clips) {
        const extra = clip as typeof clip & {
          duplicationSupported?: boolean;
          unsupportedSemantics?: string[];
        };
        clip.sourceSupport ??= {
          supported: extra.duplicationSupported === true,
          reasons: extra.unsupportedSemantics ?? ['Native eligibility unavailable'],
        };
        if (ids.has(clip.id) || (clip.nativeReadback && clip.nativeReadback.clipId !== clip.id))
          throw new Error('Duplicate or inconsistent native clip identity.');
        ids.add(clip.id);
      }
    }
    const rawProtection = parsed.data.nativeProtection;
    observation.protectionFingerprint ??= rawProtection?.fingerprint;
    return copy(observation);
  }
  private readbackClip(
    value: NativeReadback,
    trackId: string,
    mapping?: NativeMapping,
    approved?: Clip,
  ): Clip {
    const notes = value.notes.map((note) => ({
      id: mapping?.noteIds?.[note.noteId] ?? `${value.clipId}_note_${note.noteId}`,
      pitch: note.pitch,
      start: note.start_time,
      duration: note.duration,
      velocity: note.velocity,
      muted: note.mute,
      probability: note.probability,
      velocityDeviation: note.velocity_deviation,
      releaseVelocity: note.release_velocity,
    }));
    const clip: Clip = {
      id: mapping?.operation.type === 'add_clip' ? mapping.operation.clip.id : value.clipId,
      trackId,
      name: value.name,
      kind: value.is_midi_clip ? 'midi' : 'audio',
      start: value.start_time,
      duration: value.end_time - value.start_time,
      startOffset: value.start_marker,
      loop: { enabled: value.looping, start: value.loop_start, end: value.loop_end },
      muted: value.muted,
      notes: value.is_midi_clip ? notes : [],
    };
    if (!value.is_midi_clip) {
      if (!value.audio || !value.sample) unknown('Native audio readback is incomplete.');
      clip.audio = {
        assetId: `native-sample:${value.sample.sha256}`,
        warp: value.audio.warping,
        warpMode: String(value.audio.warp_mode),
        sampleOffset: 0,
        markers: value.audio.warp_markers.map((marker) => ({
          beat: marker.beat_time,
          sample: marker.sample_time,
        })),
        gain: value.audio.gain,
        pitchCoarse: value.audio.pitch_coarse,
        pitchFine: value.audio.pitch_fine,
        sampleName: value.sample.name,
        ...(value.audio.sample_length !== null ? { sampleLength: value.audio.sample_length } : {}),
      };
    }
    if (mapping) {
      clip.ownerTaskId = mapping.operation.taskId;
      const order =
        mapping.operation.type === 'add_clip'
          ? mapping.operation.clip.notes.map((note) => note.id)
          : [];
      clip.notes.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }
    const snapped =
      approved ?? (mapping?.operation.type === 'add_clip' ? mapping.operation.clip : undefined);
    const result = snapped && clip.kind === 'audio' ? snapAudioTiming(clip, snapped) : clip;
    validateClip(result);
    return result;
  }
  private project(observation: NativeObservation): Session {
    const roleMap = this.state.roles[roleKey(observation)] ?? {};
    const namesToIds = new Map<string, string[]>();
    for (const track of observation.tracks)
      namesToIds.set(track.name, [...(namesToIds.get(track.name) ?? []), track.id]);
    const midiInputs = new Map<string, string>();
    for (const track of observation.tracks) {
      const hint = trackHintSchema.safeParse(
        (track as { nativeContext?: unknown }).nativeContext ?? {},
      );
      const input = hint.success ? hint.data.input_routing_type?.displayName : null;
      if (!input) continue;
      const ids = namesToIds.get(input) ?? [];
      if (ids.length === 1 && ids[0] !== track.id) midiInputs.set(track.id, ids[0]!);
    }
    const session: Session = {
      id: observation.sessionId,
      connectionId: observation.connectionId,
      revision: observation.observedRevision,
      name: observation.identity.savedPath
        ? basename(observation.identity.savedPath, '.als')
        : 'Unsaved Ableton set',
      mode: 'native',
      tempo: observation.tempo!,
      tempoChanges: observation.tempoChanges !== false,
      meter: {
        numerator: observation.timeSignature.numerator!,
        denominator: observation.timeSignature.denominator!,
      },
      tracks: observation.tracks.map((track) => ({
        id: track.id,
        name: track.name,
        role: roleMap[track.id] ?? 'unknown',
        roleSource: roleMap[track.id] ? 'producer' : 'unresolved',
        color: '#66d4c5',
        muted: track.muted!,
        gainDb: 0,
        devices: track.devices.map((device, index) => ({
          id: `${track.id}_device_${index}`,
          name: device.name,
          kind: index === 0 ? 'instrument' : 'effect',
          parameters: [],
        })),
        routing: {
          output: 'Native routing retained; complete routing readback unavailable',
          // The one relationship Live exposes by name: a MIDI track whose input is another
          // track. Resolved only when exactly one track carries that name. Sidechain and
          // linked-track relationships are not readable and stay unknown, never "none".
          ...(midiInputs.get(track.id) ? { midiInputTrackId: midiInputs.get(track.id)! } : {}),
        },
        linkedTrackIds: [],
      })),
      clips: [],
      automation: [],
      native: {
        savedPath: observation.identity.savedPath,
        coverage: [
          observation.coverage,
          'Gain and routing display placeholders are not observed musical values. Exposed native context is protected by separate fingerprints.',
        ],
        protectionFingerprint: observation.protectionFingerprint,
        clipFingerprints: {},
        trackFingerprints: Object.fromEntries(
          observation.tracks
            .filter((track) => track.nativeTrackFingerprint)
            .map((track) => [track.id, track.nativeTrackFingerprint!]),
        ),
        // Display and eligibility hints only. Fingerprints read specific native subfields, never these.
        // A truncated device list is omitted rather than presented as complete, so a Drum Rack past
        // the bound reads as "unknown" to consumers instead of "no rack".
        deviceClasses: Object.fromEntries(
          observation.tracks
            .filter((track) => !track.devicesTruncated)
            .map((track) => [
              track.id,
              track.devices.slice(0, 128).map((device) => device.className.slice(0, 256)),
            ]),
        ),
        routingDisplay: Object.fromEntries(
          observation.tracks.map((track) => {
            const hint = trackHintSchema.safeParse(
              (track as { nativeContext?: unknown }).nativeContext ?? {},
            );
            return [
              track.id,
              {
                output: hint.success ? (hint.data.output_routing_type?.displayName ?? null) : null,
                input: hint.success ? (hint.data.input_routing_type?.displayName ?? null) : null,
              },
            ];
          }),
        ),
        foldable: Object.fromEntries(
          observation.tracks.map((track) => {
            const hint = trackHintSchema.safeParse(
              (track as { nativeContext?: unknown }).nativeContext ?? {},
            );
            return [track.id, hint.success && hint.data.is_foldable === true];
          }),
        ),
        selection: {
          selectedTrackId: observation.selection.selectedTrackId,
          loopStartBeat: observation.selection.loopStartBeat,
          loopLengthBeats: observation.selection.loopLengthBeats,
          kind: 'loop-brace-not-verified-time-selection',
        },
      },
      capabilities: {
        read: !observation.truncated,
        addMidiClip: !observation.truncated,
        addAudioClip: observation.audioEditing === true && !observation.truncated,
        addAutomation: false,
        restoreOwned: true,
        operationStatus: true,
        noteExpression: false,
        linkedRouting: false,
        dependencyCoverage: midiInputs.size ? 'partial' : 'unknown',
        audition: true,
        limitations: [
          observation.audioEditing === true
            ? 'Native whole MIDI and audio clip duplication; each arrangement change is limited to 256 beats (64 bars) and 256 operations.'
            : 'Native full MIDI clip duplication only; each arrangement change is limited to 256 beats (64 bars) and 256 operations.',
          'Exposed device and routing fields are observed. Plugin internals, complete routing, per-note expression and automation content are not independently read back.',
          'Sidechain and linked-track relationships are not readable through the bridge (MIDI input routing is read from names). Withholding a track needs your confirmation that nothing is triggered by it.',
          'Native playback uses Live outputs. Native audio capture and machine listening are unavailable.',
          'Restoration requires unchanged task-owned native objects in the same Live bridge connection.',
          ...(observation.limitations ?? []).map((value) => value.slice(0, 200)),
        ].slice(0, 64),
      },
    };
    for (const track of observation.tracks)
      for (const observed of track.clips) {
        const mapping = this.state.mappings.find(
          (entry) =>
            entry.sessionId === observation.sessionId &&
            entry.connectionId === observation.connectionId &&
            entry.state !== 'restored' &&
            entry.nativeClipId === observed.id &&
            entry.nativePointer === observed.nativeReadback?.nativePointer,
        );
        let clip: Clip | undefined;
        if (observed.nativeReadback)
          try {
            clip = this.readbackClip(observed.nativeReadback, track.id, mapping);
          } catch (error) {
            // A readback outside the supported bounds never hides the clip; it is shown as
            // metadata and reported as unsupported for copying.
            if (mapping) throw error;
            clip = undefined;
          }
        if (!clip) {
          if (
            observed.startBeat === null ||
            observed.endBeat === null ||
            observed.endBeat <= observed.startBeat
          )
            throw new Error(
              'Native clip bounds are unavailable. Safe passage planning is blocked.',
            );
          clip = {
            id: observed.id,
            trackId: track.id,
            name: observed.name || 'Native clip',
            kind: observed.isMidiClip ? 'midi' : 'audio',
            start: observed.startBeat,
            duration: observed.endBeat - observed.startBeat,
            startOffset: observed.startMarkerBeat ?? 0,
            loop: {
              enabled: observed.looping ?? false,
              start: observed.loopStartBeat ?? 0,
              end:
                observed.loopEndBeat && observed.loopEndBeat > (observed.loopStartBeat ?? 0)
                  ? observed.loopEndBeat
                  : observed.endBeat - observed.startBeat,
            },
            muted: observed.muted ?? false,
            notes: [],
            unsupportedSemantics: ['Native musical fields unavailable; metadata display only'],
          };
          if (clip.kind === 'audio')
            clip.audio = {
              assetId: 'native-audio-unavailable',
              warp: false,
              warpMode: 'unobserved',
              sampleOffset: 0,
              markers: [],
            };
        }
        if (!mapping && !observed.sourceSupport.supported)
          clip.unsupportedSemantics = observed.sourceSupport.reasons.length
            ? observed.sourceSupport.reasons.map((reason) => reason.slice(0, 200))
            : ['Native duplication unsupported'];
        if (
          mapping &&
          ((observed as typeof observed & { humanChanged?: boolean }).humanChanged ||
            (observed as typeof observed & { observedEditEvent?: boolean }).observedEditEvent ||
            (observed.nativeFingerprint &&
              mapping.nativeFingerprint !== observed.nativeFingerprint))
        )
          clip.unsupportedSemantics = [
            ...(clip.unsupportedSemantics ?? []),
            'Task-owned native object changed since receipt',
          ];
        session.clips.push(clip);
        session.native!.clipFingerprints![clip.id] =
          observed.nativeFingerprint ??
          createHash('sha256').update(fingerprint(observed)).digest('hex');
      }
    // Roles are inferred from names, instruments and note content and marked as observed. The
    // inference is deterministic for one observation, so plan fingerprints stay comparable across
    // reads; a producer-confirmed role always wins and an inference is never presented as fact.
    for (const track of session.tracks)
      if (track.roleSource === 'unresolved') {
        const inferred = inferRole(
          track,
          session,
          session.clips.filter((clip) => clip.trackId === track.id),
        );
        if (inferred.role !== 'unknown') {
          track.role = inferred.role;
          track.roleSource = 'observed';
        }
      }
    validateSession(session);
    return session;
  }
  async read(): Promise<Session> {
    return this.project(await this.readObservation());
  }
  /**
   * Between operations the bridge has just verified the state at the mutation boundary and
   * reported the revision it left; re-observing all tracks again adds no fresh evidence, so the
   * accepted result is applied to the last complete observation instead. Anything that could
   * not be applied exactly falls back to a complete observation.
   */
  async readBetweenOperations(): Promise<Session> {
    await this.init();
    const between = this.between;
    // Served only when nothing was sent to Live since the picture was taken or last folded.
    if (!between || this.mutationBarrier || between.generation !== this.observationGeneration)
      return this.read();
    return this.project(copy(between.observation));
  }
  /** Fold an accepted apply or restore result into the between-operations picture, or drop it. */
  private foldResult(mapping: NativeMapping, result: NativeResult): void {
    const between = this.between;
    const operation = mapping.operation;
    if (!between || operation.type !== 'add_clip') {
      this.between = undefined;
      return;
    }
    const revision = result.observedRevision ?? result.revision;
    const track = between.observation.tracks.find((t) => t.id === operation.clip.trackId);
    if (!revision || !track) {
      this.between = undefined;
      return;
    }
    if (result.status === 'applied' && result.readback && result.fingerprint) {
      const readback = result.readback;
      const entry: NativeObservation['tracks'][number]['clips'][number] = {
        id: readback.clipId,
        name: readback.name,
        startBeat: readback.start_time,
        endBeat: readback.end_time,
        loopStartBeat: readback.loop_start,
        loopEndBeat: readback.loop_end,
        startMarkerBeat: readback.start_marker,
        looping: readback.looping,
        muted: readback.muted,
        isMidiClip: readback.is_midi_clip,
        notes: 'unavailable',
        automation: 'unavailable',
        expression: 'unavailable',
        nativeReadback: copy(readback),
        nativeFingerprint: result.fingerprint,
        sourceSupport: {
          supported: false,
          reasons: ['Task-owned copy; re-observe before using it as a source'],
        },
      } as NativeObservation['tracks'][number]['clips'][number];
      track.clips = [...track.clips.filter((c) => c.id !== entry.id), entry].sort(
        (x, y) => (x.startBeat ?? 0) - (y.startBeat ?? 0),
      );
    } else if (result.status === 'restored' && mapping.nativeClipId) {
      track.clips = track.clips.filter((c) => c.id !== mapping.nativeClipId);
    } else {
      this.between = undefined;
      return;
    }
    between.observation.observedRevision = revision;
    between.results++;
    between.generation = this.observationGeneration;
  }
  async setRoles(assignments: Record<string, Role>): Promise<Session> {
    const observation = await this.readObservation();
    if (Object.keys(assignments).length > 128) fail('Too many native role assignments.');
    for (const [trackId, role] of Object.entries(assignments))
      if (!observation.tracks.some((track) => track.id === trackId) || !roles.has(role))
        fail('Native role assignment is invalid.');
    this.state.roles[roleKey(observation)] = {
      ...(this.state.roles[roleKey(observation)] ?? {}),
      ...assignments,
    };
    await this.persist();
    return this.project(observation);
  }
  /** Called by Engine only after explicit Apply and deterministic plan authentication. */
  async preparePlan(plan: Plan): Promise<void> {
    // The engine read the session moments ago for this same Apply; when nothing has been sent to
    // Live since, that observation is the current one. The bridge re-verifies at the boundary.
    const observation =
      this.between && this.between.results === 0
        ? copy(this.between.observation)
        : await this.readObservation();
    if (
      plan.status !== 'ready' ||
      plan.sessionId !== observation.sessionId ||
      plan.connectionId !== observation.connectionId ||
      !observation.identity.savedPath ||
      observation.truncated ||
      observation.transport.playing ||
      observation.transport.recording
    )
      fail('A fresh stopped verified Live copy is required for explicit application.');
    const authorized = await this.options.authorizeSession(observation.identity.savedPath);
    if (authorized.savedPath !== observation.identity.savedPath)
      fail('The verified copy does not match the active Live set.');
    await verifyNativeCopy(authorized);
    const existing = this.state.scopes.find((scope) => scope.plan.id === plan.id);
    if (existing) {
      if (fingerprint(existing.plan) !== fingerprint(plan))
        fail('The persisted native scope differs from this plan.');
      return;
    }
    if (
      observation.observedRevision !== plan.sourceRevision ||
      plan.operations.length === 0 ||
      plan.operations.length > 256 ||
      plan.intent.source.end - plan.intent.source.start > 256 ||
      plan.intent.destination.end - plan.intent.destination.start > 256
    )
      fail('Native scope is stale or exceeds the supported operation bound.');
    const grant: NativeGrant = {
      version: 1,
      grantId: `grant_${randomUUID().replaceAll('-', '')}`,
      taskId: plan.taskId,
      connectionId: plan.connectionId,
      sessionId: plan.sessionId,
      ...authorized,
      sourceRevision: plan.sourceRevision,
      sourceRange: copy(plan.intent.source),
      destinationRange: copy(plan.intent.destination),
      operations: [],
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60 - 10,
    };
    for (const operation of plan.operations) {
      if (operation.type !== 'add_clip')
        fail('This native adapter supports complete clip copies only.');
      const track = observation.tracks.find((value) => value.id === operation.clip.trackId);
      const source = track?.clips.find((value) => value.id === operation.sourceClipId);
      if (!source?.sourceSupport.supported || !source.nativeFingerprint || !source.nativeReadback)
        fail('The selected source has unsupported native semantics.');
      if (
        (operation.clip.kind === 'audio') !== (source.nativeReadback.is_midi_clip === false) ||
        (operation.clip.kind === 'audio' && observation.audioEditing !== true)
      )
        fail('The native operation clip kind does not match its observed source.');
      const expected = this.readbackClip(source.nativeReadback, operation.clip.trackId);
      expected.id = operation.clip.id;
      expected.ownerTaskId = operation.taskId;
      expected.start = operation.clip.start;
      if (fingerprint(expected) !== fingerprint(operation.clip))
        fail('The native operation does not match an unchanged complete source clip.');
      grant.operations.push({
        operationId: operation.id,
        trackId: operation.clip.trackId,
        sourceClipId: source.id,
        sourceFingerprint: source.nativeFingerprint,
        destinationBeat: operation.clip.start,
      });
    }
    this.state.scopes.push({ plan: copy(plan), grant });
    await this.persist();
    try {
      await (
        this.options.writeGrant ?? ((value) => writeNativeGrant(value, this.options.grantDirectory))
      )(grant);
    } catch (error) {
      this.state.scopes = this.state.scopes.filter(
        (scope) => scope.grant.grantId !== grant.grantId,
      );
      await this.persist();
      throw error;
    }
  }
  private parseResult(value: unknown, mapping: NativeMapping): NativeResult {
    const parsed = resultSchema.safeParse(value);
    if (!parsed.success) return unknown('The native operation result could not be validated.');
    const result = parsed.data as NativeResult;
    if (
      result.connectionId !== mapping.connectionId ||
      result.sessionId !== mapping.sessionId ||
      result.operationId !== mapping.operation.id ||
      (result.taskId && result.taskId !== mapping.operation.taskId)
    )
      return unknown('Native operation identity no longer matches the persisted mapping.');
    return result;
  }
  private async status(mapping: NativeMapping): Promise<NativeResult> {
    return this.parseResult(
      await this.call('native_passage_status', { operationId: mapping.operation.id }, mapping),
      mapping,
    );
  }
  private async acceptResult(
    mapping: NativeMapping,
    result: NativeResult,
  ): Promise<OperationReceipt> {
    if (!['applied', 'partial', 'restored'].includes(result.status) || result.humanChanged)
      return unknown('Native completion or ownership is uncertain. Reconciliation is required.');
    if (result.status === 'restored') {
      if (!mapping.receipt) return unknown('Native restoration has no validated original receipt.');
      this.foldResult(mapping, result);
      mapping.state = 'restored';
      mapping.receipt = {
        ...mapping.receipt,
        status: 'restored',
        revision: result.revision ?? result.observedRevision ?? mapping.receipt.revision,
      };
      await this.persist();
      return copy(mapping.receipt);
    }
    if (
      mapping.operation.type !== 'add_clip' ||
      !result.readback ||
      !result.fingerprint ||
      !(result.observedRevision ?? result.revision)
    )
      return unknown('Native readback or its fingerprint is missing.');
    const expected = mapping.operation.clip;
    const observed = this.readbackClip(
      result.readback,
      mapping.operation.clip.trackId,
      undefined,
      expected,
    );
    if (
      mapping.nativeClipId &&
      (mapping.nativeClipId !== result.readback.clipId ||
        mapping.nativePointer !== result.readback.nativePointer)
    )
      return unknown('Native object identity changed. Ownership will not be reassigned.');
    if (!mapping.noteIds) {
      const available = expected.notes.map((note) => ({ note, used: false }));
      const noteIds: Record<string, string> = {};
      for (const [index, note] of observed.notes.entries()) {
        const match = available.find(
          (item) =>
            !item.used && fingerprint(noteValues(item.note)) === fingerprint(noteValues(note)),
        );
        if (!match && result.status !== 'partial')
          return unknown('Native note values differ from the approved source.');
        if (match) match.used = true;
        noteIds[result.readback.notes[index]!.noteId] = match?.note.id ?? note.id;
      }
      if (result.status !== 'partial' && available.some((item) => !item.used))
        return unknown('Native readback has missing source notes.');
      mapping.noteIds = noteIds;
    }
    const projected = this.readbackClip(result.readback, mapping.operation.clip.trackId, mapping);
    // Keep source ordering while retaining native IDs as the identity fence for future reads.
    projected.notes.sort(
      (a, b) =>
        expected.notes.findIndex((note) => note.id === a.id) -
        expected.notes.findIndex((note) => note.id === b.id),
    );
    if (result.status !== 'partial' && fingerprint(projected) !== fingerprint(expected))
      return unknown('Native clip readback differs from the approved complete source copy.');
    mapping.nativeClipId = result.readback.clipId;
    mapping.nativePointer = result.readback.nativePointer;
    mapping.nativeFingerprint = result.fingerprint;
    mapping.state = result.status === 'partial' ? 'partial' : 'applied';
    if (result.status === 'partial') this.between = undefined;
    else this.foldResult(mapping, result);
    const diagnostic = hostErrorSchema.safeParse(result.error);
    mapping.receipt = {
      operationId: mapping.operation.id,
      taskId: mapping.operation.taskId,
      sessionId: mapping.sessionId,
      type: 'add_clip',
      objectId: expected.id,
      fingerprint: fingerprint(projected),
      revision: result.observedRevision ?? result.revision!,
      appliedAt: mapping.receipt?.appliedAt ?? new Date().toISOString(),
      status: 'applied',
      ...(result.status === 'partial'
        ? {
            completion: 'partial' as const,
            ...(diagnostic.success ? { hostError: diagnostic.data } : {}),
          }
        : {}),
    };
    await this.persist();
    return copy(mapping.receipt);
  }
  async apply(operation: Operation, context: ApplyContext): Promise<OperationReceipt> {
    await this.init();
    const scope = this.state.scopes.find((value) => value.plan.taskId === operation.taskId);
    if (
      !scope ||
      !scope.plan.operations.some(
        (value) => value.id === operation.id && fingerprint(value) === fingerprint(operation),
      ) ||
      context.sessionId !== scope.grant.sessionId ||
      context.connectionId !== scope.grant.connectionId
    )
      fail('This exact native operation has no approved task scope.');
    let mapping = this.state.mappings.find((value) => value.operation.id === operation.id);
    const fresh = !mapping;
    if (!mapping) {
      mapping = {
        operation: copy(operation),
        sessionId: context.sessionId,
        connectionId: context.connectionId,
        grantId: scope.grant.grantId,
        state: 'pending',
      };
      this.state.mappings.push(mapping);
      await this.persist();
    }
    // A mapping created in this call cannot have a prior native attempt; a mapping loaded from
    // the journal may belong to a lost reply and is always reconciled first.
    if (!fresh) {
      const previous = await this.status(mapping);
      if (previous.status === 'applied' || previous.status === 'partial')
        return this.acceptResult(mapping, previous);
      if (previous.status !== 'not_found' || mapping.state !== 'pending')
        return unknown('The prior native operation cannot be safely replayed.');
    }
    if (operation.type !== 'add_clip') fail('Native automation is unsupported.');
    try {
      const result = this.parseResult(
        await this.call(
          'native_passage_apply',
          {
            taskId: operation.taskId,
            operationId: operation.id,
            grantId: scope.grant.grantId,
            sessionId: context.sessionId,
            expectedRevision: context.expectedRevision,
            trackId: operation.clip.trackId,
            sourceClipId: operation.sourceClipId,
            destinationBeat: operation.clip.start,
          },
          context,
        ),
        mapping,
      );
      return await this.acceptResult(mapping, result);
    } catch (error) {
      this.between = undefined;
      // Every uncertain write is reconciled by its original operation ID before any possible retry.
      let reconciled: NativeResult;
      try {
        reconciled = await this.status(mapping);
      } catch {
        return unknown(
          'Native response was lost and reconciliation is unavailable. No replay occurred.',
        );
      }
      if (reconciled.status === 'applied' || reconciled.status === 'partial')
        return this.acceptResult(mapping, reconciled);
      if (reconciled.status === 'not_found')
        return fail(
          error instanceof Error
            ? error.message
            : 'The host certified that this operation did not run.',
        );
      return unknown(
        'The host retained an incomplete or conflicting operation. No replay occurred.',
      );
    }
  }
  async operationStatus(operationId: string): Promise<OperationStatus> {
    await this.init();
    const mapping = this.state.mappings.find((value) => value.operation.id === operationId);
    if (!mapping) return { status: 'unknown' };
    try {
      const result = await this.status(mapping);
      if (result.status === 'not_found')
        return { status: mapping.state === 'pending' ? 'not_found' : 'unknown' };
      if (
        result.status === 'applied' ||
        result.status === 'partial' ||
        result.status === 'restored'
      )
        return { status: result.status, receipt: await this.acceptResult(mapping, result) };
      return { status: 'unknown' };
    } catch {
      return { status: 'unknown' };
    }
  }
  async restore(receipt: OperationReceipt, context: ApplyContext): Promise<OperationReceipt> {
    await this.init();
    const mapping = this.state.mappings.find((value) => value.operation.id === receipt.operationId);
    if (
      !mapping?.receipt ||
      fingerprint(mapping.receipt) !== fingerprint(receipt) ||
      context.connectionId !== mapping.connectionId ||
      context.sessionId !== mapping.sessionId
    )
      throw new HostOperationError(
        'recovery_conflict',
        'Native restoration ownership does not match the persisted receipt.',
      );
    const prior = await this.status(mapping);
    if (prior.status === 'restored') return this.acceptResult(mapping, prior);
    if (
      !['applied', 'partial'].includes(prior.status) ||
      prior.humanChanged ||
      prior.fingerprint !== mapping.nativeFingerprint
    )
      throw new HostOperationError(
        'recovery_conflict',
        'The native object changed, disappeared or lost identity. It was preserved.',
      );
    try {
      const result = this.parseResult(
        await this.call(
          'native_passage_restore',
          { operationId: receipt.operationId, sessionId: context.sessionId },
          context,
        ),
        mapping,
      );
      if (result.status !== 'restored') {
        this.between = undefined;
        return unknown('Native restoration needs reconciliation.');
      }
      return await this.acceptResult(mapping, result);
    } catch (error) {
      this.between = undefined;
      let result: NativeResult;
      try {
        result = await this.status(mapping);
      } catch {
        return unknown('Native restoration response was lost. No deletion was replayed.');
      }
      if (result.status === 'restored') return this.acceptResult(mapping, result);
      if (
        result.status === 'applied' ||
        result.status === 'partial' ||
        result.status === 'conflict'
      )
        throw new HostOperationError(
          'recovery_conflict',
          error instanceof Error ? error.message : 'Native restoration was refused.',
        );
      return unknown('Native restoration completion remains uncertain.');
    }
  }
  async playback(
    action: 'start' | 'stop' | 'status',
    taskId: string,
    range?: { start: number; end: number },
  ): Promise<NativePlaybackResult> {
    await this.init();
    const scope = this.state.scopes.find((value) => value.plan.taskId === taskId);
    if (!scope) fail('Native playback requires a scoped task.');
    if (
      action === 'start' &&
      (!range ||
        !Number.isFinite(range.start) ||
        !Number.isFinite(range.end) ||
        range.start < 0 ||
        range.end <= range.start ||
        range.end - range.start > 2048)
    )
      fail('Native playback range is invalid.');
    if (
      action === 'start' &&
      ![scope.plan.intent.source, scope.plan.intent.destination].some(
        (allowed) => allowed.start === range!.start && allowed.end === range!.end,
      )
    )
      fail('Native playback is limited to the approved source or destination passage.');
    const params =
      action === 'start'
        ? { taskId, sessionId: scope.grant.sessionId, startBeat: range!.start, endBeat: range!.end }
        : { taskId, sessionId: scope.grant.sessionId };
    const result = await this.call(
      action === 'start'
        ? 'native_passage_audition'
        : action === 'stop'
          ? 'native_passage_stop'
          : 'native_passage_playback_status',
      params,
      scope.grant,
    );
    const parsed = this.parsePlayback(result, {
      connectionId: scope.grant.connectionId,
      sessionId: scope.grant.sessionId,
      taskId,
      kind: 'task-audition',
      maxBeats: 2048,
    });
    if (
      parsed.range &&
      ![scope.plan.intent.source, scope.plan.intent.destination].some(
        (allowed) => allowed.start === parsed.range!.start && allowed.end === parsed.range!.end,
      )
    )
      throw new Error('Native playback returned a range outside the approved task.');
    return parsed;
  }
  /** Shared identity and shape validation for task auditions and source previews. */
  private parsePlayback(
    value: unknown,
    expected: {
      connectionId: string;
      sessionId: string;
      taskId: string;
      kind: NonNullable<NativePlaybackResult['kind']>;
      maxBeats: number;
    },
  ): NativePlaybackResult {
    const parsed = playbackResultSchema(expected.maxBeats).safeParse(value);
    if (
      !parsed.success ||
      parsed.data.connectionId !== expected.connectionId ||
      parsed.data.sessionId !== expected.sessionId ||
      parsed.data.taskId !== expected.taskId
    )
      throw new Error('Native playback response identity did not match.');
    if (parsed.data.kind !== undefined && parsed.data.kind !== expected.kind)
      throw new Error('Native playback response kind did not match the request.');
    if (parsed.data.completed && !parsed.data.range)
      throw new Error('Native playback completion has no verified range.');
    // Source preview is new: every bridge answer for it carries transport ownership state, even the
    // fallback for an audition the bridge no longer knows (which omits kind but reports 'unavailable').
    if (expected.kind === 'source-preview' && !parsed.data.transportRestore)
      throw new Error('Native source playback response lacks transport ownership state.');
    const restore = parsed.data.transportRestore;
    if (
      restore &&
      parsed.data.humanTransportChange !== undefined &&
      parsed.data.humanTransportChange !==
        [restore.loop, restore.cursor, restore.loopBrace].includes('human_changed')
    )
      throw new Error('Native playback response misreports human transport changes.');
    return parsed.data as NativePlaybackResult;
  }
  /**
   * Bounded Live transport playback of a source range before any Apply. No task, grant or owned
   * record exists yet, so the only authority is the verified copy and a fresh stopped observation.
   * Ownership is memory-only; stop and status reuse the bridge task methods with the scope id.
   */
  async previewPlayback(
    action: 'start' | 'stop' | 'status',
    range?: { start: number; end: number },
  ): Promise<NativePlaybackResult> {
    await this.init();
    if (action !== 'start') {
      const scope = this.previewScope;
      if (!scope)
        return {
          connectionId: 'none',
          sessionId: 'none',
          taskId: 'none',
          kind: 'source-preview',
          playing: false,
          completed: false,
          message: 'No source playback has been started by this app.',
        };
      const result = await this.call(
        action === 'stop' ? 'native_passage_stop' : 'native_passage_playback_status',
        { taskId: scope.scopeId, sessionId: scope.sessionId },
        scope,
      );
      return this.parsePreview(result, scope);
    }
    const observation = await this.readObservation();
    const savedPath = observation.identity.savedPath;
    if (
      !savedPath ||
      observation.truncated ||
      observation.transport.playing ||
      observation.transport.recording
    )
      fail('A fresh stopped verified Live copy is required for source playback.');
    if (
      !range ||
      !Number.isFinite(range.start) ||
      !Number.isFinite(range.end) ||
      range.start < 0 ||
      range.end <= range.start ||
      range.end > 1_000_000 ||
      range.end - range.start > SOURCE_PREVIEW_MAX_BEATS
    )
      fail('Native source playback range is invalid.');
    const authorized = await this.options.authorizeSession(savedPath);
    if (authorized.savedPath !== savedPath)
      fail('The verified copy does not match the active Live set.');
    await verifyNativeCopy(authorized);
    const scopeId = `source_${createHash('sha256')
      .update(`${observation.sessionId}:${range.start}:${range.end}`)
      .digest('hex')
      .slice(0, 32)}`;
    const scope = {
      scopeId,
      connectionId: observation.connectionId,
      sessionId: observation.sessionId,
      range: { start: range.start, end: range.end },
    };
    let result: unknown;
    try {
      result = await this.call(
        'native_passage_source_audition',
        { scopeId, sessionId: scope.sessionId, startBeat: range.start, endBeat: range.end },
        scope,
      );
    } catch (error) {
      // A refused start never replaces the handle of a preview the bridge may still be running:
      // the bridge refuses a second start while one is active, so the earlier scope remains the
      // only one that can stop it. Only a timed-out start with no earlier handle keeps the new
      // scope, because that audition may have started and must stay stoppable from this app.
      if (!this.previewScope && error instanceof BridgeClientError && error.code === 'TIMEOUT')
        this.previewScope = scope;
      throw error;
    }
    // The bridge answered for this scope, so keep its handle even if the answer is rejected below.
    this.previewScope = scope;
    return this.parsePreview(result, scope);
  }
  private parsePreview(
    value: unknown,
    scope: NonNullable<NativeHostAdapter['previewScope']>,
  ): NativePlaybackResult {
    const parsed = this.parsePlayback(value, {
      connectionId: scope.connectionId,
      sessionId: scope.sessionId,
      taskId: scope.scopeId,
      kind: 'source-preview',
      maxBeats: SOURCE_PREVIEW_MAX_BEATS,
    });
    if (
      parsed.range &&
      (parsed.range.start !== scope.range.start || parsed.range.end !== scope.range.end)
    )
      throw new Error('Native source playback returned a range outside the requested passage.');
    return parsed;
  }
  /**
   * Read-only host introspection of selection and transport members. Nothing is invoked on the
   * host, and the result never authorizes an operation; timeSelection.verified is always false.
   */
  async selectionSupport(
    expected?: Pick<ApplyContext, 'connectionId' | 'sessionId'>,
  ): Promise<NativeSelectionSupport> {
    await this.init();
    const parsed = selectionSupportSchema.safeParse(
      await this.call('inspect_selection_api', {}, expected),
    );
    if (!parsed.success)
      throw new BridgeClientError(
        'INVALID_RESPONSE',
        'Native selection introspection failed schema validation.',
      );
    if (
      expected &&
      (parsed.data.connectionId !== expected.connectionId ||
        parsed.data.sessionId !== expected.sessionId)
    )
      throw new BridgeClientError(
        'STALE_SESSION',
        'The observed Live session changed. Read its new identity before continuing.',
      );
    return parsed.data;
  }
  async persistedState(): Promise<NativeAdapterState> {
    await this.init();
    return copy(this.state);
  }
}
