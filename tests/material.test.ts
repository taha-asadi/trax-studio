import { describe, expect, it } from 'vitest';
import type { Clip, Session, Track } from '../src/contracts';
import { createFixtureSession } from '../src/engine';
import { defaultScope, discoverMaterial, inferRole } from '../src/engine/material';

function observedTrack(id: string, name: string, extra: Partial<Track> = {}): Track {
  return {
    id,
    name,
    role: 'unknown',
    roleSource: 'observed',
    color: '#999',
    muted: false,
    gainDb: 0,
    devices: [],
    routing: { output: 'master' },
    linkedTrackIds: [],
    ...extra,
  };
}
function midiClip(
  id: string,
  trackId: string,
  start: number,
  duration: number,
  pitches: number[],
  noteLength = 0.25,
): Clip {
  return {
    id,
    trackId,
    name: id,
    kind: 'midi',
    start,
    duration,
    startOffset: 0,
    loop: { enabled: true, start: 0, end: duration },
    muted: false,
    notes: pitches.map((pitch, i) => ({
      id: `${id}-${i}`,
      pitch,
      start: i * 0.5,
      duration: noteLength,
      velocity: 100,
      muted: false,
      probability: 1,
      velocityDeviation: 0,
      releaseVelocity: 64,
    })),
  };
}
function audioClip(id: string, trackId: string, start: number, duration: number): Clip {
  return {
    id,
    trackId,
    name: id,
    kind: 'audio',
    start,
    duration,
    startOffset: 0,
    loop: { enabled: false, start: 0, end: duration },
    muted: false,
    notes: [],
    audio: { assetId: `${id}-asset`, warp: true, warpMode: 'beats', sampleOffset: 0, markers: [] },
  };
}
function observedSession(tracks: Track[], clips: Clip[], addAudioClip = true): Session {
  const base = createFixtureSession();
  return {
    ...base,
    mode: 'native',
    tracks,
    clips,
    automation: [],
    capabilities: { ...base.capabilities, addAudioClip },
    native: { savedPath: null, coverage: [], deviceClasses: {}, routingDisplay: {} },
  };
}
const region = { start: 0, end: 32, unit: 'beats' as const };

describe('contextual role inference', () => {
  it('infers roles from names with a stated basis and never as confirmed', () => {
    const session = observedSession(
      [observedTrack('a', 'Hats Loop'), observedTrack('b', 'Bass - Wob')],
      [],
    );
    const hats = inferRole(session.tracks[0]!, session);
    expect(hats.role).toBe('hats');
    expect(hats.confidence).toBe('likely');
    expect(hats.basis[0]).toContain('Hats Loop');
    expect(inferRole(session.tracks[1]!, session).role).toBe('bass');
  });
  it('treats FX prefixes as effects even when the name mentions sub or bass', () => {
    const session = observedSession([observedTrack('fx', 'FX - Sub Drop')], []);
    expect(inferRole(session.tracks[0]!, session).role).toBe('fx');
  });
  it('marks whole drum parts and drum racks as mixed so the kick is never guessed away', () => {
    const session = observedSession(
      [
        observedTrack('d', 'Drums - Main'),
        observedTrack('r', 'Perc', {
          devices: [{ id: 'dr', name: 'Drum Rack', kind: 'instrument', parameters: [] }],
        }),
      ],
      [],
    );
    const drums = inferRole(session.tracks[0]!, session);
    expect(drums.role).toBe('percussion');
    expect(drums.mixedDrums).toBe(true);
    expect(drums.alternatives).toContain('kick');
    expect(inferRole(session.tracks[1]!, session).mixedDrums).toBe(true);
  });
  it('uses note content when names are misleading and lowers confidence on disagreement', () => {
    const track = observedTrack('x', 'Audio 7');
    const lowNotes = midiClip('c', 'x', 0, 32, [33, 33, 36, 31, 33, 33, 40, 33]);
    const session = observedSession([track], [lowNotes]);
    const role = inferRole(track, session, [lowNotes]);
    expect(role.role).toBe('bass');
    expect(role.confidence).toBe('possible');
    const misleading = observedTrack('y', 'Lead 2');
    const conflicting = inferRole(misleading, session, [
      midiClip('c2', 'y', 0, 32, [33, 33, 36, 31, 33, 33, 40, 33]),
    ]);
    expect(conflicting.role).toBe('lead');
    expect(conflicting.confidence).toBe('possible');
    expect(conflicting.alternatives).toEqual(['bass']);
  });
  it('does not turn a named synth into a drum part because its notes are short and repeated', () => {
    const acid = observedTrack('a', 'Synth - Acid');
    const clip = midiClip('c', 'a', 0, 32, [36, 36, 38, 36, 36, 36, 38, 36], 0.2);
    const session = observedSession([acid], [clip]);
    const role = inferRole(acid, session, [clip]);
    expect(role.role).toBe('bass');
    expect(role.alternatives).toEqual(['percussion']);
    const synth = observedTrack('s', 'Synth 3');
    expect(
      inferRole(synth, session, [midiClip('c2', 's', 0, 32, [60, 60, 62, 60, 60, 60, 62, 60], 0.2)])
        .role,
    ).toBe('lead');
  });
  it('keeps producer-confirmed roles and reports unknown when nothing is known', () => {
    const confirmed = observedTrack('k', 'Audio 3', { role: 'kick', roleSource: 'producer' });
    const blank = observedTrack('u', '12-Audio');
    const session = observedSession([confirmed, blank], []);
    expect(inferRole(confirmed, session)).toMatchObject({ role: 'kick', confidence: 'confirmed' });
    expect(inferRole(blank, session)).toMatchObject({ role: 'unknown', confidence: 'unknown' });
  });
});

describe('relevant material discovery', () => {
  it('finds contributing tracks, complete copies and crossing clips without a role', () => {
    const tracks = [
      observedTrack('a', 'Audio 1'),
      observedTrack('b', 'Bass'),
      observedTrack('c', 'Empty'),
    ];
    const clips = [audioClip('a1', 'a', 0, 32), midiClip('b1', 'b', 16, 32, [36, 36, 36, 36])];
    const material = discoverMaterial(observedSession(tracks, clips), region);
    expect(material.contributorIds).toEqual(['a', 'b']);
    expect(material.copyableIds).toEqual(['a']);
    expect(material.partial).toEqual([
      {
        trackId: 'b',
        name: 'Bass',
        clipId: 'b1',
        relation: 'crosses_end',
        clip: { start: 16, end: 48, unit: 'beats' },
      },
    ]);
    expect(material.suggestedRegion).toEqual({ start: 0, end: 48, unit: 'beats' });
    expect(material.tracks.map((t) => t.trackId)).not.toContain('c');
    expect(material.summary).toContain('2 tracks have material');
  });
  it('reports unsupported clips by track without dropping them silently', () => {
    const tracks = [observedTrack('a', 'Kick'), observedTrack('b', 'Lead 1')];
    const clips = [
      audioClip('a1', 'a', 0, 32),
      {
        ...midiClip('b1', 'b', 0, 32, [69, 72, 76, 72]),
        unsupportedSemantics: ['Arrangement automation on Lead 1 is not copied yet.'],
      },
    ];
    const material = discoverMaterial(observedSession(tracks, clips, false), region);
    expect(material.unsupported.map((u) => u.name)).toEqual(['Kick', 'Lead 1']);
    expect(material.unsupported[0]!.reasons[0]).toContain('Audio clip copying is not supported');
    const scope = defaultScope(material);
    expect(scope.trackIds).toEqual([]);
    expect(scope.excluded.map((e) => e.name)).toEqual(['Kick', 'Lead 1']);
  });
  it('keeps a silent sidechain trigger as a dependency and never as a copy source', () => {
    const trigger = observedTrack('t', 'Ghost Kick');
    const bass = observedTrack('b', 'Bass', {
      routing: { output: 'master', sidechainSourceId: 't' },
    });
    const clips = [
      midiClip('b1', 'b', 0, 32, [36, 36, 36, 36]),
      { ...midiClip('t1', 't', 0, 32, [36, 36, 36, 36]), muted: true },
    ];
    const material = discoverMaterial(observedSession([trigger, bass], clips), region);
    const ghost = material.tracks.find((t) => t.trackId === 't')!;
    expect(ghost.silentDependency).toBe(true);
    expect(ghost.requiredBy).toEqual(['b']);
    expect(material.contributorIds).toEqual(['b']);
    expect(material.dependencies).toEqual([
      { trackId: 't', name: 'Ghost Kick', requiredBy: ['b'] },
    ]);
  });
  it('treats group and bus targets as containers, not clip sources', () => {
    const group = observedTrack('g', 'Drums Group');
    const hats = observedTrack('h', 'Hats');
    const session = observedSession([group, hats], [midiClip('h1', 'h', 0, 32, [42, 42, 42, 42])]);
    session.native!.routingDisplay = { h: { output: 'Drums Group', input: null } };
    const material = discoverMaterial(session, region);
    expect(material.containers).toEqual(['g']);
    expect(material.contributorIds).toEqual(['h']);
    expect(material.tracks.find((t) => t.trackId === 'h')!.dependsOn).toEqual(['g']);
  });
  it('describes an empty range plainly', () => {
    const material = discoverMaterial(observedSession([observedTrack('a', 'A')], []), region);
    expect(material.empty).toBe(true);
    expect(material.summary).toContain('no clips in this range');
  });
});
