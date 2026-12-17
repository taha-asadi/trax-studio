import type { Role, Session } from '../contracts';
import type { CatalogItem } from './types';

/**
 * Goal-aware ranking of catalog results. The catalog answers a bounded query; this orders the
 * answer for the producer's situation: sounds already used in the open project first, then the
 * requested part, then declared tempo and key closeness. Declared values are file-name
 * declarations, never measurements; unpitched percussion is never pushed down for lacking a
 * key; identical files stay grouped, never deleted or moved. A rank is a candidate order, not a
 * promise of musical compatibility.
 */
export interface RankContext {
  /** What the producer is looking for, in their words (also used for the catalog query). */
  query?: string;
  /** The part they want, when known (from a next step or the role filter). */
  role?: Role | string;
  /** Sample names or asset ids the open project already uses, from the session's audio clips. */
  projectSampleNames?: string[];
  /** The session tempo; a declared tempo within a few BPM ranks higher. */
  tempo?: number;
  /** A declared key to prefer, when the producer states one; never inferred from audio. */
  key?: string;
}
export interface RankedItem {
  item: CatalogItem;
  score: number;
  /** Human-readable reasons in rank order, producer-facing. */
  reasons: string[];
  /** Other identical copies collapsed under this item. */
  duplicates: CatalogItem[];
}
const percussive = new Set(['kick', 'hats', 'percussion', 'drums', 'snare', 'clap', 'perc']);

export function projectSampleNames(session: Session): string[] {
  return [
    ...new Set(
      session.clips
        .filter((c) => c.kind === 'audio')
        .flatMap((c) =>
          [c.audio?.sampleName, c.name].filter((v): v is string => !!v && v !== 'sample'),
        ),
    ),
  ];
}
function normalise(value: string): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function tags(item: CatalogItem, category: string): string[] {
  return item.tags.filter((t) => t.category === category).map((t) => t.value.toLowerCase());
}
function keyMatches(declared: string | null, wanted: string): boolean {
  if (!declared) return false;
  const a = normalise(declared).replace(/\s+/g, '');
  const b = normalise(wanted).replace(/\s+/g, '');
  return a === b || a.startsWith(b) || b.startsWith(a);
}

export function rankCatalogItems(items: CatalogItem[], context: RankContext): RankedItem[] {
  const project = new Set((context.projectSampleNames ?? []).map(normalise));
  const wantedRole = context.role ? String(context.role).toLowerCase() : undefined;
  const words = context.query ? normalise(context.query).split(' ').filter(Boolean) : [];
  const scored = new Map<string, RankedItem>();
  for (const item of items) {
    let score = 0;
    const reasons: string[] = [];
    if (item.availability !== 'available') {
      score -= 100;
      reasons.push('file missing at its indexed location');
    }
    const name = normalise(item.name);
    const inProject =
      project.has(name) || [...project].some((p) => p && (name === p || p.endsWith(name)));
    if (inProject) {
      score += 50;
      reasons.push('already used in the open project');
    }
    const roleTags = tags(item, 'role');
    if (wantedRole && roleTags.includes(wantedRole)) {
      score += 30;
      reasons.push(`tagged as ${wantedRole}`);
    } else if (wantedRole && roleTags.length && !roleTags.includes(wantedRole)) {
      score -= 10;
    }
    const hit = words.filter((w) => name.includes(w) || item.pack.toLowerCase().includes(w));
    if (hit.length) {
      score += 5 * hit.length;
      reasons.push(`matches “${hit.join(' ')}”`);
    }
    if (context.tempo && item.declaredBpm !== null) {
      const distance = Math.abs(item.declaredBpm - context.tempo);
      if (distance <= 2) {
        score += 12;
        reasons.push(`declares ${item.declaredBpm} BPM (project ${context.tempo})`);
      } else if (distance <= 6) {
        score += 5;
        reasons.push(`declares ${item.declaredBpm} BPM, near the project tempo`);
      }
    }
    const percussiveItem =
      roleTags.some((r) => percussive.has(r)) || (wantedRole ? percussive.has(wantedRole) : false);
    if (context.key && !percussiveItem) {
      if (keyMatches(item.declaredKey, context.key)) {
        score += 10;
        reasons.push(`declares key ${item.declaredKey}`);
      }
      // No declared key is not a penalty: it is unknown, not wrong.
    }
    if (item.unknowns.length) reasons.push(`not measured: ${item.unknowns.slice(0, 2).join(', ')}`);
    const groupKey = item.duplicateGroupId ?? item.id;
    const existing = scored.get(groupKey);
    if (existing) {
      // Keep the best-scoring copy visible; the others stay listed under it.
      if (score > existing.score) {
        existing.duplicates.push(existing.item);
        existing.item = item;
        existing.score = score;
        existing.reasons = reasons;
      } else existing.duplicates.push(item);
      continue;
    }
    scored.set(groupKey, { item, score, reasons, duplicates: [] });
  }
  return [...scored.values()].sort(
    (a, b) =>
      b.score - a.score ||
      a.item.name.localeCompare(b.item.name) ||
      a.item.id.localeCompare(b.item.id),
  );
}

/** The catalog query that fits a next step or a stated part, for the same goal flow. */
export function contextualQuery(context: RankContext): { text?: string; role?: string } {
  const role = context.role ? String(context.role) : undefined;
  const text = context.query?.trim() || undefined;
  return { ...(text ? { text } : {}), ...(role ? { role } : {}) };
}
