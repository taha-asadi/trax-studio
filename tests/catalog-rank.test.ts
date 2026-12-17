import { describe, expect, it } from 'vitest';
import type { CatalogItem } from '../src/catalog/types';
import { contextualQuery, projectSampleNames, rankCatalogItems } from '../src/catalog/rank';
import { createFixtureSession } from '../src/engine';

function item(over: Partial<CatalogItem> & { id: string; name: string }): CatalogItem {
  return {
    pack: 'Pack',
    extension: '.wav',
    bytes: 1000,
    tags: [],
    declaredBpm: null,
    declaredKey: null,
    audio: { durationSeconds: 1, sampleRate: 44100 } as unknown as CatalogItem['audio'],
    duplicateGroupId: null,
    duplicateCopies: 1,
    availability: 'available',
    unknowns: [],
    ...over,
  };
}
const role = (value: string) =>
  ({
    category: 'role',
    value,
    basis: 'name',
    evidence: value,
    confidence: 'declared',
  }) as unknown as CatalogItem['tags'][number];

describe('contextual catalog ranking', () => {
  it('puts sounds already in the project first, then the requested part, then declared tempo', () => {
    const items = [
      item({ id: 'a', name: 'Bass Growl 128', tags: [role('bass')], declaredBpm: 128 }),
      item({ id: 'b', name: 'Kick Punch', tags: [role('kick')] }),
      item({ id: 'c', name: 'Bass Sub Long', tags: [role('bass')], declaredBpm: 100 }),
      item({ id: 'd', name: 'Stadion Kick 09', tags: [role('kick')] }),
    ];
    const ranked = rankCatalogItems(items, {
      query: 'bass',
      role: 'bass',
      tempo: 128,
      projectSampleNames: ['Nitonia - Stadion - Kick 09'],
    });
    // The requested part at the project tempo outranks a project sample of another part.
    expect(ranked.map((r) => r.item.id)).toEqual(['a', 'd', 'c', 'b']);
    expect(ranked[0]!.reasons).toEqual(
      expect.arrayContaining([expect.stringContaining('128 BPM')]),
    );
    expect(ranked[1]!.reasons[0]).toContain('already used');
  });
  it('never pushes unpitched percussion down for lacking a key, and missing files sink', () => {
    const items = [
      item({ id: 'hat', name: 'Hat Tight', tags: [role('hats')] }),
      item({ id: 'pad', name: 'Pad Warm Fm', tags: [role('pad')], declaredKey: 'Fm' }),
      item({
        id: 'gone',
        name: 'Pad Lost',
        tags: [role('pad')],
        declaredKey: 'Fm',
        availability: 'missing',
      }),
    ];
    const ranked = rankCatalogItems(items, { key: 'Fm', role: 'hats' });
    expect(ranked[0]!.item.id).toBe('hat');
    expect(ranked.at(-1)!.item.id).toBe('gone');
    expect(ranked.at(-1)!.reasons[0]).toContain('missing');
  });
  it('groups identical files under one visible copy without dropping any', () => {
    const items = [
      item({
        id: 'x1',
        name: 'Clap A',
        duplicateGroupId: 'g1',
        duplicateCopies: 2,
        pack: 'Pack 1',
      }),
      item({
        id: 'x2',
        name: 'Clap A',
        duplicateGroupId: 'g1',
        duplicateCopies: 2,
        pack: 'Pack 2',
      }),
      item({ id: 'y', name: 'Clap B' }),
    ];
    const ranked = rankCatalogItems(items, {});
    expect(ranked).toHaveLength(2);
    const group = ranked.find((r) => r.item.duplicateGroupId === 'g1')!;
    expect(group.duplicates).toHaveLength(1);
  });
  it('reads project sample names from the session and builds a bounded query', () => {
    const session = createFixtureSession();
    expect(projectSampleNames(session)).toEqual([]);
    session.clips[0]!.kind = 'audio';
    session.clips[0]!.audio = {
      assetId: 'a',
      warp: true,
      warpMode: 'beats',
      sampleOffset: 0,
      markers: [],
      sampleName: 'Kick 09.wav',
    };
    expect(projectSampleNames(session)).toContain('Kick 09.wav');
    expect(contextualQuery({ query: ' bass ', role: 'bass' })).toEqual({
      text: 'bass',
      role: 'bass',
    });
    expect(contextualQuery({})).toEqual({});
  });
});
