/** Portable wire types. Never include the private credential in renderer-facing state. */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export type BridgeCapabilityId =
  | 'session.read'
  | 'arrangement.read'
  | 'session.saved_identity'
  | 'arrangement.additive_edit'
  | 'arrangement.targeted_restore'
  | 'audio.capture'
  | 'transport.playback';
export interface BridgeCapability {
  id: BridgeCapabilityId;
  available: boolean;
  nativeVerified: boolean;
  reason: string;
}
export interface BridgeHandshake {
  protocolVersion: 1;
  bridgeVersion: string;
  host: 'Ableton Live';
  hostVersion: string;
  connectionId: string;
  sessionId: string;
  mode: 'live-read-only' | 'live-native';
  capabilities: BridgeCapability[];
  limits: { tracks: number; clips: number; requestBytes: number };
  nativeWriteBlocker: string;
}
export interface BridgeClip {
  id: string;
  name: string;
  startBeat: number | null;
  endBeat: number | null;
  loopStartBeat: number | null;
  loopEndBeat: number | null;
  startMarkerBeat: number | null;
  looping: boolean | null;
  muted: boolean | null;
  isMidiClip: boolean | null;
  notes: 'unavailable';
  automation: 'unavailable';
  expression: 'unavailable';
}
export interface BridgeTrack {
  id: string;
  index: number;
  name: string;
  muted: boolean | null;
  isMidiTrack: boolean | null;
  isAudioTrack: boolean | null;
  clips: BridgeClip[];
  arrangementReadable: boolean;
  devices: { name: string; className: string }[];
  devicesTruncated: boolean;
  routing: 'unavailable';
  role: 'unknown';
}
export interface BridgeSnapshot {
  connectionId: string;
  sessionId: string;
  observedRevision: string;
  identity: {
    /** Observed Live filename only; it does not establish ownership or edit permission. */
    savedPath: string | null;
    verifiedDisposable: false;
    identityKind: 'connection-scoped-observation';
  };
  tempo: number | null;
  timeSignature: { numerator: number | null; denominator: number | null };
  transport: { playing: boolean | null; recording: boolean | null };
  selection: {
    selectedTrackId: string | null;
    loopStartBeat: number | null;
    loopLengthBeats: number | null;
    kind: 'loop-brace-not-verified-time-selection';
  };
  tracks: BridgeTrack[];
  truncated: boolean;
  coverage: string;
}
export interface BridgeStatus {
  state:
    | 'not-configured'
    | 'unavailable'
    | 'authentication-failed'
    | 'protocol-mismatch'
    | 'live-read-only'
    | 'live-native';
  message: string;
  /** Implemented capability only. An explicit verified-copy task grant is still required. */
  nativeEditing: boolean;
  handshake?: BridgeHandshake;
}
export interface BridgeClientOptions {
  /** Main process only; do not pass this path/token through renderer IPC. */
  credentialPath?: string;
  timeoutMs?: number;
  expectedConnectionId?: string;
  expectedSessionId?: string;
}
export interface BridgeSetupStatus {
  installed: boolean;
  markerValid: boolean;
  message: string;
  steps: string[];
}
export interface BridgeInstallOptions {
  sourceDirectory: string;
  userLibraryPath: string;
  backupDirectory: string;
}
export interface BridgeInstallReceipt {
  version: 1;
  installedAt: string;
  targetDirectory: string;
  priorExisted: boolean;
  backupPath: string | null;
  manifestPath: string;
  files: { name: string; sha256: string }[];
  activated: false;
}
