import type { Clip, Range, Role, Session, Track } from '../contracts';
import { clipRange, contains, hasActiveMaterial, overlaps } from './utils';

/**
 * Session interpretation: which material in a working region matters, what each track probably
 * is, what can actually be copied, and what merely supports the region. Observation stays
 * separate from inference; every inference carries its basis and a qualitative confidence.
 * Nothing here authorizes an operation.
 */
export type Confidence = 'confirmed' | 'likely' | 'possible' | 'unknown';
export interface RoleInference {
  role: Role;
  confidence: Confidence;
  basis: string[];
  alternatives: Role[];
  /** A drum rack or whole-drum container may hold kick and percussion together. */
  mixedDrums: boolean;
}
export type ClipRelation = 'complete' | 'crosses_start' | 'crosses_end' | 'spans';
export interface MaterialClip {
  clipId: string;
  kind: Clip['kind'];
  start: number;
  duration: number;
  relation: ClipRelation;
  active: boolean;
  copySupported: boolean;
  blockers: string[];
}
export type TrackCopyability = 'complete' | 'blocked' | 'none';
export interface MaterialTrack {
  trackId: string;
  name: string;
  role: RoleInference;
  clips: MaterialClip[];
  /** Has at least one active clip intersecting the region. */
  contributes: boolean;
  /** complete: every intersecting clip is complete and supported for copying. */
  copyable: TrackCopyability;
  blockers: string[];
  /** Tracks that depend on this one (sidechain source, MIDI input, link, or routing target). */
  requiredBy: string[];
  dependsOn: string[];
  /** Required by another track while contributing no audible material in the region. */
  silentDependency: boolean;
  /** A group or bus that other tracks route into; never a playable clip source. */
  container: boolean;
}
export interface PartialClipNote {
  trackId: string;
  name: string;
  clipId: string;
  relation: ClipRelation;
  clip: Range;
}
export interface RegionMaterial {
  region: Range;
  tracks: MaterialTrack[];
  contributorIds: string[];
  copyableIds: string[];
  partial: PartialClipNote[];
  unsupported: { trackId: string; name: string; reasons: string[] }[];
  dependencies: { trackId: string; name: string; requiredBy: string[] }[];
  containers: string[];
  /** Smallest bar-aligned region that includes every crossing clip completely, when within 256 beats. */
  suggestedRegion: Range | null;
  empty: boolean;
  summary: string;
}

const bar = (beat: number) => beat / 4 + 1;
const num = (value: number) =>
  Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
const test = (pattern: RegExp, text: string) => pattern.test(text);

function nameEvidence(name: string): { role: Role; basis: string; mixed: boolean } | null {
  const value = name.toLowerCase();
  // Prefix families first: "FX - Sub Drop" is an effect, not a bass.
  if (
    test(
      /^\s*fx\b|\b(riser|sweep|impact|noise|reverse|downlifter|uplifter|sub drop|crash reverb|clap reverb)\b/,
      value,
    )
  )
    return { role: 'fx', basis: `name "${name}" suggests an effect`, mixed: false };
  if (test(/\bkick\b/, value))
    return { role: 'kick', basis: `name "${name}" suggests kick`, mixed: false };
  if (test(/\b(hi-?hats?|hats?|hh|open hat|closed hat|ride)\b/, value))
    return { role: 'hats', basis: `name "${name}" suggests hats`, mixed: false };
  if (test(/\b(clap|snare|perc|percussion|shaker|tom|rim|crash|cymbal|fill)\b/, value))
    return { role: 'percussion', basis: `name "${name}" suggests percussion`, mixed: false };
  if (test(/\b(drums?|drum ?rack|beat|kit)\b/, value))
    return { role: 'percussion', basis: `name "${name}" suggests a whole drum part`, mixed: true };
  if (test(/\b(bass|sub|reese|wob|808|acid)\b/, value))
    return { role: 'bass', basis: `name "${name}" suggests bass`, mixed: false };
  if (test(/\b(vocal|vox|voice|acapella)\b/, value))
    return { role: 'vocal', basis: `name "${name}" suggests vocal`, mixed: false };
  if (test(/\b(lead|arp|pluck|melody|stab)\b/, value))
    return { role: 'lead', basis: `name "${name}" suggests a lead or arp`, mixed: false };
  if (test(/\b(pad|chords?|keys|strings|ambient|atmos)\b/, value))
    return { role: 'pad', basis: `name "${name}" suggests chords or a pad`, mixed: false };
  // A synth named only as a synth is melodic material of some kind; note content refines it,
  // but repeated short notes alone must not turn it into a drum part.
  if (test(/\b(synth|saw|square|supersaw)\b/, value))
    return { role: 'lead', basis: `name "${name}" suggests a synth part`, mixed: false };
  return null;
}
function deviceEvidence(
  track: Track,
  session: Session,
): { role: Role; basis: string; mixed: boolean } | null {
  const names = track.devices.map((d) => d.name.toLowerCase());
  const classes = (session.native?.deviceClasses?.[track.id] ?? []).map((c) => c.toLowerCase());
  if (names.some((n) => /drum ?rack/.test(n)) || classes.some((c) => c.includes('drumgroupdevice')))
    return { role: 'percussion', basis: 'Drum Rack instrument', mixed: true };
  if (names.some((n) => /\b(kick)\b/.test(n)))
    return { role: 'kick', basis: 'kick instrument preset', mixed: false };
  if (names.some((n) => /\b(hat|hihat)\b/.test(n)))
    return { role: 'hats', basis: 'hat instrument preset', mixed: false };
  if (names.some((n) => /\b(snare|clap|shaker|perc)\b/.test(n)))
    return { role: 'percussion', basis: 'percussion instrument preset', mixed: false };
  return null;
}
function noteEvidence(clips: Clip[]): { role: Role; basis: string } | null {
  const notes = clips
    .filter((c) => c.kind === 'midi')
    .flatMap((c) => c.notes.filter((n) => !n.muted));
  if (notes.length < 4) return null;
  const pitches = [...notes.map((n) => n.pitch)].sort((a, b) => a - b);
  const median = pitches[Math.floor(pitches.length / 2)]!;
  const distinct = new Set(pitches).size;
  if (distinct <= 2 && notes.every((n) => n.duration <= 0.5))
    return { role: 'percussion', basis: 'repeated short notes on one or two pitches' };
  if (median < 48) return { role: 'bass', basis: `median note pitch ${median} is below C3` };
  return null;
}
function oneShotEvidence(clips: Clip[]): boolean {
  const audio = clips.filter((c) => c.kind === 'audio');
  return audio.length >= 4 && audio.every((c) => c.duration <= 1.05);
}

/** Roles are inferred from names, instruments and note content; names are evidence, not truth. */
export function inferRole(track: Track, session: Session, regionClips: Clip[] = []): RoleInference {
  if (track.roleSource === 'producer' && track.role !== 'unknown')
    return {
      role: track.role,
      confidence: 'confirmed',
      basis: ['confirmed by the producer'],
      alternatives: [],
      mixedDrums: false,
    };
  if (track.roleSource === 'fixture' && track.role !== 'unknown')
    return {
      role: track.role,
      confidence: 'confirmed',
      basis: ['demo project role'],
      alternatives: [],
      mixedDrums: false,
    };
  const fromName = nameEvidence(track.name);
  const fromDevice = deviceEvidence(track, session);
  const fromNotes = noteEvidence(regionClips);
  const basis: string[] = [];
  const votes: { role: Role; weight: number }[] = [];
  if (fromName) {
    basis.push(fromName.basis);
    votes.push({ role: fromName.role, weight: 2 });
  }
  if (fromDevice) {
    basis.push(fromDevice.basis);
    votes.push({ role: fromDevice.role, weight: 1.5 });
  }
  if (fromNotes) {
    basis.push(fromNotes.basis);
    votes.push({ role: fromNotes.role, weight: 1 });
  }
  if (oneShotEvidence(regionClips)) basis.push('short one-shot audio clips on the grid');
  const mixed = Boolean(fromName?.mixed || fromDevice?.mixed);
  if (!votes.length)
    return {
      role: 'unknown',
      confidence: 'unknown',
      basis: ['no name, instrument or note evidence'],
      alternatives: [],
      mixedDrums: false,
    };
  const tally = new Map<Role, number>();
  for (const vote of votes) tally.set(vote.role, (tally.get(vote.role) ?? 0) + vote.weight);
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const [role, weight] = ranked[0]!;
  const alternatives = ranked.slice(1).map(([r]) => r);
  const agree = votes.filter((v) => v.role === role).length;
  const confidence: Confidence =
    agree >= 2 || (weight >= 2 && !alternatives.length) ? 'likely' : 'possible';
  if (mixed && role === 'percussion' && !alternatives.includes('kick')) alternatives.push('kick');
  return { role, confidence, basis, alternatives, mixedDrums: mixed };
}

function relationOf(region: Range, clip: Clip): ClipRelation {
  const range = clipRange(clip);
  if (contains(region, range)) return 'complete';
  const before = range.start < region.start,
    after = range.end > region.end;
  return before && after ? 'spans' : before ? 'crosses_start' : 'crosses_end';
}
function dependencyTargets(track: Track): string[] {
  return [
    ...track.linkedTrackIds,
    ...(track.routing.midiInputTrackId ? [track.routing.midiInputTrackId] : []),
    ...(track.routing.sidechainSourceId ? [track.routing.sidechainSourceId] : []),
  ];
}

/**
 * Discover the material that matters for one working region. Tracks without intersecting clips
 * appear only when another region track depends on them or when they are containers those
 * tracks route into. Group containers are never counted as clip sources.
 */
export function discoverMaterial(session: Session, region: Range): RegionMaterial {
  const byName = new Map(session.tracks.map((t) => [t.name, t.id]));
  const routing = session.native?.routingDisplay ?? {};
  const outputTarget = (track: Track): string | undefined => {
    const output = routing[track.id]?.output;
    return output && output !== 'Main' && output !== 'Master' ? byName.get(output) : undefined;
  };
  const requiredBy = new Map<string, Set<string>>();
  const dependsOn = new Map<string, Set<string>>();
  for (const track of session.tracks) {
    const targets = [
      ...dependencyTargets(track),
      ...(outputTarget(track) ? [outputTarget(track)!] : []),
    ];
    for (const target of targets) {
      if (!session.tracks.some((t) => t.id === target)) continue;
      requiredBy.set(target, (requiredBy.get(target) ?? new Set()).add(track.id));
      dependsOn.set(track.id, (dependsOn.get(track.id) ?? new Set()).add(target));
    }
  }
  const tracks: MaterialTrack[] = [];
  for (const track of session.tracks) {
    const intersecting = session.clips.filter(
      (c) => c.trackId === track.id && overlaps(clipRange(c), region),
    );
    const isRoutingTarget = [...(requiredBy.get(track.id) ?? [])].some(
      (id) => outputTarget(session.tracks.find((t) => t.id === id)!) === track.id,
    );
    const container =
      intersecting.length === 0 &&
      (isRoutingTarget || /\b(group|bus)\b/i.test(track.name)) &&
      !session.clips.some((c) => c.trackId === track.id);
    const needed = (requiredBy.get(track.id)?.size ?? 0) > 0;
    if (!intersecting.length && !needed && !container) continue;
    const clips: MaterialClip[] = intersecting.map((clip) => {
      const relation = relationOf(region, clip);
      const blockers: string[] = [];
      if (relation !== 'complete')
        blockers.push(
          `Clip from bar ${num(bar(clip.start))} to bar ${num(bar(clip.start + clip.duration))} crosses the range`,
        );
      if (clip.unsupportedSemantics?.length) blockers.push(...clip.unsupportedSemantics);
      else if (clip.kind === 'audio' && !session.capabilities.addAudioClip)
        blockers.push('Audio clip copying is not supported in this session');
      else if (clip.kind === 'midi' && !session.capabilities.addMidiClip)
        blockers.push('MIDI clip copying is not supported in this session');
      return {
        clipId: clip.id,
        kind: clip.kind,
        start: clip.start,
        duration: clip.duration,
        relation,
        active: hasActiveMaterial(clip),
        copySupported: blockers.length === 0,
        blockers,
      };
    });
    const contributes = clips.some((c) => c.active) && !track.muted;
    const copyable: TrackCopyability = !clips.length
      ? 'none'
      : clips.every((c) => c.copySupported)
        ? 'complete'
        : 'blocked';
    tracks.push({
      trackId: track.id,
      name: track.name,
      role: inferRole(track, session, intersecting),
      clips,
      contributes,
      copyable,
      blockers: [...new Set(clips.flatMap((c) => c.blockers))],
      requiredBy: [...(requiredBy.get(track.id) ?? [])],
      dependsOn: [...(dependsOn.get(track.id) ?? [])],
      silentDependency: needed && !contributes && !container,
      container,
    });
  }
  const partial: PartialClipNote[] = tracks.flatMap((t) =>
    t.clips
      .filter((c) => c.relation !== 'complete')
      .map((c) => ({
        trackId: t.trackId,
        name: t.name,
        clipId: c.clipId,
        relation: c.relation,
        clip: { start: c.start, end: c.start + c.duration, unit: 'beats' as const },
      })),
  );
  let suggestedRegion: Range | null = null;
  if (partial.length) {
    const start = Math.floor(Math.min(region.start, ...partial.map((p) => p.clip.start)) / 4) * 4;
    const end = Math.ceil(Math.max(region.end, ...partial.map((p) => p.clip.end)) / 4) * 4;
    if (end - start <= 256 && start >= 0) suggestedRegion = { start, end, unit: 'beats' };
  }
  const contributorIds = tracks.filter((t) => t.contributes).map((t) => t.trackId);
  const copyableIds = tracks
    .filter((t) => t.contributes && t.copyable === 'complete')
    .map((t) => t.trackId);
  // "Not yet supported" means a capability gap, not a clip that merely crosses the range.
  const unsupported = tracks
    .filter(
      (t) =>
        t.contributes &&
        t.copyable === 'blocked' &&
        t.blockers.some((reason) => !reason.includes('crosses the range')),
    )
    .map((t) => ({
      trackId: t.trackId,
      name: t.name,
      reasons: t.blockers.filter((reason) => !reason.includes('crosses the range')),
    }));
  const dependencies = tracks
    .filter((t) => t.requiredBy.length && !t.container)
    .map((t) => ({ trackId: t.trackId, name: t.name, requiredBy: t.requiredBy }));
  const containers = tracks.filter((t) => t.container).map((t) => t.trackId);
  const midi = tracks.filter((t) => t.contributes && t.clips.some((c) => c.kind === 'midi')).length;
  const audio = tracks.filter(
    (t) => t.contributes && t.clips.some((c) => c.kind === 'audio'),
  ).length;
  const parts = [`${num((region.end - region.start) / 4)} bars from bar ${num(bar(region.start))}`];
  parts.push(
    contributorIds.length
      ? `${contributorIds.length} ${contributorIds.length === 1 ? 'track has' : 'tracks have'} material (${midi} MIDI, ${audio} audio)`
      : 'no clips in this range',
  );
  if (copyableIds.length) parts.push(`${copyableIds.length} ready to copy`);
  if (partial.length)
    parts.push(
      `${partial.length} ${partial.length === 1 ? 'clip crosses' : 'clips cross'} the range`,
    );
  if (unsupported.length) parts.push(`${unsupported.length} not yet supported`);
  return {
    region,
    tracks,
    contributorIds,
    copyableIds,
    partial,
    unsupported,
    dependencies,
    containers,
    suggestedRegion,
    empty: contributorIds.length === 0,
    summary: parts.join(' · '),
  };
}

/**
 * Default copy scope for an unchanged repetition: every contributing track whose clips are all
 * complete and supported. Everything left out is returned with its reason; nothing is dropped
 * silently, and the producer sees the list before any proposal.
 */
export function defaultScope(material: RegionMaterial): {
  trackIds: string[];
  excluded: { trackId: string; name: string; reason: string }[];
} {
  const excluded = material.tracks
    .filter((t) => t.contributes && t.copyable !== 'complete')
    .map((t) => ({
      trackId: t.trackId,
      name: t.name,
      reason: t.blockers[0] ?? 'Not supported for copying',
    }));
  return { trackIds: material.copyableIds, excluded };
}
