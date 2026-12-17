import { describe, expect, it } from 'vitest';
import type { Clip, Session, Track } from '../src/contracts';
import { createFixtureSession } from '../src/engine';
import {
  describeContextLine,
  describeStartingContext,
  proposeNextSteps,
  readRequestKind,
} from '../src/engine/context';
import { discoverMaterial } from '../src/engine/material';
import { planRequest } from '../src/engine/request';

/**
 * The next step depends on the starting material. Six synthetic families derived from the demo
 * project: drums only, chords first, a vocal (audio, unanalysed), a developed groove, part of a
 * longer arrangement, and unlabelled tracks. None of this is a musical verdict.
 */
const source = { start: 0, end: 32, unit: 'beats' as const };
const genre = 'unspecified' as const;

function only(ids: string[]): Session {
  const session = createFixtureSession();
  session.tracks = session.tracks.filter((t) => ids.includes(t.id));
  session.clips = session.clips.filter((c) => ids.includes(c.trackId));
  return session;
}
function drumsOnly(): Session {
  const session = only(['kick', 'hats']);
  const hats = session.tracks.find((t) => t.id === 'hats')!;
  session.tracks.push({ ...structuredClone(hats), id: 'clap', name: 'Clap', role: 'percussion' });
  const clip = session.clips.find((c) => c.trackId === 'hats')!;
  session.clips.push({ ...structuredClone(clip), id: 'source-clap', trackId: 'clap' });
  return session;
}
function chordsFirst(): Session {
  return only(['pad', 'lead']);
}
function vocalFirst(): Session {
  const session = only(['pad']);
  const pad = session.tracks.find((t) => t.id === 'pad')!;
  const vocal: Track = {
    ...structuredClone(pad),
    id: 'vocal',
    name: 'Vocal take 3',
    role: 'unknown',
    roleSource: 'unresolved',
  };
  session.tracks.push(vocal);
  const clip: Clip = {
    id: 'vocal-clip',
    trackId: 'vocal',
    name: 'Vocal take 3',
    kind: 'audio',
    start: 0,
    duration: 32,
    startOffset: 0,
    loop: { enabled: false, start: 0, end: 32 },
    muted: false,
    notes: [],
    audio: {
      assetId: 'vocal-asset',
      warp: true,
      warpMode: 'complex',
      sampleOffset: 0,
      markers: [],
    },
  };
  session.clips.push(clip);
  return session;
}
function partialArrangement(): Session {
  const session = createFixtureSession();
  const lead = session.clips.find((c) => c.trackId === 'lead')!;
  lead.duration = 48; // crosses the end of the 8-bar region
  return session;
}
function unlabelled(): Session {
  const session = createFixtureSession();
  session.tracks.forEach((t, i) => {
    t.name = `Audio ${i + 1}`;
    t.role = 'unknown';
    t.roleSource = 'unresolved';
  });
  return session;
}
const context = (session: Session) =>
  describeStartingContext(discoverMaterial(session, source), session);
const steps = (session: Session) => {
  const material = discoverMaterial(session, source);
  return proposeNextSteps(describeStartingContext(material, session), material);
};

describe('starting context', () => {
  it('describes six families differently, from observations only', () => {
    expect(context(drumsOnly()).kind).toBe('drum-led');
    expect(context(chordsFirst()).kind).toBe('chord-led');
    const vocal = context(vocalFirst());
    expect(vocal.kind).toBe('vocal-led');
    expect(vocal.unanalysedAudio).toEqual(['Vocal take 3']);
    expect(vocal.basis.join(' ')).toContain('not analysed');
    expect(context(createFixtureSession()).kind).toBe('developed-groove');
    expect(context(partialArrangement()).kind).toBe('partial-arrangement');
    expect(context(unlabelled()).kind).toBe('ambiguous');
    expect(describeContextLine(context(drumsOnly()))).toContain('Drums only');
    expect(describeContextLine(context(drumsOnly()))).toContain('no bass');
  });
  it('offers different, relevant next steps per family, never more than three', () => {
    const drums = steps(drumsOnly());
    expect(drums.map((s) => s.id)).toEqual([
      'step-repeat-varied',
      'step-drum-intro',
      'step-add-bass',
    ]);
    expect(drums[2]!.kind).toBe('outside');
    expect(drums[2]!.searchQuery).toBe('bass');
    const chords = steps(chordsFirst());
    expect(chords[0]!.id).toBe('step-lead-second-pass');
    expect(chords[0]!.variations).toEqual([{ trackId: 'lead', omitPasses: [0] }]);
    const vocal = steps(vocalFirst());
    expect(vocal[0]!.id).toBe('step-keep-vocal');
    expect(vocal[0]!.goal).toContain('keep the vocal');
    expect(vocal[1]!.id).toBe('step-vocal-opens-alone');
    expect(vocal.at(-1)!.kind).toBe('outside');
    const groove = steps(createFixtureSession());
    expect(groove[0]!.kind).toBe('sections');
    expect(groove[0]!.sections?.map((s) => s.kind)).toEqual([
      'intro',
      'core',
      'variation',
      'outro',
    ]);
    const partial = steps(partialArrangement());
    expect(partial[0]!.id).toBe('step-extend-source');
    expect(partial[0]!.sourceRange).toEqual({ start: 0, end: 48, unit: 'beats' });
    const ambiguous = steps(unlabelled());
    expect(ambiguous.map((s) => s.id)).toEqual(['step-repeat-unchanged', 'step-name-two']);
    for (const family of [drums, chords, vocal, groove, partial, ambiguous])
      expect(family.length).toBeLessThanOrEqual(3);
  });
  it('every offered plan step actually plans on its family, with the vocal protected', async () => {
    const families: [string, Session][] = [
      ['drums', drumsOnly()],
      ['chords', chordsFirst()],
      ['vocal', vocalFirst()],
      ['groove', createFixtureSession()],
    ];
    for (const [name, session] of families)
      for (const step of steps(session).filter((s) => s.kind !== 'outside')) {
        const { result, plan } = await planRequest(session, {
          goal: step.goal ?? '',
          source,
          genre,
          ...(step.sections ? { sections: step.sections } : {}),
          ...(step.variations ? { variations: step.variations } : {}),
        });
        expect(result.question, `${name}: ${step.id}`).toBeUndefined();
        expect(plan?.status, `${name}: ${step.id}`).toBe('ready');
        if (name === 'vocal') expect(plan!.intent.protectedTrackIds).toContain('vocal');
      }
  });
});

describe('open-ended and creation requests', () => {
  it('classifies wording', () => {
    expect(readRequestKind('What should I do next?')).toEqual({ kind: 'open-ended' });
    expect(readRequestKind('any ideas')).toEqual({ kind: 'open-ended' });
    expect(readRequestKind('Write me a new bassline')).toEqual({
      kind: 'creation',
      wanted: 'bassline',
    });
    expect(readRequestKind('add some chords')).toEqual({ kind: 'creation', wanted: 'chords' });
    expect(readRequestKind('Make a 16 bar intro')).toEqual({ kind: 'concrete' });
    expect(readRequestKind('Make the drums enter later')).toEqual({ kind: 'concrete' });
  });
  it('answers "what next" with steps for this material, and a creation request with scope, not a repeat', async () => {
    const open = await planRequest(drumsOnly(), { goal: 'What should I do next?', source, genre });
    expect(open.plan).toBeUndefined();
    expect(open.result.question).toContain('steps below');
    expect(open.result.context?.kind).toBe('drum-led');
    expect(open.result.nextSteps?.map((s) => s.id)).toContain('step-add-bass');
    const creation = await planRequest(drumsOnly(), {
      goal: 'Write me a new bassline',
      source,
      genre,
    });
    expect(creation.plan).toBeUndefined();
    expect(creation.result.interpretation.status).toBe('unsupported');
    expect(creation.result.interpretation.explanation).toContain('does not write a bassline');
    expect(creation.result.nextSteps?.some((s) => s.kind === 'outside')).toBe(true);
  });
  it('an unchanged copy still works on renamed, unlabelled tracks', async () => {
    const { plan, result } = await planRequest(unlabelled(), { goal: '', source, genre });
    expect(result.context?.kind).toBe('ambiguous');
    expect(plan?.status).toBe('ready');
    expect(plan?.operations).toHaveLength(6);
  });
});
