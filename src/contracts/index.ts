/** Shell-neutral TRAX domain contract. Musical positions are quarter-note beats. */
export const CONTRACT_VERSION = 1 as const;
export type Role =
  'kick' | 'bass' | 'lead' | 'hats' | 'percussion' | 'pad' | 'fx' | 'vocal' | 'unknown';
export type HostMode = 'fixture' | 'native';
export type Range = { start: number; end: number; unit: 'beats' };
export interface NoteExpression {
  pitch: number[];
  pressure: number[];
  slide: number[];
}
export interface MidiNote {
  id: string;
  pitch: number;
  start: number;
  duration: number;
  velocity: number;
  muted: boolean;
  probability: number;
  velocityDeviation: number;
  releaseVelocity: number;
  expression?: NoteExpression;
}
export interface Clip {
  id: string;
  trackId: string;
  name: string;
  kind: 'midi' | 'audio';
  start: number;
  duration: number;
  startOffset: number;
  loop: { enabled: boolean; start: number; end: number };
  muted: boolean;
  notes: MidiNote[];
  audio?: {
    assetId: string;
    warp: boolean;
    warpMode: string;
    sampleOffset: number;
    markers: { beat: number; sample: number }[];
    /** Native audio clip semantics read back after duplication; absent in the demo project. */
    gain?: number;
    pitchCoarse?: number;
    pitchFine?: number;
    sampleName?: string;
    sampleLength?: number;
  };
  unsupportedSemantics?: string[];
  ownerTaskId?: string;
}
export interface AutomationLane {
  id: string;
  trackId: string;
  deviceId: string;
  parameterId: string;
  name: string;
  range: Range;
  unit: 'normalized';
  points: { beat: number; value: number }[];
  interpolation: 'linear' | 'step';
  ownerTaskId?: string;
}
export interface DeviceParameter {
  id: string;
  name: string;
  value: number;
  unit: 'normalized';
  automatable: boolean;
}
export interface Device {
  id: string;
  name: string;
  kind: 'instrument' | 'effect';
  parameters: DeviceParameter[];
}
export interface Track {
  id: string;
  name: string;
  role: Role;
  roleSource: 'producer' | 'fixture' | 'observed' | 'unresolved';
  color: string;
  muted: boolean;
  gainDb: number;
  devices: Device[];
  routing: { output: string; midiInputTrackId?: string; sidechainSourceId?: string };
  linkedTrackIds: string[];
}
export interface Capabilities {
  read: boolean;
  addMidiClip: boolean;
  addAudioClip: boolean;
  addAutomation: boolean;
  restoreOwned: boolean;
  operationStatus: boolean;
  noteExpression: boolean;
  /** True only when the host verifies linked-track, MIDI-input and sidechain relationships. */
  linkedRouting: boolean;
  /**
   * What is known about dependencies between tracks: verified (fixture, or a host that reads
   * them), partial (MIDI input routing read from display names; sidechain unknown), or unknown.
   * Absent means verified for older sessions.
   */
  dependencyCoverage?: 'verified' | 'partial' | 'unknown';
  audition: boolean;
  limitations: string[];
}
export interface Session {
  id: string;
  revision: string;
  name: string;
  mode: HostMode;
  connectionId: string;
  tempo: number;
  tempoChanges: boolean;
  meter: { numerator: number; denominator: number };
  tracks: Track[];
  clips: Clip[];
  automation: AutomationLane[];
  capabilities: Capabilities;
  fixtureNotice?: string;
  native?: {
    savedPath: string | null;
    coverage: string[];
    /** Non-clip state only. Clip state is compared separately by identity. */
    protectionFingerprint?: string;
    trackFingerprints?: Record<string, string>;
    clipFingerprints?: Record<string, string>;
    /** Observed Live device class names per track (for example DrumGroupDevice). Display/eligibility hints only; never part of fingerprints. */
    deviceClasses?: Record<string, string[]>;
    /** Observed routing display names per track (output target, input). Display and grouping hints only. */
    routingDisplay?: Record<string, { output: string | null; input: string | null }>;
    /** Observed group (foldable) tracks. Display and grouping hints only. */
    foldable?: Record<string, boolean>;
    /** Observed transport context only. Never part of plan authenticity or protection fingerprints. */
    selection?: {
      selectedTrackId: string | null;
      loopStartBeat: number | null;
      loopLengthBeats: number | null;
      kind: 'loop-brace-not-verified-time-selection';
    };
  };
}
export type Workflow = 'develop' | 'intro' | 'outro' | 'contrast' | 'automation';
export type Protection = 'source' | 'notes' | 'timing' | 'expression' | 'sound' | 'routing';
export interface LayerVariation {
  trackId: string;
  omitPasses: number[];
}
/** One section of a composed arrangement; lengths are whole repeats of the source. */
export type SectionKind = 'intro' | 'core' | 'variation' | 'outro' | 'contrast';
export interface SectionRequest {
  kind: SectionKind;
  /** Length in bars; a whole multiple of the source length. Absent means the default for the kind. */
  bars?: number;
  /** Length in repeats of the source ("the loop twice"); used when bars is absent. */
  repeats?: number;
  /** Explicit layer choices inside this section, pass indices local to the section. */
  variations?: LayerVariation[];
  /** Parts the wording releases inside this section only ("a breakdown without the kick"). */
  releaseRoles?: Role[];
  /** Parts the wording keeps inside this section only ("an intro with the lead kept"). */
  keepRoles?: Role[];
  /** The wording asks this section's repeat to differ ("then the loop again, varied"). */
  variation?: boolean;
}
/** A producer's per-track control choice over the whole destination, whatever its length. */
export type LayerChoice = 'keep' | 'enter_later' | 'exit_final' | 'withhold_all';
export interface LayerChoiceRequest {
  trackId: string;
  choice: LayerChoice;
}
export interface PlanSection {
  kind: SectionKind;
  label: string;
  range: Range;
  passes: number;
  /** Index of the section's first pass within the whole destination. */
  firstPass: number;
  decisions: PlanLayerDecision[];
}
export interface ProducerIntent {
  workflow: Workflow;
  source: Range;
  destination: Range;
  trackIds: string[];
  protectedTrackIds: string[];
  protections: Protection[];
  variations: LayerVariation[];
  genre: 'tech-house' | 'vocal-house' | 'future-rave' | 'trance' | 'unspecified';
  instruction: string;
  acceptedCore: boolean;
  /** Present when the destination is composed of sections; variations are already merged. */
  sections?: SectionRequest[];
  /**
   * The producer confirmed that no other track is triggered by the withheld tracks, for a host
   * that cannot read sidechain or linked-track relationships. Never inferred.
   */
  acknowledgedUnknownDependencies?: boolean;
  automation?: {
    trackId: string;
    deviceId: string;
    parameterId: string;
    from: number;
    to: number;
    resetTo: number;
  };
}
export type PreflightStatus =
  | 'ready'
  | 'needs_clarification'
  | 'unsupported_capability'
  | 'insufficient_scope'
  | 'no_change'
  | 'cannot_verify_safely';
export interface GuidanceUse {
  patternId: string;
  title: string;
  reason: string;
  sourceIds: string[];
  evidenceKind: string;
  exceptions: string[];
}
export type Operation =
  | { id: string; taskId: string; type: 'add_clip'; clip: Clip; sourceClipId: string }
  | { id: string; taskId: string; type: 'add_automation'; automation: AutomationLane };
export interface MusicalBrief {
  mechanism: string;
  observedRoles: string[];
  context: string;
  auditionQuestions: string[];
  teaching: {
    id: string;
    title: string;
    reason: string;
    citations: {
      sourceId: string;
      document: string;
      locator: string;
      startSeconds?: number;
      endSeconds?: number;
    }[];
    exceptions: string[];
  }[];
  referenceClaims: {
    id: string;
    claim: string;
    reconciliation: string;
    citations: { sourceId: string; document: string; locator: string }[];
  }[];
  questions: string[];
  authority: 'current_intent_only';
  musicalAcceptance: 'requires_audition';
}
/** A concrete way to resolve a refused proposal, offered to the producer instead of a silent change. */
export type PlanResolution =
  | { kind: 'set_destination_bars'; bars: number; label: string }
  | { kind: 'set_source_bars'; bars: number; label: string }
  | { kind: 'set_source_range'; range: Range; label: string }
  | { kind: 'exclude_tracks'; trackIds: string[]; label: string }
  /** The producer states that nothing is triggered by these tracks; the host could not tell. */
  | { kind: 'acknowledge_unknown_dependencies'; trackIds: string[]; label: string }
  /** Keep these tracks in every repeat instead of withholding them. */
  | { kind: 'keep_tracks'; trackIds: string[]; label: string }
  /** Replace the arrangement request with an exact repeat; preview remains required. */
  | { kind: 'repeat_unchanged'; label: string; explanation: string };
export interface PlanLayerDecision {
  trackId: string;
  name: string;
  choice: 'keep' | 'enter_later' | 'exit_final' | 'withhold_all';
  afterBars?: number;
  patternIds: string[];
  reason: string;
  overriddenBy?: 'instruction' | 'exception';
}
export interface Plan {
  id: string;
  taskId: string;
  createdAt: string;
  sessionId: string;
  connectionId: string;
  sourceRevision: string;
  status: PreflightStatus;
  title: string;
  summary: string;
  reasons: string[];
  warnings: string[];
  intent: ProducerIntent;
  operations: Operation[];
  guidance: GuidanceUse[];
  musicalBrief?: MusicalBrief;
  sourceFingerprint: string;
  protectedFingerprint: string;
  expectedEffects: string[];
  resolutions?: PlanResolution[];
  decisions?: PlanLayerDecision[];
  /** The composed sections of a multi-section plan, with their own decisions. */
  sections?: PlanSection[];
}
export type TaskStatus =
  | 'planned'
  | 'applying'
  | 'stopping'
  | 'stopped'
  | 'unknown_completion'
  | 'partial_failure'
  | 'verifying'
  | 'verified'
  | 'auditioned'
  | 'kept'
  | 'restoring'
  | 'restored'
  | 'recovery_conflict'
  | 'failed';
export interface OperationReceipt {
  operationId: string;
  taskId: string;
  sessionId: string;
  type: Operation['type'];
  objectId: string;
  fingerprint: string;
  revision: string;
  appliedAt: string;
  status: 'applied' | 'restored';
  /** A known actual native result that failed the approved operation, retained only for recovery. */
  completion?: 'partial';
  /** Bounded host diagnostic retained with the receipt; never execution authority. */
  hostError?: { code: string; message: string };
}
export interface Task {
  id: string;
  planId: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  nextOperation: number;
  inFlightOperationId?: string;
  inFlightAction?: 'apply' | 'restore';
  receipts: OperationReceipt[];
  stopRequested: boolean;
  events: { at: string; message: string }[];
  error?: string;
  verification?: {
    passed: boolean;
    checkedAt: string;
    checks: string[];
    contextFingerprint?: string;
  };
  producerVerdict: 'pending' | 'kept' | 'restored';
  auditionedAt?: string;
}
export interface EngineState {
  schemaVersion: 1;
  plans: Plan[];
  tasks: Task[];
}
export interface EngineSnapshot extends EngineState {
  session: Session;
  knowledge: { count: number; ids: string[]; source: string };
}
export interface ApplyContext {
  sessionId: string;
  connectionId: string;
  expectedRevision: string;
}
export type OperationStatus =
  | { status: 'applied' | 'restored' | 'partial'; receipt: OperationReceipt }
  | { status: 'not_found' | 'unknown' };
export interface HostAdapter {
  /** Called only by explicit Apply, after fresh identity and scope validation. */
  preparePlan?(plan: Plan): Promise<void>;
  read(): Promise<Session>;
  /**
   * The session as it stands between two serial operations of one task that this adapter just
   * executed. A host may answer from its own accepted result (the state it verified at the
   * mutation boundary) instead of a complete re-observation; every read outside that loop, the
   * final verification and every producer-facing read still use read(). Absent means read().
   */
  readBetweenOperations?(): Promise<Session>;
  apply(operation: Operation, context: ApplyContext): Promise<OperationReceipt>;
  operationStatus(operationId: string): Promise<OperationStatus>;
  restore(receipt: OperationReceipt, context: ApplyContext): Promise<OperationReceipt>;
}
/** Implementations must commit each save durably before resolving. */
export interface Journal {
  load(): Promise<EngineState | null>;
  save(state: EngineState): Promise<void>;
}
export interface KnowledgePattern {
  id: string;
  version: 1;
  title: string;
  sourceIds: string[];
  citations: { document: string; locator: string }[];
  attribution: string;
  genres: ProducerIntent['genre'][];
  stages: Workflow[];
  trigger: string;
  permittedOperations: Operation['type'][];
  protectedProperties: string[];
  exceptions: string[];
  confidence: string;
  evidenceKind: 'teaching_example' | 'project_observation' | 'engineering_rule';
  preferenceStatus: 'not_a_preference' | 'requires_confirmation';
  rights: 'internal_analysis_only';
}
export interface Interpretation {
  status: 'ready' | 'needs_clarification' | 'unsupported';
  intent?: ProducerIntent;
  explanation: string;
  question?: string;
  /**
   * Who interpreted the wording: the local rules, the optional metered provider, the official
   * assistant client on this Mac, or the on-device model. Each is reported only after it ran.
   */
  mode: 'local-guided' | 'configured-provider' | 'official-assistant' | 'local-model';
}
