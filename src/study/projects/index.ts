import corpus from './project-corpus';
import versionCorpus from './version-studies';
import liveCoverage from './live-coverage';

export type SavedProjectStudy = (typeof corpus.projects)[number];
export type ProjectStudyRole =
  | 'kick'
  | 'bass'
  | 'snare_clap'
  | 'hats'
  | 'percussion'
  | 'vocal'
  | 'lead'
  | 'pad'
  | 'chords'
  | 'arpeggio'
  | 'effects';

export interface ProjectStudyQuery {
  text?: string;
  role?: ProjectStudyRole;
  requireLessonCandidate?: boolean;
  limit?: number;
}

/** Saved-file observations never authorize an edit or establish a producer preference. */
export function validateProjectCorpus(value: unknown): void {
  if (!value || typeof value !== 'object') throw new Error('Invalid project corpus.');
  const candidate = value as typeof corpus;
  if (
    candidate.schemaVersion !== 1 ||
    candidate.rights !== 'internal_analysis_only' ||
    candidate.learningStatus !== 'observations_only_not_human_preferences' ||
    !Array.isArray(candidate.projects) ||
    candidate.projects.length > 512
  )
    throw new Error('Invalid project corpus scope.');
  const ids = new Set<string>();
  const hashes = new Set<string>();
  for (const project of candidate.projects) {
    if (
      !project ||
      !/^project-[a-f0-9]{16}$/.test(project.id) ||
      !/^[a-f0-9]{64}$/.test(project.sha256) ||
      project.id !== `project-${project.sha256.slice(0, 16)}` ||
      ids.has(project.id) ||
      hashes.has(project.sha256) ||
      !project.source ||
      !['nitonia_external', 'nitonia_registered'].includes(project.source.rootId) ||
      typeof project.source.relativePath !== 'string' ||
      project.source.relativePath.startsWith('/') ||
      project.source.relativePath.split(/[\\/]/).includes('..') ||
      !project.source.relativePath.endsWith('.als') ||
      project.coverage?.savedStructure !== 'inspected' ||
      project.coverage.openedInLive !== false ||
      project.coverage.audioHeard !== false ||
      project.coverage.intentLearned !== false ||
      project.coverage.humanAccepted !== false ||
      project.sourceUnchanged !== true ||
      project.pluginAvailability !== 'not_verified_by_saved_file'
    )
      throw new Error('Invalid project evidence or unsupported coverage claim.');
    ids.add(project.id);
    hashes.add(project.sha256);
    for (const lesson of project.lessonCandidates) {
      if (
        lesson.relation !== 'filename_family_candidate' ||
        lesson.versionAligned !== false ||
        lesson.relativePath.startsWith('/') ||
        lesson.relativePath.split(/[\\/]/).includes('..')
      )
        throw new Error('Invalid project lesson association.');
    }
  }
}

validateProjectCorpus(corpus);
export const projectStudySummary = Object.freeze({
  ...corpus.counts,
  learningStatus: corpus.learningStatus,
  coverageMeaning: 'Saved structure at import. Live observation and human listening are separate.',
});

/** Returns source-linked examples. Ranking reflects search relevance, never musical quality. */
export function findProjectStudies(query: ProjectStudyQuery = {}): SavedProjectStudy[] {
  const words = (query.text ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean).slice(0, 16);
  const limit = Math.max(
    1,
    Math.min(20, Number.isFinite(query.limit) ? Math.floor(query.limit!) : 8),
  );
  return corpus.projects
    .filter((project) => {
      if (query.requireLessonCandidate && !project.lessonCandidates.length) return false;
      if (query.role && !(project.nameInferredRoles as Record<string, number>)[query.role])
        return false;
      const searchable =
        `${project.title} ${project.family} ${project.source.relativePath} ${project.pluginNames.join(' ')}`.toLocaleLowerCase();
      return words.every((word) => searchable.includes(word));
    })
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((project) => structuredClone(project));
}

export function getProjectStudy(id: string): SavedProjectStudy | undefined {
  const project = corpus.projects.find((entry) => entry.id === id);
  return project ? structuredClone(project) : undefined;
}

/** Compact comparisons retain uncertainty even where aggregate counts happen to match. */
export function findProjectVersionStudies(text = '') {
  const query = text.toLocaleLowerCase().trim();
  return versionCorpus.studies
    .filter((study) => !query || study.family.toLocaleLowerCase().includes(query))
    .map((study) => structuredClone(study));
}

for (const study of versionCorpus.studies) {
  if (
    study.evidenceKind !== 'saved_structure_observed' ||
    study.intentVerified !== false ||
    study.musicalQualityJudged !== false ||
    !study.openQuestions.length
  )
    throw new Error('Version study must retain uncertainty and open questions.');
  for (const state of study.states) {
    const project = getProjectStudy(state.projectId);
    if (
      !project ||
      project.sha256 !== state.sha256 ||
      project.trackCount !== state.trackCount ||
      project.arrangementClipCount !== state.arrangementClipCount
    )
      throw new Error('Version study does not match its verified source snapshot.');
  }
}

/** Historical verified opening evidence, not a claim about the current Live window. */
export const projectLiveStudySummary = Object.freeze({ ...liveCoverage.summary });

export function getProjectLiveCoverage(projectId: string) {
  const observation = liveCoverage.projects.find((p) => p.projectId === projectId);
  return observation ? structuredClone(observation) : undefined;
}

const liveIds = new Set<string>();
for (const observation of liveCoverage.projects) {
  const project = getProjectStudy(observation.projectId);
  if (
    !project ||
    project.sha256 !== observation.sourceSha256 ||
    liveIds.has(observation.projectId) ||
    observation.evidenceKind !== 'live_metadata_observed' ||
    observation.openedInLive !== true ||
    observation.savedPathMatchedCopy !== true ||
    observation.sourceUnchanged !== true ||
    observation.notesVerified !== false ||
    observation.routingVerified !== false ||
    observation.automationVerified !== false ||
    observation.audioHeard !== false ||
    observation.humanAccepted !== false ||
    !observation.sourceEvidence.startsWith('artifacts/project-studies/live-observations/') ||
    observation.sourceEvidence.split(/[\\/]/).includes('..')
  )
    throw new Error('Live project coverage does not match verified metadata evidence.');
  liveIds.add(observation.projectId);
}
if (liveCoverage.summary.openedInLive !== liveIds.size)
  throw new Error('Live project coverage count does not match observation identities.');
