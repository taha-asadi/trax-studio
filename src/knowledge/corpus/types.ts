export type CorpusKind = 'lesson_decision' | 'brain_claim' | 'saved_observation';
export type StudyWorkflow =
  | 'develop'
  | 'intro'
  | 'outro'
  | 'contrast'
  | 'automation'
  | 'sound_design'
  | 'mix'
  | 'organization';

export interface SourceCitation {
  sourceId: string;
  document: string;
  locator: string;
  startSeconds?: number;
  endSeconds?: number;
}

export interface CorpusRecord {
  id: string;
  sourceId: string;
  kind: CorpusKind;
  title: string;
  genre: string;
  stage: string;
  workflows: StudyWorkflow[];
  roles: string[];
  context: { startingState: string; intent: string; protectedElements: string };
  rationale: string;
  operations: string[];
  affectedElements: string[];
  devices: string[];
  outcome: string;
  sourceAcceptance: string;
  attribution: string;
  confidence: string;
  evidenceClasses: string[];
  reviewStatus: string;
  intentionStatus: string;
  rights: 'internal_analysis_only';
  sourceRights: string;
  preferenceStatus: 'not_confirmed';
  exceptions: string[];
  questions: string[];
  citations: SourceCitation[];
  relatedSourceIds: string[];
  brain?: {
    ruleId: string;
    paragraph: number;
    originalClaim: string;
    classification: string;
    classificationStatus: string;
    videoEvidence: string;
    projectEvidence: string;
    reconciliation: string;
  };
}

export type CurriculumCategory =
  | 'reviewed_course'
  | 'reviewed_transcript'
  | 'primary_course_pending'
  | 'short_technique_pending'
  | 'alternate_edition_pending'
  | 'course_context_pending'
  | 'promotion_or_other_pending'
  | 'external_reference_pending';

export interface CurriculumSource {
  id: string;
  sourceId: string | null;
  title: string;
  rootId: string;
  relativePath: string;
  bytes: number;
  category: CurriculumCategory;
  classificationBasis: 'existing_review' | 'transcript_review' | 'filename_and_folder_only';
  reviewStatus:
    | 'transcript_and_selected_frames_reviewed'
    | 'transcript_reviewed'
    | 'transcript_only_review'
    | 'not_reviewed';
  reviewedFrameCount: number;
  transcriptStatus: 'local_machine_transcript' | 'no_speech_extracted' | 'not_transcribed';
  durationSeconds: number | null;
  transcriptCitation: SourceCitation | null;
  possibleEditionFamily: string;
  duplicateStatus: 'not_content_compared' | 'byte_verified_duplicate' | 'byte_verified_unique';
  contentSha256: string | null;
  duplicateIds: string[];
  coveredBySourceId: string | null;
  priority: number;
}

export interface TranscriptSegment {
  id: string;
  sourceId: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
  citation: SourceCitation;
  evidenceStatus: 'machine_transcript_not_verbatim_verified';
}

export interface BrainParagraph {
  id: string;
  paragraph: number;
  text: string;
  claimId: string | null;
  citation: SourceCitation;
  evidenceStatus: 'document_assertion_not_current_preference';
}

export interface CorpusSummary {
  recordCount: number;
  lessonDecisionCount: number;
  brainClaimCount: number;
  savedObservationCount: number;
  inventoryVideoCount: number;
  transcribedVideoCount: number;
  noSpeechExtractedVideoCount: number;
  byteVerifiedDuplicateGroups: number;
  coveredVideoOccurrenceCount: number;
  reviewedVideoCount: number;
  transcriptionOnlyVideoCount: number;
  transcribedHours: number;
  transcriptSegmentCount: number;
  brainParagraphCount: number;
  unprocessedVideoCount: number;
  primaryUnprocessedCount: number;
  shortTechniqueCandidateCount: number;
  categoryCounts: Record<CurriculumCategory, number>;
  brainSourceSha256: string;
  brainOriginalVerified: boolean;
  sourceVersion: string;
  limits: string[];
}

export interface CorpusSearch {
  query: string;
  kind?: CorpusKind;
  genre?: string;
  stage?: StudyWorkflow;
  sourceId?: string;
  limit?: number;
}
export interface CorpusMatch {
  record: CorpusRecord;
  score: number;
  matchedTerms: string[];
}
export interface AdviceContext {
  query: string;
  workflow?: StudyWorkflow;
  genre?: string;
  observedRoles?: string[];
  limit?: number;
}
export interface ContextualTeaching extends CorpusMatch {
  applicability: 'contextual_example' | 'reference_only';
  applicabilityReason: string;
}
export interface CorpusAdvice {
  teaching: ContextualTeaching[];
  brainClaims: CorpusMatch[];
  savedExamples: CorpusMatch[];
  questions: string[];
  canExecute: false;
  personalAcceptance: 'not_inferred';
  scope: string;
}
