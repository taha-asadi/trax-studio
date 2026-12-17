import type {
  AutomationLane,
  Operation,
  Plan,
  PreflightStatus,
  ProducerIntent,
  Session,
} from '../contracts';
import { selectGuidance } from '../knowledge';
import { createMusicalBrief } from './coaching';
import {
  clipRange,
  contains,
  copy,
  hasActiveMaterial,
  now,
  overlaps,
  protectedFingerprint,
  sourceFingerprint,
  uniqueId,
} from './utils';
import { validateIntent, validateSession } from './validation';

export function makePlan(session: Session, intent: ProducerIntent): Plan {
  validateIntent(intent);
  validateSession(session);
  const plan: Plan = {
    id: uniqueId('plan'),
    taskId: uniqueId('task'),
    createdAt: now(),
    sessionId: session.id,
    connectionId: session.connectionId,
    sourceRevision: session.revision,
    status: 'ready',
    title: titles[intent.workflow],
    summary: '',
    reasons: [],
    warnings: [],
    intent: copy(intent),
    operations: [],
    guidance: selectGuidance(intent, session),
    musicalBrief: createMusicalBrief(session, intent),
    sourceFingerprint: sourceFingerprint(session, intent.source, intent.trackIds),
    protectedFingerprint: protectedFingerprint(session),
    expectedEffects: [],
  };
  const fail = (status: PreflightStatus, message: string): Plan => {
    plan.status = status;
    plan.reasons.push(message);
    plan.operations = [];
    plan.summary = message;
    return plan;
  };
  if (
    !session.capabilities.read ||
    !session.capabilities.restoreOwned ||
    !session.capabilities.operationStatus
  )
    return fail(
      'cannot_verify_safely',
      'This host cannot yet verify reads, operation status and targeted restoration. Editing remains unavailable.',
    );
  if (
    session.mode === 'native' &&
    (intent.source.end - intent.source.start > 256 ||
      intent.destination.end - intent.destination.start > 256)
  )
    return fail(
      'unsupported_capability',
      'Native arrangement supports at most 256 beats (64 bars) in each source and destination range. Choose a smaller complete range.',
    );
  if (session.meter.numerator !== 4 || session.meter.denominator !== 4 || session.tempoChanges)
    return fail(
      'unsupported_capability',
      'This first implementation supports constant tempo in 4/4 only. Meter or tempo changes are retained without editing.',
    );
  if (!intent.trackIds.length)
    return fail(
      'needs_clarification',
      'Select the tracks whose existing material should be reused.',
    );
  if (!intent.protections.includes('source'))
    return fail(
      'insufficient_scope',
      'The original source is always protected. Include source protection to continue.',
    );
  const tracks = session.tracks.filter((t) => intent.trackIds.includes(t.id));
  if (tracks.length !== intent.trackIds.length)
    return fail(
      'needs_clarification',
      'A selected track identity is unavailable. Choose the current track IDs.',
    );
  // Unknown musical roles never block an unchanged copy: identity, scope, dependencies and
  // preservation are checked below. Role-dependent choices are made before planning.
  if (intent.protectedTrackIds.some((id) => !intent.trackIds.includes(id)))
    return fail('insufficient_scope', 'Protected track IDs must belong to the selected tracks.');
  if (intent.variations.some((v) => !intent.trackIds.includes(v.trackId)))
    return fail(
      'needs_clarification',
      'The requested layer change names a track that is not selected.',
    );
  if (
    intent.variations.some(
      (v) => intent.protectedTrackIds.includes(v.trackId) && v.omitPasses.length,
    )
  )
    return fail(
      'insufficient_scope',
      'A variation would withhold a protected track. Resolve that protection explicitly before planning.',
    );
  if (intent.workflow === 'automation') return automationPlan(session, plan, fail);
  if (intent.automation)
    return fail(
      'needs_clarification',
      'Use the dedicated scoped automation workflow for a parameter curve.',
    );
  if (!intent.acceptedCore)
    return fail(
      'needs_clarification',
      'Confirm that this is the loop you want to build from before previewing.',
    );
  if (overlaps(intent.source, intent.destination))
    return fail(
      'insufficient_scope',
      'The destination overlaps the protected source. Select an empty destination.',
    );
  const sourceLength = intent.source.end - intent.source.start,
    targetLength = intent.destination.end - intent.destination.start;
  const passes = targetLength / sourceLength;
  if (!Number.isInteger(passes) || passes < 1 || passes > 16) {
    const sourceBars = sourceLength / 4,
      targetBars = targetLength / 4;
    if (targetLength < sourceLength) {
      plan.resolutions = [
        {
          kind: 'set_destination_bars',
          bars: sourceBars,
          label: `Make the destination ${sourceBars} bars`,
        },
        {
          kind: 'set_source_bars',
          bars: targetBars,
          label: `Shorten the source to ${targetBars} bars`,
        },
      ];
      return fail(
        'unsupported_capability',
        `The destination (${targetBars} bars) is shorter than the source (${sourceBars} bars). Whole clips cannot be cropped, so make the destination ${sourceBars} bars or a multiple, or shorten the source to ${targetBars} bars. Nothing was changed.`,
      );
    }
    const lower = Math.max(1, Math.floor(passes)) * sourceBars,
      upper = Math.min(16, Math.ceil(passes)) * sourceBars;
    plan.resolutions = [...new Set([lower, upper])]
      .filter((bars) => bars >= sourceBars && bars <= 16 * sourceBars)
      .map((bars) => ({
        kind: 'set_destination_bars' as const,
        bars,
        label: `Make the destination ${bars} bars`,
      }));
    return fail(
      'unsupported_capability',
      `The destination (${targetBars} bars) is not a whole number of ${sourceBars}-bar repeats (one to sixteen). Use ${[...new Set([lower, upper])].join(' or ')} bars, or change the source length. Nothing was changed.`,
    );
  }
  if (intent.variations.some((v) => v.omitPasses.some((p) => p >= passes)))
    return fail(
      'needs_clarification',
      'A layer change refers to a repeat outside the destination.',
    );
  const sources = session.clips.filter(
    (c) => intent.trackIds.includes(c.trackId) && overlaps(clipRange(c), intent.source),
  );
  if (!sources.length)
    return fail(
      'no_change',
      'There are no clips in the source range, so there is nothing to copy. This does not prove silence in rendered audio.',
    );
  const crossing = sources.filter((c) => !contains(intent.source, clipRange(c)));
  if (crossing.length) {
    const trackName = (id: string) => session.tracks.find((t) => t.id === id)?.name ?? id;
    const names = [...new Set(crossing.map((c) => trackName(c.trackId)))];
    const start =
      Math.floor(Math.min(intent.source.start, ...crossing.map((c) => c.start)) / 4) * 4;
    const end =
      Math.ceil(Math.max(intent.source.end, ...crossing.map((c) => c.start + c.duration)) / 4) * 4;
    plan.resolutions = [
      ...(end - start <= 256 && start >= 0
        ? [
            {
              kind: 'set_source_range' as const,
              range: { start, end, unit: 'beats' as const },
              label: `Extend the source to bars ${start / 4 + 1} to ${end / 4 + 1} (${(end - start) / 4} bars)`,
            },
          ]
        : []),
      {
        kind: 'exclude_tracks' as const,
        trackIds: [...new Set(crossing.map((c) => c.trackId))],
        label: `Leave out ${names.join(', ')}`,
      },
    ];
    return fail(
      'unsupported_capability',
      `A clip on ${names.join(', ')} crosses the selection boundary (${crossing.map((c) => `${trackName(c.trackId)}: bar ${c.start / 4 + 1} to bar ${(c.start + c.duration) / 4 + 1}`).join('; ')}). Whole clips are copied as they are, so extend the source to include them completely or leave those tracks out.`,
    );
  }
  const unsupported = sources.filter((c) => c.unsupportedSemantics?.length);
  if (unsupported.length) {
    const trackName = (id: string) => session.tracks.find((t) => t.id === id)?.name ?? id;
    const names = [...new Set(unsupported.map((c) => trackName(c.trackId)))];
    plan.resolutions = [
      {
        kind: 'exclude_tracks',
        trackIds: [...new Set(unsupported.map((c) => c.trackId))],
        label: `Leave out ${names.join(', ')}`,
      },
    ];
    return fail(
      'unsupported_capability',
      `${names.join(', ')} cannot be copied yet: ${[...new Set(unsupported.flatMap((c) => c.unsupportedSemantics ?? []))].join(' ')} Leave those tracks out, or choose a range without them. Nothing was changed.`,
    );
  }
  if (
    (sources.some((c) => c.kind === 'midi') && !session.capabilities.addMidiClip) ||
    (sources.some((c) => c.kind === 'audio') && !session.capabilities.addAudioClip)
  )
    return fail('unsupported_capability', 'The host cannot copy one or more selected clip types.');
  if (
    sources.some((c) => c.notes.some((n) => n.expression)) &&
    !session.capabilities.noteExpression
  )
    return fail('unsupported_capability', 'This host cannot preserve the source note expression.');
  if (
    session.automation.some(
      (a) => intent.trackIds.includes(a.trackId) && overlaps(a.range, intent.source),
    )
  )
    return fail(
      'unsupported_capability',
      'The source contains arrangement automation. Copying its complete parameter context is not supported by this operation. Use a source without arrangement automation or a separately approved curve.',
    );
  if (
    session.clips.some(
      (c) => intent.trackIds.includes(c.trackId) && overlaps(clipRange(c), intent.destination),
    )
  )
    return fail(
      'insufficient_scope',
      'The destination contains existing clips on a selected track. Existing material is never overwritten.',
    );
  if (
    session.automation.some(
      (a) =>
        intent.trackIds.includes(a.trackId) &&
        a.range.start <= intent.destination.end &&
        a.range.end >= intent.destination.start,
    )
  )
    return fail(
      'insufficient_scope',
      'The destination contains existing automation or a boundary point. Choose an unoccupied range.',
    );
  for (const variation of intent.variations)
    if (
      tracks.find((t) => t.id === variation.trackId)?.muted ||
      !sources.some((c) => c.trackId === variation.trackId && hasActiveMaterial(c))
    )
      return fail(
        'no_change',
        'The requested layer is muted or has no active source clip events within its playback window. A named role does not prove that a removal or entry mechanism exists.',
      );
  const withheld = intent.variations.filter((v) => v.omitPasses.length);
  const dependenciesVerified = session.capabilities.linkedRouting;
  for (const track of tracks) {
    const dependencies = [
      ...track.linkedTrackIds,
      ...(track.routing.midiInputTrackId ? [track.routing.midiInputTrackId] : []),
      ...(track.routing.sidechainSourceId ? [track.routing.sidechainSourceId] : []),
    ];
    // A declared dependency is checked whether or not the host verified the whole graph: it is
    // known, so withholding its source while the dependent plays is refused outright.
    if (dependenciesVerified && dependencies.some((id) => !intent.trackIds.includes(id)))
      return fail(
        'insufficient_scope',
        `${track.name} depends on a track outside this scope. Select the verified source track as well.`,
      );
    for (const id of dependencies)
      for (let pass = 0; pass < passes; pass++) {
        const omitted = (tid: string) =>
          intent.variations.some((v) => v.trackId === tid && v.omitPasses.includes(pass));
        if (!omitted(track.id) && omitted(id))
          return fail(
            'cannot_verify_safely',
            `A variation removes ${session.tracks.find((t) => t.id === id)?.name ?? id}, which ${track.name} depends on (MIDI input, link or sidechain), while ${track.name} keeps playing. Choose an explicit compatible variation.`,
          );
        if (
          track.routing.sidechainSourceId === id &&
          !sources.some((c) => c.trackId === id && hasActiveMaterial(c))
        )
          return fail(
            'cannot_verify_safely',
            'The declared sidechain trigger has no active source material. Preserved pumping cannot be claimed. Other mechanisms may still be possible.',
          );
      }
  }
  // A declared dependency from any track in the set, selected or not, on a withheld track is
  // refused: the relationship is known, so no acknowledgement covers it.
  for (const v of withheld)
    for (const other of session.tracks) {
      if (other.id === v.trackId || intent.trackIds.includes(other.id)) continue;
      const dependsOnWithheld =
        other.linkedTrackIds.includes(v.trackId) ||
        other.routing.midiInputTrackId === v.trackId ||
        other.routing.sidechainSourceId === v.trackId;
      if (dependsOnWithheld)
        return fail(
          'cannot_verify_safely',
          `${other.name} depends on ${session.tracks.find((t) => t.id === v.trackId)?.name ?? v.trackId} (MIDI input, link or sidechain) and is not part of this copy, so withholding it cannot be verified safe. Keep it in every repeat or include ${other.name}.`,
        );
    }
  // Unknown is not "none": when the host cannot read sidechain or linked-track relationships, a
  // plan that withholds a track is not verified safe by an empty dependency list. It proceeds
  // only on the producer's explicit word, recorded on the intent and repeated in the plan.
  if (withheld.length && !dependenciesVerified) {
    const withheldNames = withheld.map(
      (v) => session.tracks.find((t) => t.id === v.trackId)?.name ?? v.trackId,
    );
    const list = withheldNames.join(', ');
    if (!intent.acknowledgedUnknownDependencies) {
      plan.resolutions = [
        {
          kind: 'acknowledge_unknown_dependencies',
          trackIds: withheld.map((v) => v.trackId),
          label: `Nothing is triggered by ${list} · continue`,
        },
        {
          kind: 'keep_tracks',
          trackIds: withheld.map((v) => v.trackId),
          label: `Keep ${list} in every repeat`,
        },
        {
          kind: 'repeat_unchanged',
          label: 'Repeat all eligible layers unchanged',
          explanation:
            'This replaces the section request and layer changes with an exact repeat. The source, destination and tracks you left out stay the same. Unsupported parts remain excluded. A new preview appears before you apply.',
        },
      ];
      return fail(
        'cannot_verify_safely',
        `This session does not expose sidechain or linked-track relationships to TRAX${session.capabilities.dependencyCoverage === 'partial' ? ' (only MIDI input routing is read from names)' : ''}, so it cannot verify that withholding ${list} leaves no other track silent or un-ducked. Confirm that nothing is triggered by ${list}, or keep ${list} in every repeat.`,
      );
    }
    plan.warnings.push(
      `Dependencies unverified: you confirmed that no other track is triggered by ${list}. Live did not verify sidechain or linked-track relationships; if a track is ducked or driven by ${list}, its sound will change in the passes where ${list} ${withheld.length === 1 ? 'is' : 'are'} withheld. Source material itself stays unchanged.`,
    );
  }
  if (
    ['intro', 'outro', 'contrast'].includes(intent.workflow) &&
    !intent.variations.some((v) => v.omitPasses.length > 0)
  )
    return fail(
      'needs_clarification',
      'This request needs an explicit layer entry or exit. Exact repetition alone does not establish the requested contrast or transition. Choose which layer should change.',
    );
  const operations: Operation[] = [];
  for (let pass = 0; pass < passes; pass++)
    for (const source of sources) {
      if (
        intent.variations.some((v) => v.trackId === source.trackId && v.omitPasses.includes(pass))
      )
        continue;
      const clip = copy(source);
      clip.id = `${plan.taskId}-clip-${operations.length}`;
      clip.ownerTaskId = plan.taskId;
      clip.start =
        intent.destination.start + (source.start - intent.source.start) + pass * sourceLength;
      operations.push({
        id: `${plan.taskId}-op-${operations.length}`,
        taskId: plan.taskId,
        type: 'add_clip',
        sourceClipId: source.id,
        clip,
      });
      const operationLimit = session.mode === 'native' ? 256 : 512;
      if (operations.length > operationLimit)
        return fail(
          'unsupported_capability',
          `This task would exceed the ${operationLimit}-object operation bound. Select a smaller range or fewer tracks.`,
        );
    }
  if (
    operations.reduce((sum, op) => sum + (op.type === 'add_clip' ? op.clip.notes.length : 0), 0) >
    100_000
  )
    return fail(
      'unsupported_capability',
      'This task would copy more than 100,000 note records. Select a smaller range.',
    );
  if (!operations.length)
    return fail('no_change', 'Every selected pass is omitted. No changes are needed.');
  plan.operations = operations;
  plan.summary = `Repeat the ${sourceLength / 4}-bar source ${passes} ${passes === 1 ? 'time' : 'times'} over ${targetLength / 4} bars using ${sources.length} source clips. ${intent.variations.length ? 'Only the chosen layer entries and exits differ.' : 'Every selected clip repeats exactly.'}`;
  plan.expectedEffects = [
    `Add ${operations.length} editable clip copies on the same tracks.`,
    session.mode === 'native'
      ? 'Use Live native duplication of supported whole MIDI clips. Verify the observed notes, bounds, loops and offsets.'
      : 'Keep source, MIDI notes, loop offsets, note expression, devices and routing unchanged.',
    session.mode === 'native'
      ? 'Leave the source and existing arrangement in place. Unobserved musical fields remain outside the verification claim.'
      : 'Keep unrelated arrangement and automation unchanged.',
  ];
  if (
    sources.every(
      (c) => c.muted || (c.kind === 'midi' && c.notes.every((n) => n.muted || n.velocity === 0)),
    )
  )
    plan.warnings.push(
      'All source clips or notes are disabled. The data copy may be valid, but an audible development goal is not demonstrated.',
    );
  if (session.mode === 'fixture')
    plan.warnings.push('This plan changes the demo project only. It does not edit Ableton.');
  else plan.warnings.push(...session.capabilities.limitations);
  plan.warnings.push(
    'Arrangement verification is separate from musical acceptance. Audition before keeping.',
  );
  return plan;
}

function automationPlan(
  session: Session,
  plan: Plan,
  fail: (status: PreflightStatus, message: string) => Plan,
): Plan {
  const intent = plan.intent,
    a = intent.automation;
  if (!a)
    return fail(
      'needs_clarification',
      'Choose an existing exposed parameter, initial value, target and reset baseline.',
    );
  if (!session.capabilities.addAutomation)
    return fail(
      'unsupported_capability',
      'The current host does not support verifiable scoped automation and restoration.',
    );
  if (!intent.trackIds.includes(a.trackId) || intent.trackIds.length !== 1)
    return fail(
      'insufficient_scope',
      'Scoped automation requires exactly one explicitly selected target track.',
    );
  if (intent.protectedTrackIds.includes(a.trackId) && intent.protections.includes('sound'))
    return fail(
      'insufficient_scope',
      'The target sound is protected. Release that protection explicitly before adding parameter automation.',
    );
  if (intent.variations.length)
    return fail(
      'needs_clarification',
      'Layer variations and parameter automation use separate plans.',
    );
  if (overlaps(intent.source, intent.destination))
    return fail(
      'insufficient_scope',
      'The curve would affect the protected original source. Select a candidate passage instead.',
    );
  const track = session.tracks.find((t) => t.id === a.trackId)!;
  const device = track.devices.find((d) => d.id === a.deviceId),
    parameter = device?.parameters.find((p) => p.id === a.parameterId);
  if (!parameter?.automatable)
    return fail(
      'unsupported_capability',
      'The requested parameter is absent or not exposed as automatable. Plugin internals are not inferred.',
    );
  if (a.resetTo !== parameter.value)
    return fail(
      'insufficient_scope',
      'The requested reset differs from the observed parameter baseline. Use the verified baseline.',
    );
  if (
    session.automation.some(
      (l) =>
        l.trackId === a.trackId &&
        l.deviceId === a.deviceId &&
        l.parameterId === a.parameterId &&
        l.range.start <= intent.destination.end &&
        l.range.end >= intent.destination.start,
    )
  )
    return fail(
      'insufficient_scope',
      'The parameter already has automation in this region or at its boundary. Existing curves are preserved.',
    );
  if (
    !session.clips.some(
      (c) => c.trackId === a.trackId && overlaps(clipRange(c), intent.destination),
    )
  )
    return fail(
      'no_change',
      'No candidate clip overlaps this parameter curve. An audible change cannot be assumed from an empty MIDI lane or unmeasured tails.',
    );
  if (a.from === a.to && a.to === a.resetTo)
    return fail('no_change', 'The curve equals the existing baseline throughout.');
  const lane: AutomationLane = {
    id: `${plan.taskId}-automation`,
    trackId: a.trackId,
    deviceId: a.deviceId,
    parameterId: a.parameterId,
    name: `${device!.name} / ${parameter.name}`,
    range: copy(intent.destination),
    unit: 'normalized',
    interpolation: 'linear',
    ownerTaskId: plan.taskId,
    points: [
      { beat: intent.destination.start, value: a.from },
      { beat: intent.destination.end - 1 / 960, value: a.to },
      { beat: intent.destination.end, value: a.resetTo },
    ],
  };
  plan.operations = [
    { id: `${plan.taskId}-op-0`, taskId: plan.taskId, type: 'add_automation', automation: lane },
  ];
  plan.summary = `Add a scoped ${parameter.name.toLowerCase()} curve to ${track.name}, then reset to the observed baseline.`;
  plan.expectedEffects = [
    'Add one local normalized parameter curve.',
    'Restore the observed baseline at the end.',
    'Preserve existing clips, source, other parameters and routing.',
  ];
  plan.warnings = [
    'This curve is verified as data. Unmeasured audio tails and musical suitability still require audition.',
    'A scoped demo effect is not proof of third-party plugin automation.',
  ];
  return plan;
}
const titles: Record<ProducerIntent['workflow'], string> = {
  develop: 'Develop the accepted core',
  intro: 'Create an opening from the core',
  outro: 'Create an ending from the core',
  contrast: 'Create a contrasting passage',
  automation: 'Shape a scoped parameter curve',
};
