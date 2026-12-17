import { basename, dirname, extname } from 'node:path';
import type { CatalogTag } from './types';

const roles: [string, RegExp][] = [
  ['kick', /\bkicks?\b/i],
  ['snare', /\bsnares?\b/i],
  ['clap', /\bclaps?\b/i],
  ['hat', /\b(?:hi[ -]?hats?|hats?)\b/i],
  ['cymbal', /\b(?:cymbals?|crash|ride)\b/i],
  ['bass', /\b(?:bass|sub)\b/i],
  ['lead', /\bleads?\b/i],
  ['pad', /\bpads?\b/i],
  ['vocal', /\b(?:vocals?|vox|ad[ -]?libs?)\b/i],
  ['percussion', /\b(?:percs?|percussion|toms?|shakers?|congas?|bongos?)\b/i],
  ['piano', /\bpiano\b/i],
  ['guitar', /\bguitars?\b/i],
  ['arp', /\b(?:arps?|arpeggio)\b/i],
  ['synth', /\bsynths?\b/i],
  ['drums', /\bdrums?\b/i],
  ['fx', /\b(?:fx|riser|impact|sweep|downlifter|uplifter|noise)\b/i],
  ['fill', /\bfills?\b/i],
  ['brass', /\bbrass\b/i],
  ['strings', /\bstrings?\b/i],
];
const genres = [
  'tech house',
  'progressive',
  'lofi',
  'synthwave',
  'big room edm',
  'techno',
  'future rave',
  'dance pop',
  'trance',
  'melodic techno',
];
function normalized(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[_]/g, ' ')
    .replace(/lo[ -]fi/gi, 'lofi');
}
function bpms(value: string): string[] {
  return [
    ...new Set(
      [...value.matchAll(/(?:^|[^\d.])(\d{2,3}(?:\.\d{1,2})?)\s*bpm\b/gi)]
        .map((m) => m[1])
        .filter((n) => Number(n) >= 30 && Number(n) <= 300),
    ),
  ];
}
function keys(value: string): string[] {
  const found = new Set<string>();
  for (const match of value.matchAll(
    /(?:^|[\s([_-])([A-G])([#♯b♭]?)(min(?:or)?|maj(?:or)?|m)(?=$|[\s)\]_-])/g,
  )) {
    const mode = match[3].startsWith('maj') ? 'major' : 'minor';
    found.add(`${match[1]}${match[2].replace('♯', '#').replace('♭', 'b')} ${mode}`);
  }
  // A bare note is treated as a pitch label only next to an explicit tempo label.
  for (const match of value.matchAll(/(?:^|\s)([A-G])([#♯b♭]?)\s+(?=\d{2,3}(?:\.\d+)?\s*bpm\b)/gi))
    found.add(
      `${match[1].toUpperCase()}${match[2].replace('♯', '#').replace('♭', 'b')} (mode unspecified)`,
    );
  return [...found];
}
export function inferCatalogTags(relativePath: string): {
  tags: CatalogTag[];
  pack: string;
  declaredBpm: number | null;
  declaredKey: string | null;
  unknowns: string[];
} {
  const name = normalized(basename(relativePath, extname(relativePath)));
  const folders = dirname(relativePath)
    .split('/')
    .map(normalized)
    .filter((s) => s !== '.');
  const pack =
    folders.find((s) => /^nitonia\s*-/i.test(s) && /\[(?:production suite|template)\]/i.test(s)) ??
    folders.find(
      (s) => !/^(?:ALL|Production Suites|Templates|Lesson Kits|Samples|Imported)$/i.test(s),
    ) ??
    'Unlabelled collection';
  const tags: CatalogTag[] = [];
  const add = (
    category: CatalogTag['category'],
    value: string,
    basis: CatalogTag['basis'],
    evidence: string,
    confidence: number,
  ) => {
    if (!tags.some((t) => t.category === category && t.value === value && t.basis === basis))
      tags.push({ category, value, basis, evidence, confidence });
  };
  add('pack', pack, 'folder', pack, 1);
  const directRoles = roles.filter(([, pattern]) => pattern.test(name));
  for (const [value] of directRoles) add('role', value, 'filename', basename(relativePath), 0.95);
  if (!directRoles.length) {
    const folder = folders.at(-1) ?? '';
    for (const [value, pattern] of roles)
      if (pattern.test(folder)) add('role', value, 'folder', folder, 0.65);
  }
  if (/\bloops?\b/i.test(name)) add('kind', 'loop', 'filename', basename(relativePath), 0.95);
  if (/\bone[ -]?shots?\b/i.test(name))
    add('kind', 'one-shot', 'filename', basename(relativePath), 0.95);
  if (!tags.some((t) => t.category === 'kind')) {
    const folder = [...folders].reverse().find((f) => /\b(?:loops?|one[ -]?shots?)\b/i.test(f));
    if (folder)
      add('kind', /\bloops?\b/i.test(folder) ? 'loop' : 'one-shot', 'folder', folder, 0.7);
  }
  for (const genre of genres) {
    const folder = folders.find((s) => new RegExp(`\\b${genre}\\b`, 'i').test(s));
    if (folder) add('genre', genre, 'folder', folder, 0.75);
  }
  const declaredBpms = bpms(name);
  const declaredKeys = keys(name);
  for (const value of declaredBpms) add('bpm', value, 'filename', basename(relativePath), 0.95);
  for (const value of declaredKeys) add('key', value, 'filename', basename(relativePath), 0.9);
  for (const folder of folders) {
    for (const value of bpms(folder)) add('context-bpm', value, 'folder', folder, 0.6);
    for (const value of keys(folder)) add('context-key', value, 'folder', folder, 0.6);
  }
  const unknowns = ['Acoustic key, tempo, timbre and musical suitability have not been analysed.'];
  if (!tags.some((t) => t.category === 'kind'))
    unknowns.push('Loop or one-shot is not explicitly labelled.');
  if (declaredBpms.length > 1) unknowns.push('Conflicting filename tempo declarations.');
  if (declaredKeys.length > 1) unknowns.push('Conflicting filename key declarations.');
  return {
    tags,
    pack,
    declaredBpm: declaredBpms.length === 1 ? Number(declaredBpms[0]) : null,
    declaredKey: declaredKeys.length === 1 ? declaredKeys[0] : null,
    unknowns,
  };
}

/** Accept common typed key notation without inventing a mode or enharmonic equivalence. */
export function normalizeCatalogKeyQuery(query: string): string {
  const value = query.normalize('NFC').trim();
  const unspecified = value.match(/^([a-g])([#♯b♭]?)\s*\(mode unspecified\)$/i);
  const match = unspecified ?? value.match(/^([a-g])([#♯b♭]?)\s*(m|min|minor|maj|major)?$/i);
  if (!match) return value;
  const pitch = `${match[1].toUpperCase()}${match[2].replace('♯', '#').replace('♭', 'b')}`;
  const suffix = unspecified ? undefined : match[3];
  if (!suffix) return `${pitch} (mode unspecified)`;
  const mode = suffix === 'M' || suffix.toLowerCase().startsWith('maj') ? 'major' : 'minor';
  return `${pitch} ${mode}`;
}
