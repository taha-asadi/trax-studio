import type { AutomationLane, Clip, ProducerIntent, Session } from '../contracts';
import { EngineError } from './utils';

const roles = ['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal', 'unknown'];
const workflows = ['develop', 'intro', 'outro', 'contrast', 'automation'];
const protections = ['source', 'notes', 'timing', 'expression', 'sound', 'routing'];
const genres = ['tech-house', 'vocal-house', 'future-rave', 'trance', 'unspecified'];
function fail(message: string): never {
  throw new EngineError('invalid_input', message);
}
function obj(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(`${name} must be an object.`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], name: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`${name}: unsupported field ${key}.`);
}
function str(value: unknown, name: string, max = 200): asserts value is string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > max ||
    /[\u0000-\u0008]/u.test(value)
  )
    fail(`${name} must be nonempty text, at most ${max} characters.`);
}
function number(value: unknown, name: string, min: number, max: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(`${name} is outside ${min} to ${max}.`);
}
function bool(value: unknown, name: string): void {
  if (typeof value !== 'boolean') fail(`${name} must be true or false.`);
}
function arr(value: unknown, name: string, max: number): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`${name} must be a bounded array.`);
}
function strings(value: unknown, name: string, max: number): void {
  arr(value, name, max);
  value.forEach((v) => str(v, name));
  if (new Set(value).size !== value.length) fail(`${name} contains duplicate identities.`);
}
export function validateRange(value: unknown, name: string): void {
  const r = obj(value, name);
  keys(r, ['start', 'end', 'unit'], name);
  number(r.start, `${name}.start`, 0, 1_000_000);
  number(r.end, `${name}.end`, 0, 1_000_000);
  if (r.unit !== 'beats' || r.end <= r.start || r.end - r.start > 2048)
    fail(`${name} must be a positive range of at most 2048 quarter-note beats.`);
}
export function validateIntent(value: unknown): asserts value is ProducerIntent {
  const i = obj(value, 'intent');
  keys(
    i,
    [
      'workflow',
      'source',
      'destination',
      'trackIds',
      'protectedTrackIds',
      'protections',
      'variations',
      'genre',
      'instruction',
      'acceptedCore',
      'automation',
      'sections',
      'acknowledgedUnknownDependencies',
    ],
    'intent',
  );
  if (i.acknowledgedUnknownDependencies !== undefined)
    bool(i.acknowledgedUnknownDependencies, 'acknowledgedUnknownDependencies');
  if (i.sections !== undefined) {
    arr(i.sections, 'sections', 8);
    for (const item of i.sections) {
      const section = obj(item, 'section');
      keys(
        section,
        ['kind', 'bars', 'repeats', 'variations', 'releaseRoles', 'keepRoles', 'variation'],
        'section',
      );
      for (const field of ['releaseRoles', 'keepRoles'] as const)
        if (section[field] !== undefined) strings(section[field], `section ${field}`, 8);
      if (section.variation !== undefined) bool(section.variation, 'section variation');
      if (section.repeats !== undefined) {
        number(section.repeats, 'section repeats', 1, 16);
        if (!Number.isInteger(section.repeats)) fail('Section repeats must be a whole number.');
      }
      if (!['intro', 'core', 'variation', 'outro', 'contrast'].includes(String(section.kind)))
        fail('Unsupported section kind.');
      if (section.bars !== undefined) {
        number(section.bars, 'section bars', 1, 1024);
        if (!Number.isInteger(section.bars)) fail('Section bars must be a whole number.');
      }
      if (section.variations !== undefined) arr(section.variations, 'section variations', 64);
    }
  }
  if (!workflows.includes(String(i.workflow))) fail('Unsupported workflow.');
  if (!genres.includes(String(i.genre))) fail('Unsupported genre context.');
  validateRange(i.source, 'source');
  validateRange(i.destination, 'destination');
  strings(i.trackIds, 'trackIds', 64);
  strings(i.protectedTrackIds, 'protectedTrackIds', 64);
  strings(i.protections, 'protections', 6);
  if (!(i.protections as string[]).every((p) => protections.includes(p)))
    fail('Unknown protection.');
  str(i.instruction, 'instruction', 4000);
  bool(i.acceptedCore, 'acceptedCore');
  arr(i.variations, 'variations', 64);
  for (const item of i.variations) {
    const v = obj(item, 'variation');
    keys(v, ['trackId', 'omitPasses'], 'variation');
    str(v.trackId, 'variation track');
    arr(v.omitPasses, 'omitPasses', 64);
    v.omitPasses.forEach((p) => {
      number(p, 'pass index', 0, 63);
      if (!Number.isInteger(p)) fail('Pass index must be an integer.');
    });
    if (new Set(v.omitPasses).size !== v.omitPasses.length) fail('Duplicate omitted pass.');
  }
  if (
    new Set((i.variations as { trackId: string }[]).map((v) => v.trackId)).size !==
    i.variations.length
  )
    fail('Each track may have one variation definition.');
  if (i.automation !== undefined) {
    const a = obj(i.automation, 'automation');
    keys(a, ['trackId', 'deviceId', 'parameterId', 'from', 'to', 'resetTo'], 'automation');
    ['trackId', 'deviceId', 'parameterId'].forEach((k) => str(a[k], `automation.${k}`));
    ['from', 'to', 'resetTo'].forEach((k) => number(a[k], `automation.${k}`, 0, 1));
  }
}
export function validateClip(value: unknown): asserts value is Clip {
  const c = obj(value, 'clip');
  keys(
    c,
    [
      'id',
      'trackId',
      'name',
      'kind',
      'start',
      'duration',
      'startOffset',
      'loop',
      'muted',
      'notes',
      'audio',
      'unsupportedSemantics',
      'ownerTaskId',
    ],
    'clip',
  );
  str(c.id, 'clip.id');
  str(c.trackId, 'clip.trackId');
  // Live legitimately leaves many clips unnamed. Identity is always the opaque ID.
  if (c.name !== '') str(c.name, 'clip.name', 1000);
  if (c.kind !== 'midi' && c.kind !== 'audio') fail('Unknown clip kind.');
  number(c.start, 'clip.start', 0, 1_000_000);
  // Observation must retain real sub-tick and long clips. Plan ranges bound writes separately.
  number(c.duration, 'clip.duration', Number.MIN_VALUE, 1_000_000);
  number(c.startOffset, 'clip.startOffset', 0, 1_000_000);
  bool(c.muted, 'clip.muted');
  const l = obj(c.loop, 'loop');
  keys(l, ['enabled', 'start', 'end'], 'loop');
  bool(l.enabled, 'loop.enabled');
  number(l.start, 'loop.start', 0, 1_000_000);
  number(l.end, 'loop.end', 0, 1_000_000);
  if (l.end <= l.start) fail('Loop end must follow start.');
  arr(c.notes, 'notes', 32768);
  const ids = new Set<string>();
  for (const item of c.notes) {
    const n = obj(item, 'note');
    keys(
      n,
      [
        'id',
        'pitch',
        'start',
        'duration',
        'velocity',
        'muted',
        'probability',
        'velocityDeviation',
        'releaseVelocity',
        'expression',
      ],
      'note',
    );
    str(n.id, 'note.id');
    if (ids.has(n.id)) fail('Duplicate note IDs.');
    ids.add(n.id);
    number(n.pitch, 'pitch', 0, 127);
    if (!Number.isInteger(n.pitch)) fail('MIDI pitch must be an integer.');
    number(n.start, 'note.start', -2048, 1_000_000);
    number(n.duration, 'note.duration', 1 / 960, 2048);
    number(n.velocity, 'velocity', 0, 127);
    number(n.probability, 'probability', 0, 1);
    number(n.velocityDeviation, 'velocityDeviation', -127, 127);
    number(n.releaseVelocity, 'releaseVelocity', 0, 127);
    bool(n.muted, 'note.muted');
    if (n.expression !== undefined) {
      const e = obj(n.expression, 'expression');
      keys(e, ['pitch', 'pressure', 'slide'], 'expression');
      for (const key of ['pitch', 'pressure', 'slide']) {
        arr(e[key], key, 4096);
        (e[key] as unknown[]).forEach((v) =>
          number(v, key, key === 'pitch' ? -128 : 0, key === 'pitch' ? 128 : 1),
        );
      }
    }
  }
  if (c.ownerTaskId !== undefined) str(c.ownerTaskId, 'ownerTaskId');
  if (c.unsupportedSemantics !== undefined)
    strings(c.unsupportedSemantics, 'unsupportedSemantics', 64);
  if (c.kind === 'audio') {
    const a = obj(c.audio, 'audio');
    keys(
      a,
      [
        'assetId',
        'warp',
        'warpMode',
        'sampleOffset',
        'markers',
        'gain',
        'pitchCoarse',
        'pitchFine',
        'sampleName',
        'sampleLength',
      ],
      'audio',
    );
    str(a.assetId, 'assetId');
    str(a.warpMode, 'warpMode');
    bool(a.warp, 'warp');
    number(a.sampleOffset, 'sampleOffset', 0, 1e12);
    arr(a.markers, 'markers', 4096);
    for (const item of a.markers) {
      const m = obj(item, 'warp marker');
      keys(m, ['beat', 'sample'], 'warp marker');
      number(m.beat, 'warp beat', -1_000_000, 1_000_000);
      number(m.sample, 'warp sample', -1e12, 1e12);
    }
    if (a.gain !== undefined) number(a.gain, 'gain', 0, 32);
    if (a.pitchCoarse !== undefined) number(a.pitchCoarse, 'pitchCoarse', -96, 96);
    if (a.pitchFine !== undefined) number(a.pitchFine, 'pitchFine', -100, 100);
    if (a.sampleName !== undefined) str(a.sampleName, 'sampleName', 256);
    if (a.sampleLength !== undefined) number(a.sampleLength, 'sampleLength', 0, 1e12);
  } else if (c.audio !== undefined) fail('MIDI clip cannot contain audio semantics.');
}
export function validateAutomation(value: unknown): asserts value is AutomationLane {
  const a = obj(value, 'automation lane');
  keys(
    a,
    [
      'id',
      'trackId',
      'deviceId',
      'parameterId',
      'name',
      'range',
      'unit',
      'points',
      'interpolation',
      'ownerTaskId',
    ],
    'automation lane',
  );
  ['id', 'trackId', 'deviceId', 'parameterId', 'name'].forEach((k) => str(a[k], k));
  validateRange(a.range, 'automation range');
  if (a.unit !== 'normalized' || !['linear', 'step'].includes(String(a.interpolation)))
    fail('Unsupported automation units/interpolation.');
  arr(a.points, 'automation points', 4096);
  if (a.points.length < 2) fail('Automation requires at least two points.');
  let prev = -Infinity;
  const range = a.range as { start: number; end: number };
  for (const item of a.points) {
    const p = obj(item, 'point');
    keys(p, ['beat', 'value'], 'point');
    number(p.beat, 'point.beat', range.start, range.end);
    number(p.value, 'point.value', 0, 1);
    if (p.beat <= prev) fail('Automation points must be strictly increasing.');
    prev = p.beat;
  }
}
export function validateSession(session: Session): void {
  str(session.id, 'session.id');
  str(session.revision, 'session.revision');
  str(session.connectionId, 'connectionId');
  str(session.name, 'session.name', 1000);
  if (!['fixture', 'native'].includes(session.mode)) fail('Unknown host mode.');
  bool(session.tempoChanges, 'tempoChanges');
  if (!session.capabilities) fail('Host capabilities are unavailable.');
  for (const key of [
    'read',
    'addMidiClip',
    'addAudioClip',
    'addAutomation',
    'restoreOwned',
    'operationStatus',
    'noteExpression',
    'linkedRouting',
    'audition',
  ] as const)
    bool(session.capabilities[key], `capability ${key}`);
  if (
    session.capabilities.dependencyCoverage !== undefined &&
    !['verified', 'partial', 'unknown'].includes(String(session.capabilities.dependencyCoverage))
  )
    fail('Unknown dependency coverage.');
  strings(session.capabilities.limitations, 'capability limitations', 64);
  number(session.tempo, 'tempo', 20, 999);
  number(session.meter?.numerator, 'meter numerator', 1, 32);
  number(session.meter?.denominator, 'meter denominator', 1, 32);
  if (!Number.isInteger(session.meter.numerator) || !Number.isInteger(session.meter.denominator))
    fail('Meter values must be integers.');
  arr(session.tracks, 'tracks', 256);
  arr(session.clips, 'clips', 8192);
  arr(session.automation, 'automation', 4096);
  if (
    new Set(session.tracks.map((t) => t.id)).size !== session.tracks.length ||
    new Set(session.clips.map((c) => c.id)).size !== session.clips.length ||
    new Set(session.automation.map((a) => a.id)).size !== session.automation.length
  )
    fail('Duplicate session object identities.');
  for (const track of session.tracks) {
    str(track.id, 'track.id');
    str(track.name, 'track.name', 1000);
    if (!roles.includes(track.role)) fail('Unknown track role.');
    if (!['producer', 'fixture', 'observed', 'unresolved'].includes(track.roleSource))
      fail('Unknown role provenance.');
    bool(track.muted, 'track.muted');
    number(track.gainDb, 'track.gainDb', -120, 24);
    strings(track.linkedTrackIds, 'linkedTrackIds', 64);
    if (!track.routing || typeof track.routing.output !== 'string')
      fail('Track routing unavailable.');
    if (track.routing.midiInputTrackId !== undefined)
      str(track.routing.midiInputTrackId, 'MIDI route identity');
    if (track.routing.sidechainSourceId !== undefined)
      str(track.routing.sidechainSourceId, 'sidechain route identity');
    arr(track.devices, 'devices', 128);
    if (new Set(track.devices.map((d) => d.id)).size !== track.devices.length)
      fail('Duplicate device identities.');
    for (const d of track.devices) {
      str(d.id, 'device.id');
      str(d.name, 'device.name', 1000);
      if (!['instrument', 'effect'].includes(d.kind)) fail('Unknown device kind.');
      arr(d.parameters, 'parameters', 1024);
      if (new Set(d.parameters.map((p) => p.id)).size !== d.parameters.length)
        fail('Duplicate parameter identities.');
      for (const p of d.parameters) {
        str(p.id, 'parameter.id');
        str(p.name, 'parameter.name', 1000);
        if (p.unit !== 'normalized') fail('Unsupported parameter unit.');
        number(p.value, 'parameter value', 0, 1);
        bool(p.automatable, 'automatable');
      }
    }
  }
  for (const clip of session.clips) {
    validateClip(clip);
    if (!session.tracks.some((t) => t.id === clip.trackId)) fail('Clip references missing track.');
  }
  for (const lane of session.automation) {
    validateAutomation(lane);
    if (!session.tracks.some((t) => t.id === lane.trackId))
      fail('Automation references missing track.');
  }
}
