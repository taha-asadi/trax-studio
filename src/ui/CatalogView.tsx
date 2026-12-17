import { useEffect, useRef, useState } from 'react';
import { AudioLines, Search } from 'lucide-react';
import { host, type AudioFile } from './host';
import type { CatalogItem, CatalogSummary } from '../catalog/types';
import { rankCatalogItems, type RankContext } from '../catalog/rank';

export function CatalogView({
  onImport,
  busy,
  initialQuery,
  rankContext,
}: {
  onImport: (file: AudioFile) => Promise<void>;
  busy: boolean;
  /** A query handed over from the arrangement screen (a next step); the producer can change it. */
  initialQuery?: string;
  /** The open project's situation: samples already used, tempo. Orders results, never filters. */
  rankContext?: Pick<RankContext, 'projectSampleNames' | 'tempo'>;
}) {
  const [summary, setSummary] = useState<CatalogSummary | null>(null),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const [query, setQuery] = useState(initialQuery ?? ''),
    [role, setRole] = useState(''),
    [kind, setKind] = useState(''),
    [bpm, setBpm] = useState(''),
    [key, setKey] = useState(''),
    [offset, setOffset] = useState(0);
  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery]);
  const [result, setResult] = useState<{ total: number; items: CatalogItem[] }>({
    total: 0,
    items: [],
  });
  const serial = useRef(0);
  const importing = useRef(false);
  const [pendingImport, setPendingImport] = useState(false);
  useEffect(() => {
    let alive = true;
    void host
      .catalogStatus()
      .then((x) => {
        if (alive) setSummary(x);
      })
      .catch((e) => {
        if (alive) setError(String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    const id = ++serial.current;
    if (!summary) return;
    const timer = setTimeout(() => {
      setLoading(true);
      setError('');
      void host
        .searchCatalog({
          text: query,
          role: role || undefined,
          kind: kind || undefined,
          declaredBpm: bpm ? Number(bpm) : undefined,
          declaredKey: key || undefined,
          limit: 30,
          offset,
        })
        .then((x) => {
          if (id === serial.current) setResult(x);
        })
        .catch((e) => {
          if (id === serial.current) {
            setError(String(e));
            setResult({ total: 0, items: [] });
          }
        })
        .finally(() => {
          if (id === serial.current) setLoading(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      serial.current++;
    };
  }, [query, role, kind, bpm, key, offset, summary]);
  const connect = async () => {
    if (importing.current) return;
    setError('');
    try {
      const value = await host.chooseCatalog();
      if (value) {
        serial.current++;
        setResult({ total: 0, items: [] });
        setLoading(true);
        setSummary(value);
        setOffset(0);
      }
    } catch (e) {
      setError(String(e));
    }
  };
  const change = (update: () => void) => {
    setLoading(true);
    setResult({ total: 0, items: [] });
    update();
    setOffset(0);
  };
  const ranked = rankCatalogItems(result.items, {
    query,
    role: role || undefined,
    key: key || undefined,
    ...rankContext,
  });
  return (
    <div className="catalog-panel">
      <div className="section-heading">
        <div>
          <h2>Sample catalog</h2>
          <p>
            {summary
              ? `${summary.available.toLocaleString()} files · ${summary.measuredHeaders.toLocaleString()} measured headers · ${summary.duplicateGroups.toLocaleString()} identical-file groups`
              : 'Connect an indexed sample catalog to search it here.'}
          </p>
        </div>
        <button
          className="secondary-button"
          disabled={busy || pendingImport}
          onClick={() => void connect()}
        >
          {summary ? 'Connect another catalog' : 'Connect sample catalog'}
        </button>
      </div>
      {summary && (
        <>
          <div className="catalog-filters">
            <label>
              <span>Search samples</span>
              <div className="search-field">
                <Search size={15} />
                <input
                  value={query}
                  maxLength={256}
                  placeholder="Pack, instrument, texture…"
                  onChange={(e) => change(() => setQuery(e.target.value))}
                />
              </div>
            </label>
            <label>
              Role
              <select
                aria-label="Sample role"
                value={role}
                onChange={(e) => change(() => setRole(e.target.value))}
              >
                <option value="">Any role</option>
                {[
                  'kick',
                  'bass',
                  'lead',
                  'hat',
                  'clap',
                  'snare',
                  'percussion',
                  'pad',
                  'fx',
                  'vocal',
                ].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label>
              Type
              <select
                aria-label="Sample type"
                value={kind}
                onChange={(e) => change(() => setKind(e.target.value))}
              >
                <option value="">Any type</option>
                <option value="loop">Loop</option>
                <option value="one-shot">One shot</option>
              </select>
            </label>
            <label>
              Declared BPM
              <input
                type="number"
                min={30}
                max={300}
                value={bpm}
                onChange={(e) => change(() => setBpm(e.target.value))}
              />
            </label>
            <label>
              Declared key
              <input
                value={key}
                maxLength={40}
                placeholder="F#m"
                onChange={(e) => change(() => setKey(e.target.value))}
              />
            </label>
          </div>
          <p className="quiet catalog-note">
            Role, key and BPM come from source labels. Duration and format are measured from file
            headers. Audition in context to judge fit.
          </p>
          {ranked.some((r) => r.reasons.length) && (
            <p className="quiet catalog-note">
              Ordered for this project: sounds already in the open set first, then the requested
              part, then declared tempo and key. Declared values are labels, not measurements.
            </p>
          )}
          <div className="catalog-results" aria-busy={loading}>
            {ranked.map(({ item, reasons, duplicates }) => (
              <article className="catalog-card" key={item.id}>
                <AudioLines size={19} />
                <div className="catalog-copy">
                  <strong>{item.name}</strong>
                  <p>{item.pack}</p>
                  <div className="tag-row">
                    {item.tags
                      .filter((t) => ['role', 'kind', 'genre', 'bpm', 'key'].includes(t.category))
                      .slice(0, 7)
                      .map((t) => (
                        <span key={`${t.category}:${t.value}`} title={`${t.basis}: ${t.evidence}`}>
                          {t.value}
                        </span>
                      ))}
                    {item.duplicateCopies > 1 && (
                      <span>{item.duplicateCopies} identical copies</span>
                    )}
                    {duplicates.length > 0 && (
                      <span title={duplicates.map((d) => d.pack).join(', ')}>
                        {duplicates.length} more {duplicates.length === 1 ? 'copy' : 'copies'}{' '}
                        listed here
                      </span>
                    )}
                  </div>
                  {reasons.length > 0 && (
                    <small className="rank-reasons">{reasons.slice(0, 3).join(' · ')}</small>
                  )}
                  <small>
                    {item.audio.durationSeconds?.toFixed(2) ?? '?'} seconds ·{' '}
                    {item.audio.sampleRate
                      ? `${item.audio.sampleRate / 1000} kHz`
                      : 'Unmeasured format'}{' '}
                    · {(item.bytes / 1048576).toFixed(1)} MB
                  </small>
                </div>
                <button
                  className="secondary-button"
                  disabled={
                    busy ||
                    pendingImport ||
                    loading ||
                    item.extension !== '.wav' ||
                    item.bytes > 128 * 1048576
                  }
                  onClick={() =>
                    void (async () => {
                      if (importing.current) return;
                      importing.current = true;
                      setPendingImport(true);
                      try {
                        setError('');
                        await onImport(await host.importCatalog(item.id));
                      } catch (e) {
                        setError(String(e));
                      } finally {
                        importing.current = false;
                        setPendingImport(false);
                      }
                    })()
                  }
                >
                  {item.extension === '.wav' ? 'Open in Audio' : 'Indexed only'}
                </button>
              </article>
            ))}
          </div>
          {!loading && !result.total && (
            <p className="empty-state">No matches. Try fewer filters.</p>
          )}
          <button
            className="text-button"
            onClick={() =>
              void host
                .approveCatalogFolder()
                .then((ok) => {
                  if (ok) setError('');
                })
                .catch((e) => setError(String(e)))
            }
          >
            Allow audio access to a folder
          </button>
          <div className="catalog-pages">
            <button
              className="text-button"
              disabled={offset === 0 || loading}
              onClick={() => setOffset(Math.max(0, offset - 30))}
            >
              Previous
            </button>
            <span aria-live="polite">
              {loading
                ? 'Searching…'
                : `${result.total ? offset + 1 : 0} to ${Math.min(offset + 30, result.total)} of ${result.total} samples`}
            </span>
            <button
              className="text-button"
              disabled={offset + 30 >= result.total || loading}
              onClick={() => setOffset(offset + 30)}
            >
              Next
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </div>
  );
}
