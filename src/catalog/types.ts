export interface CatalogTag {
  category: 'role' | 'kind' | 'genre' | 'key' | 'bpm' | 'context-key' | 'context-bpm' | 'pack';
  value: string;
  basis: 'filename' | 'folder' | 'header' | 'manual';
  evidence: string;
  /** Confidence in interpreting the label, not acoustic correctness. */
  confidence: number;
}
export interface CatalogAudio {
  status: 'measured-header' | 'unsupported' | 'invalid';
  container: 'wav' | 'aiff' | 'other';
  sampleRate: number | null;
  channels: number | null;
  durationSeconds: number | null;
  bits: number | null;
  detail: string;
}
export interface CatalogItem {
  id: string;
  name: string;
  pack: string;
  extension: string;
  bytes: number;
  tags: CatalogTag[];
  declaredBpm: number | null;
  declaredKey: string | null;
  audio: CatalogAudio;
  duplicateGroupId: string | null;
  duplicateCopies: number;
  availability: 'available' | 'missing';
  unknowns: string[];
}
export interface CatalogQuery {
  text?: string;
  role?: string;
  kind?: string;
  genre?: string;
  declaredBpm?: number;
  declaredKey?: string;
  limit?: number;
  offset?: number;
}
export interface CatalogSearchResult {
  total: number;
  items: CatalogItem[];
}
export interface CatalogSummary {
  available: number;
  missing: number;
  bytes: number;
  measuredHeaders: number;
  duplicateGroups: number;
  duplicateCopies: number;
  lastScan: ScanProgress | null;
}
export interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}
export interface ScanProgress {
  scanId: string;
  startedAt: string;
  finishedAt: string | null;
  state: 'running' | 'complete' | 'cancelled' | 'limited';
  visited: number;
  indexed: number;
  reused: number;
  skippedSymlinks: number;
  errors: number;
  headerBytesRead: number;
  hashBytesRead: number;
  duplicateCandidatesUnverified: number;
}
