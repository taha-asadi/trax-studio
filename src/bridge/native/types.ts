import type { Clip, Operation, OperationReceipt, Plan, Role } from '../../contracts';
import type { BridgeClientOptions, BridgeSnapshot, BridgeTrack } from '../types';
import type { BridgeReadMethod, NativeBridgeMethod } from '../client';

export interface NativeReadback {
  clipId: string;
  nativePointer: string;
  name: string;
  start_time: number;
  end_time: number;
  start_marker: number;
  end_marker: number;
  loop_start: number;
  loop_end: number;
  looping: boolean;
  muted: boolean;
  is_midi_clip: boolean;
  is_arrangement_clip: boolean;
  has_envelopes: boolean;
  has_groove: boolean;
  notes: {
    noteId: string;
    pitch: number;
    start_time: number;
    duration: number;
    velocity: number;
    mute: boolean;
    probability: number;
    velocity_deviation: number;
    release_velocity: number;
  }[];
  grooveContext: unknown;
  grooveAssociation: unknown;
  /** Present for audio clips (is_midi_clip false). The sample path is never included as text. */
  sample?: { sha256: string; name: string };
  audio?: {
    warping: boolean;
    warp_mode: number;
    gain: number;
    pitch_coarse: number;
    pitch_fine: number;
    sample_length: number | null;
    warp_markers: { beat_time: number; sample_time: number }[];
  };
}
export interface NativeClipObservation {
  nativeReadback?: NativeReadback | null;
  nativeFingerprint?: string | null;
  sourceSupport: { supported: boolean; reasons: string[] };
}
export type NativeObservation = Omit<BridgeSnapshot, 'tracks'> & {
  tracks: (Omit<BridgeTrack, 'clips'> & {
    clips: (BridgeTrack['clips'][number] & NativeClipObservation)[];
    nativeTrackFingerprint?: string;
  })[];
  tempoChanges?: boolean;
  protectionFingerprint?: string;
  limitations?: string[];
  /** Bridge reports complete audio clip duplication support. */
  audioEditing?: boolean;
};
export interface NativeResult {
  connectionId: string;
  sessionId: string;
  operationId: string;
  taskId?: string;
  status: 'applied' | 'restored' | 'not_found' | 'partial' | 'unknown_completion' | 'conflict';
  readback?: NativeReadback;
  fingerprint?: string;
  observedRevision?: string;
  revision?: string;
  appliedAt?: string | number;
  humanChanged?: boolean;
  /** Optional untrusted diagnostic; it cannot invalidate otherwise recoverable readback. */
  error?: unknown;
}
export interface NativeMapping {
  operation: Operation;
  connectionId: string;
  sessionId: string;
  grantId: string;
  state: 'pending' | 'applied' | 'partial' | 'restored';
  nativeClipId?: string;
  nativePointer?: string;
  /** Native note IDs map to the plan's note IDs, not to its musical values. */
  noteIds?: Record<string, string>;
  nativeFingerprint?: string;
  receipt?: OperationReceipt;
}
export interface NativeGrant {
  version: 1;
  grantId: string;
  taskId: string;
  connectionId: string;
  sessionId: string;
  savedPath: string;
  baselineSha256: string;
  sourceRevision: string;
  sourceRange: { start: number; end: number; unit: 'beats' };
  destinationRange: { start: number; end: number; unit: 'beats' };
  operations: {
    operationId: string;
    trackId: string;
    sourceClipId: string;
    sourceFingerprint: string;
    destinationBeat: number;
  }[];
  expiresAt: number;
}
export interface NativeAdapterState {
  version: 1;
  mappings: NativeMapping[];
  scopes: { plan: Plan; grant: NativeGrant }[];
  roles: Record<string, Record<string, Role>>;
}
export interface NativeAdapterJournal {
  load(): Promise<NativeAdapterState | null>;
  /** Must resolve only after durable storage commits. */
  save(state: NativeAdapterState): Promise<void>;
}
export interface AuthorizedNativeCopy {
  savedPath: string;
  baselineSha256: string;
}
export interface NativeTransport {
  call(
    method: NativeBridgeMethod | Extract<BridgeReadMethod, 'inspect_selection_api'>,
    params: Record<string, unknown>,
    options?: BridgeClientOptions,
  ): Promise<unknown>;
}
export interface NativeAdapterOptions {
  journal: NativeAdapterJournal;
  clientOptions?: BridgeClientOptions;
  transport?: NativeTransport;
  /** Desktop-owned verified-copy registry. Never authorize an arbitrary renderer path. */
  authorizeSession: (savedPath: string) => Promise<AuthorizedNativeCopy>;
  grantDirectory?: string;
  /** Used by controlled transport tests. Production always writes a private local grant. */
  writeGrant?: (grant: NativeGrant) => Promise<void>;
}
/** What happened to the transport state TRAX temporarily changed for one bounded audition. */
export interface NativeTransportRestore {
  /** Loop flag TRAX switched off for the audition. human_changed means a later human change was left alone. */
  loop: 'restored' | 'unchanged' | 'human_changed' | 'pending' | 'unavailable';
  /** Transport cursor TRAX moved to the audition start. human_changed means the producer moved or stopped it. */
  cursor: 'restored' | 'human_changed' | 'pending' | 'unavailable';
  /** Loop brace position/length. TRAX never changes it; a difference from baseline is a human change. */
  loopBrace: 'unchanged' | 'human_changed' | 'unavailable';
  baselineCursorBeat: number | null;
  baselineLoopEnabled: boolean | null;
}
export interface NativeSelectionMember {
  present: boolean;
  callable: boolean;
  type: string | null;
}
/** Read-only host introspection. Nothing is invoked; presence is not verified semantics. */
export interface NativeSelectionSupport {
  connectionId: string;
  sessionId: string;
  hostVersion: string;
  timeSelection: { verified: false; reason: string; candidatesPresent: string[] };
  loopBrace: {
    readable: boolean;
    loopEnabled: boolean | null;
    loopStartBeat: number | null;
    loopLengthBeats: number | null;
  };
  selectedTrack: { id: string; name: string } | null;
  songViewMembers: Record<string, NativeSelectionMember>;
  songMembers: Record<string, NativeSelectionMember>;
  songViewPublicNames: string[];
  songPublicNames: string[];
  coverage: string;
}
export interface NativePlaybackResult {
  connectionId: string;
  sessionId: string;
  /** Task identity for a task audition, or the source-preview scope identity. */
  taskId: string;
  kind?: 'task-audition' | 'source-preview';
  playing: boolean;
  starting?: boolean;
  transportPlaying?: boolean;
  completed: boolean;
  range?: { start: number; end: number; unit: 'beats' };
  message?: string;
  route?: 'actual-live-transport';
  nativeAudioCapture?: false;
  producerAcceptance?: 'pending';
  transportRestore?: NativeTransportRestore;
  humanTransportChange?: boolean;
  outputMeters?: {
    master: NativeMeterValues;
    selectedTracks: { trackId: string; meters: NativeMeterValues }[];
    maximumObserved: number;
    observedAt: number;
    evidence: string;
  };
}
export interface NativeMeterValues {
  output_meter_level?: number;
  output_meter_left?: number;
  output_meter_right?: number;
}
export type NativeAddClip = Extract<Operation, { type: 'add_clip' }> & { clip: Clip };
