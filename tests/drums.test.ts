import { describe, expect, it } from 'vitest';
import type { Clip, ProducerIntent, Role, Session, Track } from '../src/contracts';
import {
  applyDrumEntry,
  describeDrumEntry,
  drumEntryOptions,
  drumGroup,
} from '../src/engine/drums';
import { createFixtureSession, defaultIntent } from '../src/engine/fixture';
import { makePlan } from '../src/engine/planner';
import { EngineError } from '../src/engine/utils';

interface TrackOptions {
  role?: Role;
  roleSource?: Track['roleSource'];
  muted?: boolean;
  deviceName?: string;
  clip?: 'source' | 'partial' | 'none';
}
/** Add a synthetic track (and by default an in-source clip copied from the fixture hats). */
function addTrack(session: Session, id: string, name: string, options: TrackOptions = {}): Track {
  const hats = session.tracks.find((t) => t.id === 'hats')!;
  const track: Track = {
    ...structuredClone(hats),
    id,
    name,
    role: options.role ?? 'percussion',
    roleSource: options.roleSource ?? 'fixture',
    muted: options.muted ?? false,
    devices: [
      {
        id: `${id}-voice`,
        name: options.deviceName ?? 'Original fixture synth',
        kind: 'instrument',
        parameters: [],
      },
    ],
    routing: { output: 'master' },
    linkedTrackIds: [],
  };
  session.tracks.push(track);
  if (options.clip !== 'none') {
    const source = session.clips.find((c) => c.trackId === 'hats')!;
    const clip: Clip = {
      ...structuredClone(source),
      id: `source-${id}`,
      trackId: id,
      name: `${name} · core`,
    };
    if (options.clip === 'partial') {
      clip.start = 16;
      clip.duration = 32;
    }
    session.clips.push(clip);
  }
  return track;
}
function input(): { session: Session; intent: ProducerIntent } {
  const session = createFixtureSession();
  return { session, intent: defaultIntent(session) };
}
function exclusion(session: Session, intent: ProducerIntent, id: string, confirmed: string[] = []) {
  return drumGroup(session, intent, confirmed).excluded.find((e) => e.trackId === id);
}
function memberIds(session: Session, intent: ProducerIntent, confirmed: string[] = []): string[] {
  return drumGroup(session, intent, confirmed).members.map((m) => m.trackId);
}

describe('drum group membership', () => {
  it('lists fixture hats as the only member and explains every other selected track', () => {
    const { session, intent } = input();
    const before = structuredClone({ session, intent });
    const group = drumGroup(session, intent);
    expect(group.members).toEqual([{ trackId: 'hats', name: '04 · Open air', role: 'hats' }]);
    expect(group.excluded.map((e) => [e.trackId, e.kind, e.confirmable])).toEqual([
      ['kick', 'kick', false],
      ['bass', 'other-role', false],
      ['lead', 'other-role', false],
      ['pad', 'other-role', false],
      ['fx', 'other-role', false],
    ]);
    expect(exclusion(session, intent, 'kick')?.reason).toBe('Kick stays as it is.');
    expect(exclusion(session, intent, 'bass')?.reason).toBe('Bass is not part of the drum group.');
    expect(exclusion(session, intent, 'pad')?.reason).toBe('Pad is not part of the drum group.');
    expect({ session, intent }).toEqual(before);
    expect(drumGroup(session, intent)).toEqual(group);
  });
  it('does not list tracks outside the selected passage and keeps session order', () => {
    const { session, intent } = input();
    addTrack(session, 'snare', 'Snare');
    intent.trackIds = ['snare', 'hats'];
    intent.protectedTrackIds = [];
    const group = drumGroup(session, intent);
    expect(group.members.map((m) => m.trackId)).toEqual(['hats', 'snare']);
    expect(group.excluded).toEqual([]);
  });
  it('flags a Drum Rack as mixed until confirmed', () => {
    const { session } = input();
    addTrack(session, 'perc', 'Percussion', { deviceName: 'Drum Rack' });
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'perc');
    expect(excluded?.kind).toBe('mixed');
    expect(excluded?.confirmable).toBe(true);
    expect(excluded?.reason).toContain('Uses a Drum Rack');
    expect(memberIds(session, intent)).toEqual(['hats']);
    expect(memberIds(session, intent, ['perc'])).toEqual(['hats', 'perc']);
  });
  it('flags an observed DrumGroupDevice class as mixed', () => {
    const { session } = input();
    addTrack(session, 'perc', 'Percussion');
    session.native = {
      savedPath: null,
      coverage: [],
      deviceClasses: { perc: ['DrumGroupDevice'] },
    };
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'perc');
    expect(excluded?.kind).toBe('mixed');
    expect(excluded?.confirmable).toBe(true);
    expect(memberIds(session, intent, ['perc'])).toEqual(['hats', 'perc']);
  });
  it('flags full drum loop names as mixed but not plain drum part names', () => {
    const { session } = input();
    addTrack(session, 'loop', 'Drum Loop');
    addTrack(session, 'hat2', 'Drums Hat');
    addTrack(session, 'snr', 'Drums Snare');
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'loop');
    expect(excluded?.kind).toBe('mixed');
    expect(excluded?.reason).toContain('full drum loop');
    expect(memberIds(session, intent)).toEqual(['hats', 'hat2', 'snr']);
  });
  it('treats a percussion snare as a member', () => {
    const { session } = input();
    addTrack(session, 'snare', 'Snare');
    const intent = defaultIntent(session);
    expect(memberIds(session, intent)).toEqual(['hats', 'snare']);
  });
  it('flags a trigger-like name as a confirmable trigger', () => {
    const { session } = input();
    addTrack(session, 'ghost', 'Kick Ghost Trigger');
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'ghost');
    expect(excluded?.kind).toBe('trigger');
    expect(excluded?.confirmable).toBe(true);
    expect(excluded?.reason).toContain('suggests a trigger track');
    expect(memberIds(session, intent, ['ghost'])).toEqual(['hats', 'ghost']);
  });
  it('excludes a sidechain source as a trigger that cannot be confirmed', () => {
    const { session } = input();
    addTrack(session, 'perc', 'Percussion');
    session.tracks.find((t) => t.id === 'bass')!.routing.sidechainSourceId = 'perc';
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'perc', ['perc']);
    expect(excluded?.kind).toBe('trigger');
    expect(excluded?.confirmable).toBe(false);
    expect(excluded?.reason).toBe('Used as a trigger or input for 02 · Sub movement.');
    expect(memberIds(session, intent, ['perc'])).toEqual(['hats']);
  });
  it('excludes unresolved roles before any other rule', () => {
    const { session } = input();
    addTrack(session, 'maybe', 'Drum Rack Perc', {
      roleSource: 'unresolved',
      deviceName: 'Drum Rack',
    });
    addTrack(session, 'unknown', 'Something', { role: 'unknown' });
    const intent = defaultIntent(session);
    expect(exclusion(session, intent, 'maybe')?.kind).toBe('unresolved');
    expect(exclusion(session, intent, 'maybe')?.reason).toBe("Confirm this track's role first.");
    expect(exclusion(session, intent, 'unknown')?.kind).toBe('unresolved');
  });
  it('excludes protected drum tracks, even when confirmed', () => {
    const { session } = input();
    addTrack(session, 'perc', 'Drum Rack Perc', { deviceName: 'Drum Rack' });
    const intent = defaultIntent(session);
    intent.protectedTrackIds.push('perc');
    // Hard exclusions come first, so no include control is offered for a track that cannot join.
    expect(exclusion(session, intent, 'perc')?.kind).toBe('protected');
    expect(exclusion(session, intent, 'perc')?.confirmable).toBe(false);
    const confirmed = exclusion(session, intent, 'perc', ['perc']);
    expect(confirmed?.kind).toBe('protected');
    expect(confirmed?.reason).toBe('Protected in this task.');
    expect(confirmed?.confirmable).toBe(false);
  });
  it('excludes a clip that crosses the source boundary', () => {
    const { session } = input();
    addTrack(session, 'perc', 'Percussion', { clip: 'partial' });
    const intent = defaultIntent(session);
    const excluded = exclusion(session, intent, 'perc');
    expect(excluded?.kind).toBe('partial');
    expect(excluded?.confirmable).toBe(false);
  });
  it('excludes muted and empty tracks as no-source', () => {
    const { session } = input();
    addTrack(session, 'muted', 'Percussion', { muted: true });
    addTrack(session, 'empty', 'Percussion 2', { clip: 'none' });
    const intent = defaultIntent(session);
    expect(exclusion(session, intent, 'muted')?.kind).toBe('no-source');
    expect(exclusion(session, intent, 'muted')?.reason).toBe(
      'Muted, so it makes no audible change.',
    );
    expect(exclusion(session, intent, 'empty')?.kind).toBe('no-source');
    expect(exclusion(session, intent, 'empty')?.reason).toBe('No clip in the source range.');
  });
});

describe('drum entry options', () => {
  it('offers one afterBars value per later pass', () => {
    const { intent } = input();
    expect(drumEntryOptions(intent)).toEqual([8]);
    intent.destination = { start: 64, end: 192, unit: 'beats' };
    expect(drumEntryOptions(intent)).toEqual([8, 16, 24]);
  });
  it('offers nothing for a single pass or a non-integral repeat', () => {
    const { intent } = input();
    intent.destination = { start: 64, end: 96, unit: 'beats' };
    expect(drumEntryOptions(intent)).toEqual([]);
    intent.destination = { start: 64, end: 112, unit: 'beats' };
    expect(drumEntryOptions(intent)).toEqual([]);
  });
});

describe('applying a drum entry', () => {
  it('sets a later entry for members and plans one fewer operation than keep', () => {
    const { session, intent } = input();
    const group = drumGroup(session, intent);
    const before = structuredClone(intent);
    const later = applyDrumEntry(intent, group, { mode: 'later', afterBars: 8 });
    expect(later).not.toBe(intent);
    expect(intent).toEqual(before);
    expect(later.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
    const keep = applyDrumEntry(intent, group, { mode: 'keep' });
    expect(keep.variations).toEqual([]);
    const laterPlan = makePlan(session, later),
      keepPlan = makePlan(session, keep);
    expect(laterPlan.status).toBe('ready');
    expect(keepPlan.status).toBe('ready');
    expect(laterPlan.operations).toHaveLength(keepPlan.operations.length - 1);
  });
  it('keeps non-member variations untouched', () => {
    const { session, intent } = input();
    intent.variations.push({ trackId: 'pad', omitPasses: [1] });
    const group = drumGroup(session, intent);
    const keep = applyDrumEntry(intent, group, { mode: 'keep' });
    expect(keep.variations).toEqual([{ trackId: 'pad', omitPasses: [1] }]);
    const later = applyDrumEntry(intent, group, { mode: 'later', afterBars: 8 });
    expect(later.variations).toEqual([
      { trackId: 'pad', omitPasses: [1] },
      { trackId: 'hats', omitPasses: [0] },
    ]);
  });
  it('defaults to the saved member choice instead of widening to every member', () => {
    const { session } = input();
    addTrack(session, 'snare', 'Snare');
    const intent = defaultIntent(session); // saved hats-only entry
    const group = drumGroup(session, intent);
    expect(group.members.map((m) => m.trackId)).toEqual(['hats', 'snare']);
    const later = applyDrumEntry(intent, group, { mode: 'later', afterBars: 8 });
    expect(later.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
    const fresh = applyDrumEntry({ ...intent, variations: [] }, group, {
      mode: 'later',
      afterBars: 8,
    });
    expect(fresh.variations.map((v) => v.trackId).sort()).toEqual(['hats', 'snare']);
  });
  it('rejects malformed entries and ignores malformed native device class hints', () => {
    const { session, intent } = input();
    const group = drumGroup(session, intent);
    expect(() => applyDrumEntry(intent, group, undefined as never)).toThrowError(
      expect.objectContaining({ name: 'EngineError', code: 'invalid_input' }),
    );
    addTrack(session, 'perc', 'Percussion');
    session.native = {
      savedPath: null,
      coverage: [],
      deviceClasses: { perc: 'DrumGroupDevice' as never },
    };
    const widened = defaultIntent(session);
    expect(drumGroup(session, widened).members.map((m) => m.trackId)).toEqual(['hats', 'perc']);
    session.native.deviceClasses = { perc: ['DrumGroupDevice'] };
    expect(exclusion(session, widened, 'perc')?.kind).toBe('mixed');
  });
  it('limits a later entry to the requested members and clears the rest', () => {
    const { session } = input();
    addTrack(session, 'snare', 'Snare');
    const intent = defaultIntent(session);
    intent.destination = { start: 64, end: 160, unit: 'beats' };
    intent.variations = [{ trackId: 'snare', omitPasses: [0] }];
    const group = drumGroup(session, intent);
    const later = applyDrumEntry(intent, group, { mode: 'later', afterBars: 16 }, ['hats', 'pad']);
    expect(later.variations).toEqual([{ trackId: 'hats', omitPasses: [0, 1] }]);
    expect(makePlan(session, later).status).toBe('ready');
  });
  it('rejects an afterBars value that is not a whole later pass', () => {
    const { session, intent } = input();
    const group = drumGroup(session, intent);
    for (const afterBars of [0, 4, 16, -8, Number.NaN])
      expect(() => applyDrumEntry(intent, group, { mode: 'later', afterBars })).toThrowError(
        expect.objectContaining({ name: 'EngineError', code: 'invalid_input' }),
      );
    try {
      applyDrumEntry(intent, group, { mode: 'later', afterBars: 4 });
    } catch (error) {
      expect(error).toBeInstanceOf(EngineError);
    }
  });
});

describe('describing a saved drum entry', () => {
  it('reads a saved hats entry as later without widening to other members', () => {
    const { session } = input();
    addTrack(session, 'snare', 'Snare');
    const intent = defaultIntent(session);
    const group = drumGroup(session, intent);
    expect(group.members.map((m) => m.trackId)).toEqual(['hats', 'snare']);
    expect(describeDrumEntry(session, intent, group)).toEqual({
      mode: 'later',
      afterBars: 8,
      entryBar: 25,
      affectedTrackIds: ['hats'],
      affectedNames: ['04 · Open air'],
      excludedAffectedTrackIds: [],
      memberNames: ['04 · Open air', 'Snare'],
    });
  });
  it('reads an exit on the final pass or mixed delays as custom', () => {
    const { session } = input();
    addTrack(session, 'snare', 'Snare');
    const intent = defaultIntent(session);
    const group = drumGroup(session, intent);
    intent.variations = [{ trackId: 'hats', omitPasses: [1] }];
    expect(describeDrumEntry(session, intent, group).mode).toBe('custom');
    expect(describeDrumEntry(session, intent, group).affectedTrackIds).toEqual(['hats']);
    intent.destination = { start: 64, end: 160, unit: 'beats' };
    intent.variations = [
      { trackId: 'hats', omitPasses: [0] },
      { trackId: 'snare', omitPasses: [0, 1] },
    ];
    const mixed = describeDrumEntry(session, intent, group);
    expect(mixed.mode).toBe('custom');
    expect(mixed.affectedTrackIds).toEqual(['hats', 'snare']);
  });
  it('reads an intent without member variations as keep', () => {
    const { session, intent } = input();
    const group = drumGroup(session, intent);
    intent.variations = [{ trackId: 'pad', omitPasses: [1] }];
    expect(describeDrumEntry(session, intent, group)).toEqual({
      mode: 'keep',
      affectedTrackIds: [],
      affectedNames: [],
      excludedAffectedTrackIds: [],
      memberNames: ['04 · Open air'],
    });
    intent.variations = [{ trackId: 'hats', omitPasses: [] }];
    expect(describeDrumEntry(session, intent, group).mode).toBe('keep');
  });
  it('never reports keep while an excluded drum-role track is still withheld by the plan', () => {
    const { session } = input();
    const rack = addTrack(session, 'rack', 'Perc Rack');
    rack.devices.push({ id: 'rack-dr', name: 'Drum Rack', kind: 'instrument', parameters: [] });
    const intent = defaultIntent(session);
    // A saved entry from a run where the rack was confirmed; now it is unconfirmed again.
    intent.variations = [{ trackId: 'rack', omitPasses: [0] }];
    const group = drumGroup(session, intent);
    expect(group.excluded.find((x) => x.trackId === 'rack')?.kind).toBe('mixed');
    const described = describeDrumEntry(session, intent, group);
    expect(described.mode).toBe('custom');
    expect(described.affectedTrackIds).toEqual(['rack']);
    expect(described.excludedAffectedTrackIds).toEqual(['rack']);
    // Choosing keep clears that withheld entry as well, so keep truly keeps the drums.
    expect(applyDrumEntry(intent, group, { mode: 'keep' }).variations).toEqual([]);
  });
  it('flags whole-drum-mix names and kick mentions as mixed until confirmed', () => {
    const { session } = input();
    for (const [id, name] of [
      ['drums', 'Drums'],
      ['bus', 'Drum Bus'],
      ['beat', 'Beat 2'],
      ['perckick', 'Perc + Kick'],
      ['kickhats', 'Kicks & Hats'],
    ] as const)
      addTrack(session, id, name);
    addTrack(session, 'shaker', 'Drums Shaker');
    const intent = defaultIntent(session);
    const group = drumGroup(session, intent);
    for (const id of ['drums', 'bus', 'beat', 'perckick', 'kickhats']) {
      const exclusion = group.excluded.find((x) => x.trackId === id);
      expect(exclusion?.kind, id).toBe('mixed');
      expect(exclusion?.confirmable, id).toBe(true);
    }
    expect(group.members.map((m) => m.trackId)).toEqual(['hats', 'shaker']);
    expect(
      drumGroup(session, intent, ['drums'])
        .members.map((m) => m.trackId)
        .includes('drums'),
    ).toBe(true);
  });
});
