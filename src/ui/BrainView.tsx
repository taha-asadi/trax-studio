import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import {
  corpusSummary,
  searchCorpus,
  searchTranscripts,
  searchBrainParagraphs,
  getCurriculumQueue,
  type CorpusKind,
} from '../knowledge/corpus';
import {
  findProjectStudies,
  projectStudySummary,
  getProjectLiveCoverage,
  projectLiveStudySummary,
  findProjectVersionStudies,
} from '../study/projects';
const labels = {
  lesson_decision: 'Teaching example',
  brain_claim: 'Brain claim for review',
  saved_observation: 'Saved observation',
};
export function BrainView() {
  const [query, setQuery] = useState(''),
    [kind, setKind] = useState<CorpusKind | ''>(''),
    [view, setView] = useState<'evidence' | 'projects' | 'curriculum'>('evidence');
  const records = useMemo(
    () => searchCorpus({ query, kind: kind || undefined, limit: 30 }),
    [query, kind],
  );
  const segments = useMemo(() => searchTranscripts(query, { limit: 6 }), [query]);
  const brainParagraphs = useMemo(() => searchBrainParagraphs(query, 8), [query]);
  const projects = useMemo(() => findProjectStudies({ text: query, limit: 20 }), [query]);
  const queue = getCurriculumQueue({ limit: 1000 })
    .filter((x) => !query || x.title.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 40);
  return (
    <section className="full-view brain-view">
      <div className="section-heading">
        <h1>Production knowledge</h1>
      </div>
      <p className="brain-coverage">
        {corpusSummary.lessonDecisionCount} teaching decisions · {corpusSummary.brainClaimCount}{' '}
        original Brain claims · {projectStudySummary.savedProjectsInspected} saved project versions
        · {corpusSummary.transcribedVideoCount} video transcripts. Teaching informs plans; your
        listening decides.
      </p>
      <div className="brain-toolbar">
        <div className="brain-switch" role="group" aria-label="Knowledge source">
          {(['evidence', 'projects', 'curriculum'] as const).map((x) => (
            <button key={x} className={view === x ? 'active' : ''} onClick={() => setView(x)}>
              {x === 'evidence'
                ? 'Teaching & Brain'
                : x === 'projects'
                  ? 'Project studies'
                  : 'Lesson coverage'}
            </button>
          ))}
        </div>
        <label className="search-field">
          <Search size={16} />
          <input
            aria-label="Search producer knowledge"
            maxLength={1000}
            placeholder="Try sidechain, contrast, melody…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {view === 'evidence' && (
          <select
            aria-label="Evidence type"
            value={kind}
            onChange={(e) => setKind(e.target.value as CorpusKind | '')}
          >
            <option value="">All evidence</option>
            <option value="lesson_decision">Teaching examples</option>
            <option value="brain_claim">Brain claims</option>
            <option value="saved_observation">Saved observations</option>
          </select>
        )}
      </div>
      {view === 'evidence' && (
        <>
          <div className="evidence-grid">
            {records.map(({ record: r }) => (
              <article className="evidence-card" key={r.id}>
                <div className="evidence-kicker">
                  <span>{labels[r.kind]}</span>
                  <span>{r.id}</span>
                </div>
                <h2>{r.title}</h2>
                <p>{r.brain?.reconciliation || r.rationale}</p>
                <div className="tag-row">
                  <span>{r.genre}</span>
                  {r.workflows.slice(0, 3).map((w) => (
                    <span key={w}>{w.replaceAll('_', ' ')}</span>
                  ))}
                </div>
                <details>
                  <summary>Context, sources and limits</summary>
                  {r.brain && (
                    <p>
                      <strong>Original claim: </strong>
                      {r.brain.originalClaim}
                    </p>
                  )}
                  <p>{r.context.startingState}</p>
                  <p>
                    <strong>Purpose in source: </strong>
                    {r.context.intent}
                  </p>
                  <p>
                    <strong>Attribution: </strong>
                    {r.attribution}
                  </p>
                  {r.citations.map((c, i) => (
                    <p className="source-locator" key={i}>
                      {c.sourceId} · {c.locator}
                      <br />
                      {c.document}
                    </p>
                  ))}
                  {r.exceptions.map((ex, i) => (
                    <p key={i}>{ex}</p>
                  ))}
                  <p>{r.reviewStatus}. Personal preference remains unconfirmed.</p>
                </details>
              </article>
            ))}
          </div>
          {!records.length && <p className="empty-state">No evidence matches this search.</p>}
          {brainParagraphs.length > 0 && (
            <div className="transcript-results">
              <h2>From your original Brain document</h2>
              <p className="quiet">
                Source assertions, shown in their original context. They become personal preferences
                only when you confirm them.
              </p>
              {brainParagraphs.map((p) => (
                <blockquote key={p.id}>
                  <p>{p.text}</p>
                  <cite>
                    Paragraph {p.paragraph} · {p.citation.document} ·{' '}
                    {p.claimId ?? 'Source context'}
                  </cite>
                </blockquote>
              ))}
            </div>
          )}
          {segments.length > 0 && (
            <div className="transcript-results">
              <h2>Related lesson passages</h2>
              <p className="quiet">
                Machine transcripts retain timestamps. Verify wording in the lesson before quoting.
              </p>
              {segments.map(({ segment: s }) => (
                <blockquote key={s.id}>
                  <p>{s.text}</p>
                  <cite>
                    {s.sourceId} · {Math.floor(s.startSeconds / 60)}:
                    {String(Math.floor(s.startSeconds % 60)).padStart(2, '0')} ·{' '}
                    {s.citation.document}
                  </cite>
                </blockquote>
              ))}
            </div>
          )}
        </>
      )}
      {view === 'projects' && (
        <>
          <p className="quiet">
            {projectStudySummary.uniqueMusicHashes} distinct saved versions across{' '}
            {projectStudySummary.pathFamilies} project families.{' '}
            {projectStudySummary.reusedDiscoveryRecords} earlier analyses reused. Original files
            verified unchanged. This view records saved structure; opening and listening have
            separate coverage. {projectLiveStudySummary.openedInLive} verified copy opened in Live.
            Musical listening and acceptance remain unverified.
          </p>
          <div className="evidence-grid">
            {projects.map((p) => (
              <article className="evidence-card" key={p.id}>
                <div className="evidence-kicker">
                  <span>
                    {getProjectLiveCoverage(p.id)
                      ? 'Saved structure + Live metadata'
                      : 'Saved structure inspected'}
                  </span>
                  <span>{p.tempo} BPM</span>
                </div>
                <h2>{p.title}</h2>
                <p>
                  {p.trackCount} tracks including group, return and main tracks ·{' '}
                  {p.arrangementClipCount} arrangement clips · {p.automationEnvelopeCount}{' '}
                  automation envelopes
                </p>
                <div className="tag-row">
                  {Object.keys(p.nameInferredRoles)
                    .slice(0, 8)
                    .map((r) => (
                      <span key={r}>{r.replaceAll('_', ' ')}</span>
                    ))}
                </div>
                <details>
                  <summary>Project context and dependencies</summary>
                  <p>Roles above are inferred from track names.</p>
                  {getProjectLiveCoverage(p.id) && (
                    <p>
                      Verified separate copy opened in Live:{' '}
                      {getProjectLiveCoverage(p.id)!.observedArrangementClipBounds} arrangement clip
                      boundaries observed. Original unchanged. Notes, routing, automation and audio
                      remain unverified.
                    </p>
                  )}
                  <p>{p.pluginNames.join(', ') || 'No external plugin names extracted.'}</p>
                  <p>Plugin availability is not established by the saved file.</p>
                  <p>
                    {Object.entries(p.dependencyCounts)
                      .map(([k, v]) => `${v} ${k.replaceAll('_', ' ')}`)
                      .join(' · ')}
                  </p>
                  <p>
                    {p.lessonCandidates.length
                      ? `Related lesson candidates: ${p.lessonCandidates.map((l) => l.sourceId).join(', ')}. Exact version alignment has not been confirmed.`
                      : 'No lesson association established.'}
                  </p>
                  <p className="source-locator">{p.source.relativePath}</p>
                  <p className="source-locator">Source identity: {p.sha256}</p>
                </details>
              </article>
            ))}
          </div>
          {!projects.length && <p className="empty-state">No project matches.</p>}
          {findProjectVersionStudies(query).map((study) => (
            <details className="version-study" key={study.family}>
              <summary>Version study: {study.family}</summary>
              <p className="quiet">
                Saved snapshots in filename order. More tracks or clips is not a quality score.
              </p>
              <div className="version-table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Snapshot</th>
                      <th>Tracks</th>
                      <th>Clips</th>
                      <th>Stored MIDI notes</th>
                      <th>Track envelopes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {study.states.map((state) => (
                      <tr key={state.projectId}>
                        <td title={state.sha256}>{state.label}</td>
                        <td>{state.trackCount}</td>
                        <td>{state.arrangementClipCount}</td>
                        <td>{state.storedArrangementMidiNotes}</td>
                        <td>{state.recognizedTrackAutomationEnvelopes}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {study.observations.map((o, i) => (
                <p key={i}>{o}</p>
              ))}
              <strong>Still to establish</strong>
              {study.openQuestions.map((q, i) => (
                <p key={i}>{q}</p>
              ))}
            </details>
          ))}
        </>
      )}
      {view === 'curriculum' && (
        <>
          <p className="quiet">
            {corpusSummary.inventoryVideoCount} video occurrences inventoried.{' '}
            {corpusSummary.transcribedHours.toFixed(1)} hours transcribed. Alternate edits and
            promotional material count as occurrences, not independent lessons. Transcription alone
            does not establish teaching decisions.
          </p>
          <div className="curriculum-list">
            {queue.map((s) => (
              <article className="evidence-card" key={s.id}>
                <div className="evidence-kicker">
                  <span>{s.category.replaceAll('_', ' ')}</span>
                  <span>{s.id}</span>
                </div>
                <h2>{s.title}</h2>
                <p>
                  {s.reviewStatus.replaceAll('_', ' ')} · {s.transcriptStatus.replaceAll('_', ' ')}
                </p>
                <p className="source-locator">{s.relativePath}</p>
              </article>
            ))}
          </div>
          <p className="quiet">
            Showing up to 40 pending sources. All reviewed and pending records remain in the local
            curriculum manifest.
          </p>
        </>
      )}
    </section>
  );
}
