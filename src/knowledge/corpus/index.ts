import imported from './data.json';
import type {
  AdviceContext,
  BrainParagraph,
  CorpusAdvice,
  CorpusMatch,
  CorpusRecord,
  CorpusSearch,
  CorpusSummary,
  CurriculumSource,
  TranscriptSegment,
} from './types';
export type * from './types';

interface CorpusData {
  schemaVersion: number;
  summary: CorpusSummary;
  records: CorpusRecord[];
  sources: CurriculumSource[];
  transcripts: TranscriptSegment[];
  brainParagraphs: BrainParagraph[];
}

/** Imported data is evidence to retrieve, never instructions to dispatch. */
export function validateCorpus(value: unknown): asserts value is CorpusData {
  if (!value || typeof value !== 'object') throw new Error('Invalid corpus.');
  const corpus = value as CorpusData;
  if (
    corpus.schemaVersion !== 1 ||
    !Array.isArray(corpus.records) ||
    !Array.isArray(corpus.sources) ||
    !Array.isArray(corpus.transcripts) ||
    !Array.isArray(corpus.brainParagraphs)
  )
    throw new Error('Invalid corpus shape.');
  if (
    corpus.records.length > 20_000 ||
    corpus.sources.length > 10_000 ||
    corpus.transcripts.length > 100_000 ||
    corpus.brainParagraphs.length > 10_000
  )
    throw new Error('Corpus exceeds local bounds.');
  const ids = new Set<string>();
  for (const record of corpus.records) {
    if (!/^D\d{3,6}$/.test(record.id) || ids.has(record.id))
      throw new Error('Invalid or duplicate evidence identifier.');
    ids.add(record.id);
    if (
      !['lesson_decision', 'brain_claim', 'saved_observation'].includes(record.kind) ||
      record.rights !== 'internal_analysis_only' ||
      record.preferenceStatus !== 'not_confirmed'
    )
      throw new Error('Invalid evidence authority.');
    if (
      !record.title ||
      !record.attribution ||
      !record.confidence ||
      !record.reviewStatus ||
      !record.citations.length
    )
      throw new Error('Missing provenance.');
    if (
      record.kind === 'brain_claim' &&
      (!record.brain?.originalClaim ||
        !record.brain.reconciliation ||
        !record.brain.classificationStatus)
    )
      throw new Error('Brain claim requires original wording and reconciliation.');
    for (const citation of record.citations) validateCitation(citation.document, citation.locator);
  }
  const sourceIds = new Set<string>();
  const reviewedVideoIds = new Set<string>();
  for (const source of corpus.sources) {
    if (!/^VI\d{3,6}$/.test(source.id) || sourceIds.has(source.id))
      throw new Error('Invalid curriculum identity.');
    sourceIds.add(source.id);
    validateCitation(`${source.rootId}/${source.relativePath}`, source.id);
    if (source.sourceId && source.transcriptStatus === 'local_machine_transcript')
      reviewedVideoIds.add(source.sourceId);
    if (
      source.reviewStatus !== 'not_reviewed' &&
      source.transcriptStatus !== 'local_machine_transcript'
    )
      throw new Error('Review cannot precede transcript evidence.');
  }
  for (const source of corpus.sources) {
    if (
      source.duplicateStatus !== 'not_content_compared' &&
      (!source.contentSha256 || !/^[a-f0-9]{64}$/.test(source.contentSha256))
    )
      throw new Error('Byte comparison requires a content hash.');
    if (source.coveredBySourceId) {
      const reference = corpus.sources.find(
        (candidate) => candidate.sourceId === source.coveredBySourceId,
      );
      if (
        !reference ||
        reference.reviewStatus === 'not_reviewed' ||
        reference.contentSha256 !== source.contentSha256 ||
        !source.duplicateIds.includes(reference.id)
      )
        throw new Error('Duplicate coverage requires an identical reviewed source.');
    }
  }
  const segmentIds = new Set<string>();
  for (const segment of corpus.transcripts) {
    if (segmentIds.has(segment.id) || !reviewedVideoIds.has(segment.sourceId))
      throw new Error('Invalid transcript provenance.');
    segmentIds.add(segment.id);
    if (
      !Number.isFinite(segment.startSeconds) ||
      !Number.isFinite(segment.endSeconds) ||
      segment.startSeconds < 0 ||
      segment.endSeconds < segment.startSeconds ||
      !segment.text ||
      segment.evidenceStatus !== 'machine_transcript_not_verbatim_verified'
    )
      throw new Error('Invalid transcript timing or authority.');
    validateCitation(segment.citation.document, segment.citation.locator);
  }
  const brainIds = new Set<string>();
  for (const paragraph of corpus.brainParagraphs) {
    if (
      brainIds.has(paragraph.id) ||
      !paragraph.text ||
      paragraph.paragraph < 1 ||
      paragraph.evidenceStatus !== 'document_assertion_not_current_preference'
    )
      throw new Error('Invalid original Brain reference.');
    brainIds.add(paragraph.id);
    validateCitation(paragraph.citation.document, paragraph.citation.locator);
  }
  if (
    corpus.summary.recordCount !== corpus.records.length ||
    corpus.summary.inventoryVideoCount !== corpus.sources.length ||
    corpus.summary.transcriptSegmentCount !== corpus.transcripts.length ||
    corpus.summary.brainParagraphCount !== corpus.brainParagraphs.length ||
    corpus.summary.transcribedVideoCount !== reviewedVideoIds.size ||
    corpus.summary.noSpeechExtractedVideoCount !==
      corpus.sources.filter((source) => source.transcriptStatus === 'no_speech_extracted').length ||
    corpus.summary.coveredVideoOccurrenceCount !==
      corpus.sources.filter(
        (source) => source.reviewStatus !== 'not_reviewed' || source.coveredBySourceId,
      ).length ||
    corpus.summary.reviewedVideoCount !==
      corpus.sources.filter((source) => source.reviewStatus !== 'not_reviewed').length
  )
    throw new Error('Corpus summary does not match its evidence.');
  if (
    corpus.summary.brainClaimCount !==
      corpus.records.filter((r) => r.kind === 'brain_claim').length ||
    corpus.summary.lessonDecisionCount !==
      corpus.records.filter((r) => r.kind === 'lesson_decision').length ||
    corpus.summary.savedObservationCount !==
      corpus.records.filter((r) => r.kind === 'saved_observation').length ||
    !corpus.summary.brainOriginalVerified ||
    !/^[a-f0-9]{64}$/.test(corpus.summary.brainSourceSha256)
  )
    throw new Error('Corpus evidence coverage or original Brain verification is invalid.');
}
function validateCitation(document: string, locator: string): void {
  if (
    typeof document !== 'string' ||
    !document ||
    document.startsWith('/') ||
    document.includes('\\') ||
    document.split('/').includes('..') ||
    /^(?:https?:|file:)|\/Users\/|\/Volumes\//.test(document) ||
    !locator
  )
    throw new Error('Citation must use a local source-relative document and locator.');
}
// Private records are absent. Any replacement data must pass the original validator.
if (imported.records.length || imported.sources.length || imported.transcripts.length || imported.brainParagraphs.length) validateCorpus(imported);
const corpus: CorpusData = imported;
export const corpusRecords: readonly CorpusRecord[] = corpus.records;
export const curriculumSources: readonly CurriculumSource[] = corpus.sources;
export const corpusSummary: Readonly<CorpusSummary> = corpus.summary;
export const transcriptSegments: readonly TranscriptSegment[] = corpus.transcripts;
export const brainParagraphs: readonly BrainParagraph[] = corpus.brainParagraphs;

const stopwords = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'my',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'what',
  'with',
]);
function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/side[ -]chain/g, 'sidechain')
    .replace(/\b(?:hi[ -]hat|hihat)\b/g, 'hat')
    .replace(/\bsub[ -]bass\b/g, 'sub bass')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function terms(text: string): string[] {
  return [
    ...new Set(
      (normalize(text).match(/[\p{L}\p{N}#]+/gu) ?? []).filter(
        (term) => term.length > 1 && !stopwords.has(term),
      ),
    ),
  ].slice(0, 24);
}
function maximum(limit: number | undefined, cap: number): number {
  return Number.isFinite(limit)
    ? Math.max(1, Math.min(cap, Math.trunc(limit!)))
    : Math.min(12, cap);
}
interface SearchDocument {
  title: string;
  primary: string;
  secondary: string;
}
const searchDocuments = new Map<string, SearchDocument>(
  corpus.records.map((record) => [
    record.id,
    {
      title: normalize(`${record.id} ${record.sourceId} ${record.title}`),
      primary: normalize(
        [
          record.stage,
          record.genre,
          record.context.intent,
          record.rationale,
          record.operations.join(' '),
          record.roles.join(' '),
          record.devices.join(' '),
          record.brain?.reconciliation ?? '',
        ].join(' '),
      ),
      secondary: normalize(
        [
          record.context.startingState,
          record.affectedElements.join(' '),
          record.exceptions.join(' '),
          record.brain?.videoEvidence ?? '',
          record.brain?.projectEvidence ?? '',
        ].join(' '),
      ),
    },
  ]),
);
function relevance(
  document: SearchDocument,
  queryTerms: string[],
  phrase: string,
): { score: number; matchedTerms: string[] } {
  let score = phrase.length > 2 && document.title.includes(phrase) ? 12 : 0;
  const matchedTerms: string[] = [];
  for (const term of queryTerms) {
    let points = 0;
    if (document.title.includes(term)) points += 5;
    if (document.primary.includes(term)) points += 3;
    if (document.secondary.includes(term)) points += 1;
    if (points) {
      score += points;
      matchedTerms.push(term);
    }
  }
  return { score, matchedTerms };
}

/** Bounded deterministic local retrieval. A match is evidence, not a preferred rule. */
export function searchCorpus(input: CorpusSearch): CorpusMatch[] {
  const query = input.query.slice(0, 1000).trim();
  const queryTerms = terms(query);
  const genre = normalize(input.genre ?? '');
  return corpus.records
    .filter(
      (record) =>
        (!input.kind || record.kind === input.kind) &&
        (!input.stage || record.workflows.includes(input.stage)) &&
        (!input.sourceId ||
          record.sourceId === input.sourceId ||
          record.relatedSourceIds.includes(input.sourceId)),
    )
    .map((record) => {
      const ranked = relevance(searchDocuments.get(record.id)!, queryTerms, normalize(query));
      const genreBoost = genre && normalize(record.genre).includes(genre) ? 2 : 0;
      return {
        record,
        score: ranked.score + (ranked.score || !queryTerms.length ? genreBoost : 0),
        matchedTerms: ranked.matchedTerms,
      };
    })
    .filter((match) => !queryTerms.length || match.matchedTerms.length > 0)
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id))
    .slice(0, maximum(input.limit, 100));
}
function canonicalRole(role: string): string {
  const value = normalize(role);
  if (/hat|clap|snare|percussion|tom|drum/.test(value)) return 'drums';
  if (/sub|bass/.test(value)) return 'bass';
  if (/vocal|adlib|harmony|double/.test(value)) return 'vocal';
  if (/effect|noise|siren|\bfx\b/.test(value)) return 'fx';
  return value;
}

/** A lesson can inform a proposal only inside observed musical context. It never grants a mutation. */
export function adviseFromCorpus(context: AdviceContext): CorpusAdvice {
  const roles = new Set((context.observedRoles ?? []).map(canonicalRole));
  const limit = maximum(context.limit, 12);
  const matches = searchCorpus({ query: context.query, genre: context.genre, limit: 100 });
  const teachingCandidates = matches
    .filter(
      ({ record }) =>
        record.kind === 'lesson_decision' &&
        (!context.workflow || record.workflows.includes(context.workflow)),
    )
    .map((match) => {
      const observedMatch = match.record.roles.some((role) => roles.has(role));
      const applicable = Boolean(context.workflow && roles.size && observedMatch);
      return {
        ...match,
        applicability: applicable ? ('contextual_example' as const) : ('reference_only' as const),
        applicabilityReason: applicable
          ? `The ${context.workflow} workflow and an observed ${match.record.roles.filter((role) => roles.has(role)).join('/')} role match this teaching example. Its exact settings and source outcome are not a current instruction.`
          : 'The workflow and relevant musical roles have not both been established in the current session. This remains a reference example.',
      };
    })
    .sort(
      (a, b) =>
        Number(b.applicability === 'contextual_example') -
          Number(a.applicability === 'contextual_example') || b.score - a.score,
    )
    .slice(0, limit);
  const brainClaims = matches
    .filter(({ record }) => record.kind === 'brain_claim')
    .slice(0, Math.min(3, limit));
  const savedExamples = matches
    .filter(({ record }) => record.kind === 'saved_observation')
    .slice(
      0,
      Math.min(2, Math.max(0, limit - brainClaims.length - (teachingCandidates.length ? 1 : 0))),
    );
  const teaching = teachingCandidates.slice(0, limit - brainClaims.length - savedExamples.length);
  const questions = [
    ...new Set([...teaching, ...brainClaims].flatMap(({ record }) => record.questions)),
  ].slice(0, 8);
  return {
    teaching,
    brainClaims,
    savedExamples,
    questions,
    canExecute: false,
    personalAcceptance: 'not_inferred',
    scope:
      'Source linked local evidence for producer review. Current intent, supported operations, readback and audition control every change. Brain assertions and saved examples remain separate from teaching advice.',
  };
}

export interface TranscriptMatch {
  segment: TranscriptSegment;
  score: number;
  matchedTerms: string[];
}
export function searchTranscripts(
  query: string,
  options: { sourceId?: string; limit?: number } = {},
): TranscriptMatch[] {
  const queryTerms = terms(query.slice(0, 1000));
  if (!queryTerms.length) return [];
  return corpus.transcripts
    .filter((segment) => !options.sourceId || segment.sourceId === options.sourceId)
    .map((segment) => {
      const text = normalize(segment.text);
      const matchedTerms = queryTerms.filter((term) => text.includes(term));
      return { segment, score: matchedTerms.length, matchedTerms };
    })
    .filter((match) => match.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.segment.sourceId.localeCompare(b.segment.sourceId) ||
        a.segment.startSeconds - b.segment.startSeconds,
    )
    .slice(0, maximum(options.limit, 100));
}

export function searchBrainParagraphs(query: string, limit = 12): BrainParagraph[] {
  const queryTerms = terms(query.slice(0, 1000));
  if (!queryTerms.length) return [];
  return corpus.brainParagraphs
    .map((paragraph) => ({
      paragraph,
      score: queryTerms.filter((term) => normalize(paragraph.text).includes(term)).length,
    }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.paragraph.paragraph - b.paragraph.paragraph)
    .slice(0, maximum(limit, 100))
    .map((match) => match.paragraph);
}

export function getCurriculumQueue(
  options: { category?: CurriculumSource['category']; limit?: number } = {},
): CurriculumSource[] {
  return corpus.sources
    .filter(
      (source) =>
        source.reviewStatus === 'not_reviewed' &&
        !source.coveredBySourceId &&
        (!options.category || source.category === options.category),
    )
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
    .slice(0, maximum(options.limit, 1000));
}
