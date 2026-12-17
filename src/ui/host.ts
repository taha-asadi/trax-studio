import type {
  EngineSnapshot,
  ProducerIntent,
  Plan,
  Task,
  Role,
  Range,
  HostMode,
} from '../contracts';
import type { BridgeSnapshot } from '../bridge/types';
import type { PlanRequest, PlanRequestResult } from '../engine/request';
import type { CatalogQuery, CatalogSummary, CatalogItem } from '../catalog/types';
export interface AudioFile {
  id: string;
  name: string;
  bytes: number;
  origin: 'user-imported' | 'approved-folder';
}
export interface LibraryEntry extends AudioFile {
  relativeName: string;
}
export interface LibraryResult {
  folderName: string;
  entries: LibraryEntry[];
  truncated: boolean;
  skipped: number;
}
export interface ProjectPreferences {
  genre: ProducerIntent['genre'];
  protectionNote: string;
  reducedMotion: boolean;
}
export interface ConnectionView {
  status: string;
  message: string;
  version?: string;
  /** Version Live reports as loaded; installing files alone does not establish this. */
  bridgeVersion?: string;
  setup?: string;
  details?: unknown;
  observed?: BridgeSnapshot;
}
export interface NativeTransportRestoreView {
  loop: 'restored' | 'unchanged' | 'human_changed' | 'pending' | 'unavailable';
  cursor: 'restored' | 'human_changed' | 'pending' | 'unavailable';
  loopBrace: 'unchanged' | 'human_changed' | 'unavailable';
  baselineCursorBeat: number | null;
  baselineLoopEnabled: boolean | null;
}
export interface NativePlaybackView {
  playing: boolean;
  starting?: boolean;
  transportPlaying?: boolean;
  completed: boolean;
  range?: Range;
  message?: string;
  kind?: 'task-audition' | 'source-preview';
  transportRestore?: NativeTransportRestoreView;
  humanTransportChange?: boolean;
}
/** Read-only host introspection. verified is always false until a route is actually tested. */
export interface NativeSelectionSupportView {
  hostVersion: string;
  timeSelection: { verified: false; reason: string; candidatesPresent: string[] };
  loopBrace: {
    readable: boolean;
    loopEnabled: boolean | null;
    loopStartBeat: number | null;
    loopLengthBeats: number | null;
  };
  selectedTrack: { id: string; name: string } | null;
  songViewPublicNames: string[];
  coverage: string;
}
export type PlannerModelId = 'claude-opus-5' | 'claude-sonnet-5';
/** Which reasoning route interprets wording. Each is reported only after it actually ran. */
export type ReasoningRoute = 'rules' | 'assistant' | 'local-model' | 'anthropic';
/** What the app knows about model-backed planning. Nothing here is inferred from a test double. */
export interface ProviderStatusView {
  route: ReasoningRoute;
  /** The official Claude Code client on this Mac: installed path and sign-in state, read only. */
  assistant: {
    installed: boolean;
    path?: string;
    version?: string;
    login: 'logged_in' | 'expired' | 'not_logged_in' | 'unknown';
    model: 'sonnet' | 'opus' | 'haiku';
    lastRun?: { at: string; status: string; durationMs: number; recorded: boolean };
  };
  /** The on-device model: runtime and weights present, last run evidence. */
  local: {
    installed: boolean;
    model: string;
    revision: string;
    license: string;
    lastRun?: {
      at: string;
      status: string;
      durationMs: number;
      loadMs?: number;
      generateMs?: number;
    };
  };
  shareTrackNames: boolean;
  configured: boolean;
  enabled: boolean;
  model: PlannerModelId;
  textConsent: boolean;
  sessionSummaryConsent: boolean;
  maxRequests: number;
  maxTotalCostUsd: number;
  usage: {
    requests: number;
    costReservedUsd: number;
    inputTokens: number;
    outputTokens: number;
    verifiedCalls: number;
    lastError?: string;
  };
  state: 'off' | 'not_configured' | 'ready_untested' | 'verified' | 'exhausted';
  label: string;
}
export interface ProviderSettingsInput {
  route: ReasoningRoute;
  assistantModel: 'sonnet' | 'opus' | 'haiku';
  shareTrackNames: boolean;
  /** A new credential; omitted keeps the stored one. Never echoed back. */
  apiKey?: string;
  clearKey?: boolean;
  enabled: boolean;
  model: PlannerModelId;
  textConsent: boolean;
  sessionSummaryConsent: boolean;
  maxRequests: number;
  maxTotalCostUsd: number;
}
export interface NativeAuthorizationView {
  savedPath: string | null;
  authorized: boolean;
}
export interface HostServices {
  setMode(mode: HostMode): Promise<EngineSnapshot>;
  setNativeRoles(roles: Record<string, Role>): Promise<EngineSnapshot>;
  approveNativeCopy(): Promise<boolean>;
  nativePlayback(
    action: 'start' | 'stop' | 'status',
    range?: Range,
    taskId?: string,
  ): Promise<NativePlaybackView>;
  /** Bounded Live playback of the current source range before Apply. Never edits music. */
  nativeSourcePlayback(
    action: 'start' | 'stop' | 'status',
    range?: Range,
  ): Promise<NativePlaybackView>;
  nativeSelectionSupport(): Promise<NativeSelectionSupportView>;
  snapshot(): Promise<EngineSnapshot>;
  plan(intent: ProducerIntent): Promise<Plan>;
  /** Region + goal in, proposal or one question out. Wording is interpreted locally unless a provider is approved. */
  planRequest(request: PlanRequest): Promise<{ result: PlanRequestResult; plan?: Plan }>;
  /** Tells the desktop a pending plan request is obsolete; its interpreter may stop early. */
  cancelPlanRequest(requestId: string): Promise<{ cancelled: boolean }>;
  apply(planId: string): Promise<Task>;
  stop(taskId: string): Promise<Task>;
  restore(taskId: string): Promise<Task>;
  keep(taskId: string): Promise<Task>;
  auditioned(taskId: string): Promise<Task>;
  chooseAudio(): Promise<AudioFile | null>;
  readAudio(id: string): Promise<Uint8Array>;
  chooseFolder(): Promise<LibraryResult | null>;
  library(): Promise<LibraryResult | null>;
  catalogStatus(): Promise<CatalogSummary | null>;
  chooseCatalog(): Promise<CatalogSummary | null>;
  approveCatalogFolder(): Promise<boolean>;
  searchCatalog(query: CatalogQuery): Promise<{ total: number; items: CatalogItem[] }>;
  importCatalog(id: string): Promise<AudioFile>;
  connection(): Promise<ConnectionView>;
  preferences(): Promise<ProjectPreferences>;
  savePreferences(value: ProjectPreferences): Promise<ProjectPreferences>;
  compact(value: boolean): Promise<void>;
  exportFixture(): Promise<{ name: string } | null>;
  providerStatus(): Promise<ProviderStatusView>;
  saveProvider(value: ProviderSettingsInput): Promise<ProviderStatusView>;
  /** Whether the open Live copy is already authorized for Play original and Apply. Read-only. */
  nativeAuthorization(): Promise<NativeAuthorizationView>;
  onChanged(listener: () => void): () => void;
}
declare global {
  interface Window {
    trax: HostServices;
  }
}
export const host: HostServices = {
  setMode: (mode) => window.trax.setMode(mode),
  setNativeRoles: (roles) => window.trax.setNativeRoles(roles),
  approveNativeCopy: () => window.trax.approveNativeCopy(),
  nativePlayback: (action, range, taskId) => window.trax.nativePlayback(action, range, taskId),
  nativeSourcePlayback: (action, range) => window.trax.nativeSourcePlayback(action, range),
  nativeSelectionSupport: () => window.trax.nativeSelectionSupport(),
  snapshot: () => window.trax.snapshot(),
  plan: (i) => window.trax.plan(i),
  planRequest: (request) => window.trax.planRequest(request),
  cancelPlanRequest: (requestId) => window.trax.cancelPlanRequest(requestId),
  apply: (id) => window.trax.apply(id),
  stop: (id) => window.trax.stop(id),
  restore: (id) => window.trax.restore(id),
  keep: (id) => window.trax.keep(id),
  auditioned: (id) => window.trax.auditioned(id),
  chooseAudio: () => window.trax.chooseAudio(),
  readAudio: (id) => window.trax.readAudio(id),
  chooseFolder: () => window.trax.chooseFolder(),
  library: () => window.trax.library(),
  catalogStatus: () => window.trax.catalogStatus(),
  chooseCatalog: () => window.trax.chooseCatalog(),
  approveCatalogFolder: () => window.trax.approveCatalogFolder(),
  searchCatalog: (query) => window.trax.searchCatalog(query),
  importCatalog: (id) => window.trax.importCatalog(id),
  connection: () => window.trax.connection(),
  preferences: () => window.trax.preferences(),
  savePreferences: (value) => window.trax.savePreferences(value),
  compact: (value) => window.trax.compact(value),
  exportFixture: () => window.trax.exportFixture(),
  providerStatus: () => window.trax.providerStatus(),
  saveProvider: (value) => window.trax.saveProvider(value),
  nativeAuthorization: () => window.trax.nativeAuthorization(),
  onChanged: (listener) => window.trax.onChanged(listener),
};
