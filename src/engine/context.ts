import type { LayerVariation, Range, Role, SectionRequest, Session } from '../contracts';
import type { RegionMaterial } from './material';

/**
 * What the producer arrived with. A provisional description of the starting material (drums
 * only, chords first, a vocal, a developed groove, part of a longer arrangement) drawn from the
 * inferred parts and the clips in the region. It is never a label the producer has to assign,
 * never a claim about audio that was not analysed, and it grants nothing: it only changes which
 * next steps are offered and which question is worth asking.
 */
export type StartingKind =
  'drum-led' | 'chord-led' | 'vocal-led' | 'developed-groove' | 'partial-arrangement' | 'ambiguous';
export interface StartingContext {
  kind: StartingKind;
  label: string;
  /** Observations behind the description, in producer words. */
  basis: string[];
  present: Role[];
  /** Parts a groove usually has that this region does not (an observation, not a fault). */
  absent: Role[];
  unknownCount: number;
  /** Audio tracks whose content (key, timing, words) is not analysed. */
  unanalysedAudio: string[];
}
export interface NextStep {
  /** Interface key only; never an operation ID or grant. */
  id: string;
  /** plan: a supported request; sections: a composed arrangement; outside: not something TRAX does, with what it can do instead. */
  kind: 'plan' | 'sections' | 'outside';
  title: string;
  reason: string;
  /** Wording TRAX would interpret (rules route) to make this plan. */
  goal?: string;
  sections?: SectionRequest[];
  /** Explicit layer choices when wording cannot name the track. */
  variations?: LayerVariation[];
  sourceRange?: Range;
  /** A local library search that helps with an outside step. */
  searchQuery?: string;
  /** Pattern or lesson-record ids that inform the step (context, not permission). */
  evidenceIds: string[];
}

const drumRoles: Role[] = ['kick', 'hats', 'percussion'];

export function describeStartingContext(
  material: RegionMaterial,
  session: Session,
): StartingContext {
  const contributors = material.tracks.filter((t) => t.contributes && !t.container);
  const known = contributors.filter((t) => t.role.confidence !== 'unknown');
  const present: Role[] = [...new Set(known.map((t) => t.role.role))].filter(
    (r) => r !== 'unknown',
  );
  const has = (role: Role) => present.includes(role);
  const drums = drumRoles.some(has);
  const unknownCount = contributors.length - known.length;
  const unanalysedAudio = contributors
    .filter((t) => t.clips.some((c) => c.kind === 'audio'))
    .map((t) => t.name);
  const inRegion = new Set(contributors.map((t) => t.trackId));
  const elsewhere = session.tracks.filter(
    (t) => !inRegion.has(t.id) && session.clips.some((c) => c.trackId === t.id),
  ).length;
  const usual: Role[] = ['kick', 'bass', 'hats', 'lead', 'pad'];
  const absent = usual.filter((r) => !has(r));
  const basis: string[] = [];
  if (present.length) basis.push(`parts in the region: ${present.join(', ')}`);
  if (unknownCount)
    basis.push(
      `${unknownCount} ${unknownCount === 1 ? 'track' : 'tracks'} without an inferred part`,
    );
  if (unanalysedAudio.length)
    basis.push(
      `audio on ${unanalysedAudio.join(', ')}: key, timing and words are not analysed by TRAX`,
    );
  if (material.partial.length)
    basis.push(
      `${material.partial.length} ${material.partial.length === 1 ? 'clip crosses' : 'clips cross'} the range`,
    );
  if (elsewhere)
    basis.push(
      `${elsewhere} other ${elsewhere === 1 ? 'track has' : 'tracks have'} material outside this range`,
    );
  const done = (kind: StartingKind, label: string): StartingContext => ({
    kind,
    label,
    basis,
    present,
    absent,
    unknownCount,
    unanalysedAudio,
  });
  if (!contributors.length) return done('ambiguous', 'No material in this range');
  if (unknownCount > known.length) return done('ambiguous', 'Parts not inferred yet');
  if (material.partial.length) return done('partial-arrangement', 'Part of a longer arrangement');
  if (has('vocal') && !(has('kick') && has('bass'))) return done('vocal-led', 'A vocal first');
  if (drums && !has('bass') && !has('lead') && !has('pad') && !has('vocal'))
    return done('drum-led', 'Drums only');
  if (has('pad') && !drums && !has('bass')) return done('chord-led', 'Chords first');
  if (has('kick') && has('bass') && (has('lead') || has('hats') || has('pad')))
    return done('developed-groove', 'A developed groove');
  if (elsewhere > contributors.length)
    return done('partial-arrangement', 'Part of a longer arrangement');
  return done('ambiguous', 'A partial loop');
}

export type RequestKind =
  { kind: 'concrete' } | { kind: 'open-ended' } | { kind: 'creation'; wanted: string };
/** Open-ended ("what next?") and creation ("write a bassline") requests are not plan requests. */
export function readRequestKind(goal: string): RequestKind {
  const input = goal.toLowerCase();
  const creation =
    /\b(?:write|compose|generate|add|need|give me|come up with|make (?:me )?(?:a |an |some )?(?:new|fresh|better))\s+(?:me\s+)?(?:a |an |some |the |new |fresh |better )*(bass ?line|bass|melody|lead|chord progression|chords?|pads?|vocal|drums?|beat|kick pattern|hi-?hats?|percussion|riser)\b/.exec(
      input,
    );
  if (creation) return { kind: 'creation', wanted: creation[1]! };
  if (
    /\b(?:what(?:'s| is| should| do| can| could)? (?:i |we )?(?:do )?(?:next|now)|next steps?|what next|any ideas?|ideas\??$|suggest(?:ions?)?|where (?:do|should) (?:i|we) (?:go|take)|help me|not sure|what would you|options\??$)\b/.test(
      input,
    )
  )
    return { kind: 'open-ended' };
  return { kind: 'concrete' };
}

/**
 * At most three next steps that fit the starting material. Supported steps become ordinary plan
 * requests; anything TRAX does not do (writing notes, choosing sounds) is stated as outside its
 * scope together with what it can do instead. Nothing here is a musical verdict.
 */
export function proposeNextSteps(context: StartingContext, material: RegionMaterial): NextStep[] {
  const contributors = material.tracks.filter((t) => t.contributes && !t.container);
  const ofRole = (roles: Role[]) =>
    contributors.filter((t) => roles.includes(t.role.role) && !t.requiredBy.length);
  const decorative = ofRole(['hats', 'fx', 'percussion', 'pad']);
  const sourceBars = (material.region.end - material.region.start) / 4;
  const steps: NextStep[] = [];
  const repeatVaried: NextStep = {
    id: 'step-repeat-varied',
    kind: 'plan',
    title: 'Repeat it twice, one layer held back on the first pass',
    reason: `${decorative[0]?.name ?? 'A decorative layer'} sits out the first pass and returns, so the repeat is not identical. The original stays unchanged.`,
    goal: 'Repeat this twice with variation',
    evidenceIds: ['trax.d088', 'trax.d036'],
  };
  const unchanged: NextStep = {
    id: 'step-repeat-unchanged',
    kind: 'plan',
    title: `Repeat the ${sourceBars}-bar region unchanged`,
    reason: 'Works without any part labels. Nothing is added or changed; you hear the length.',
    goal: 'Repeat this loop once more',
    evidenceIds: ['trax.d042'],
  };
  switch (context.kind) {
    case 'drum-led': {
      if (decorative.length) steps.push(repeatVaried);
      if (decorative.length >= 2)
        steps.push({
          id: 'step-drum-intro',
          kind: 'plan',
          title: 'Stage a 32-bar drum intro',
          reason: `The first layer enters after ${sourceBars} bars, the other percussion halfway, so the opening builds instead of running flat.`,
          goal: 'Make a 32 bar intro',
          evidenceIds: ['trax.d080', 'trax.d081'],
        });
      steps.push({
        id: 'step-add-bass',
        kind: 'outside',
        title: 'A bass part is the usual next layer',
        reason:
          'TRAX does not write notes or choose sounds. Find a bass in Sounds, add it in Live, then develop the loop here. The lesson pairs the kick with a sub first and a mid bass after.',
        searchQuery: 'bass',
        evidenceIds: ['D008', 'D007'],
      });
      break;
    }
    case 'chord-led': {
      const lead = ofRole(['lead'])[0];
      if (lead)
        steps.push({
          id: 'step-lead-second-pass',
          kind: 'plan',
          title: `Let ${lead.name} enter on the second pass`,
          reason:
            'The chords open alone and the melodic part joins on the repeat; the chords themselves are copied unchanged.',
          goal: 'Repeat this twice',
          variations: [{ trackId: lead.trackId, omitPasses: [0] }],
          evidenceIds: ['trax.d036', 'D081'],
        });
      steps.push({
        ...unchanged,
        title: `Extend the chords by ${sourceBars} bars unchanged`,
        reason:
          'A chord-led opening can run on its own before the beat arrives; this only lengthens it.',
        evidenceIds: ['trax.d042', 'D047'],
      });
      steps.push({
        id: 'step-add-drums',
        kind: 'outside',
        title: 'Drums or a vocal come next, not from TRAX',
        reason:
          'TRAX copies and arranges what exists; it does not write a beat. Audition drum sounds in Sounds, add them in Live, then arrange the sections here.',
        searchQuery: 'drums',
        evidenceIds: ['D080'],
      });
      break;
    }
    case 'vocal-led': {
      steps.push({
        id: 'step-keep-vocal',
        kind: 'plan',
        title: 'Repeat the section with the vocal kept exactly as it is',
        reason:
          'The vocal is protected in the copy; its key, timing and words are not analysed, only preserved.',
        goal: 'Repeat this twice, keep the vocal',
        evidenceIds: ['D104', 'D044'],
      });
      const accompaniment = ofRole(['lead', 'pad']);
      if (accompaniment.length)
        steps.push({
          id: 'step-vocal-opens-alone',
          kind: 'plan',
          title: `Hold ${accompaniment.map((t) => t.name).join(' and ')} back on the first pass`,
          reason:
            'The vocal opens with less around it and the accompaniment returns on the repeat, as the lesson does with the hook.',
          goal: 'Repeat this twice, keep the vocal',
          variations: accompaniment.map((t) => ({ trackId: t.trackId, omitPasses: [0] })),
          evidenceIds: ['trax.d088', 'D088'],
        });
      steps.push({
        id: 'step-under-vocal',
        kind: 'outside',
        title: 'Chords or a bass under the vocal are yours to write',
        reason:
          'TRAX cannot hear the vocal’s key, so it does not propose harmony. Audition chord or bass sounds in Sounds and add them in Live; TRAX then arranges the sections.',
        searchQuery: 'chords',
        evidenceIds: [],
      });
      break;
    }
    case 'developed-groove': {
      steps.push({
        id: 'step-sections',
        kind: 'sections',
        title: 'Build intro → loop → variation → outro from this groove',
        reason:
          'Four sections from the same material: a staged opening, the loop, a repeat with one layer held back, and an exit. Each section is whole repeats and editable.',
        sections: [{ kind: 'intro' }, { kind: 'core' }, { kind: 'variation' }, { kind: 'outro' }],
        evidenceIds: ['trax.d080', 'trax.d081', 'trax.d088', 'trax.d116'],
      });
      if (decorative.length) steps.push(repeatVaried);
      steps.push({
        id: 'step-outro',
        kind: 'plan',
        title: `Make a ${sourceBars * 2}-bar outro`,
        reason:
          'The first decorative layer leaves before the final repeat; the foundation plays to the end.',
        goal: `Make a ${sourceBars * 2} bar outro`,
        evidenceIds: ['trax.d116', 'trax.d021'],
      });
      break;
    }
    case 'partial-arrangement': {
      if (material.suggestedRegion)
        steps.push({
          id: 'step-extend-source',
          kind: 'plan',
          title: `Extend the source to bars ${material.suggestedRegion.start / 4 + 1} to ${material.suggestedRegion.end / 4 + 1}`,
          reason: 'The crossing clips then fit completely and nothing has to be left out.',
          goal: '',
          sourceRange: material.suggestedRegion,
          evidenceIds: [],
        });
      steps.push({
        ...unchanged,
        title: `Repeat this region as it is${material.partial.length ? ', crossing clips left out' : ''}`,
        reason: material.partial.length
          ? 'Whole clips only: the tracks whose clips cross the range are named and left out, never cut.'
          : unchanged.reason,
      });
      break;
    }
    case 'ambiguous': {
      if (contributors.length) steps.push(unchanged);
      steps.push({
        id: 'step-name-two',
        kind: 'outside',
        title: 'Name the kick and the bass if you want entry and exit decisions',
        reason:
          'Those two parts decide what may leave; every other track can stay unlabelled. Unchanged copies never need labels.',
        evidenceIds: ['trax.d021'],
      });
      break;
    }
  }
  return steps.slice(0, 3).map((step) => ({
    ...step,
    evidenceIds: [...new Set(step.evidenceIds)],
  }));
}

/** One sentence for the companion: what the region looks like and what is not known. */
export function describeContextLine(context: StartingContext): string {
  const parts = [context.label];
  if (context.present.length) parts.push(context.present.join(', '));
  if (context.kind !== 'developed-groove' && context.absent.length)
    parts.push(`no ${context.absent.slice(0, 3).join(', ')} in this range`);
  if (context.unanalysedAudio.length) parts.push('audio not analysed');
  return parts.join(' · ');
}
