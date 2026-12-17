import type { AutomationLane, Track } from '../contracts';
import { AudioValidationError } from './wav';

/** One explicitly identified original fixture DSP. Not a plugin compatibility layer. */
export function applyFixtureLowPass(
  signal: Float32Array,
  track: Track,
  lanes: AutomationLane[],
  startBeat: number,
  sampleRate: number,
  secondsPerBeat: number,
): string[] {
  const endBeat = startBeat + signal.length / sampleRate / secondsPerBeat;
  const scoped = lanes
    .filter(
      (lane) =>
        lane.trackId === track.id && lane.range.start < endBeat && lane.range.end > startBeat,
    )
    .sort((a, b) => a.range.start - b.range.start);
  const device = track.devices.find(
    (candidate) =>
      candidate.id === `${track.id}-filter` &&
      candidate.name === 'Fixture low-pass' &&
      candidate.kind === 'effect',
  );
  const parameter = device?.parameters.find(
    (candidate) => candidate.id === 'cutoff' && candidate.unit === 'normalized',
  );
  if (scoped.some((lane) => lane.deviceId !== device?.id || lane.parameterId !== 'cutoff'))
    throw new AudioValidationError(
      'This automation targets an effect the original fixture renderer cannot reproduce.',
    );
  const baseline = parameter?.value ?? 1;
  if (!Number.isFinite(baseline) || baseline < 0 || baseline > 1)
    throw new AudioValidationError('Invalid original fixture filter baseline.');
  let previousEnd = -Infinity;
  for (const lane of scoped) {
    if (
      lane.unit !== 'normalized' ||
      !['linear', 'step'].includes(lane.interpolation) ||
      lane.points.length < 2 ||
      lane.points.length > 4096 ||
      lane.range.start >= lane.range.end ||
      lane.range.start < previousEnd
    )
      throw new AudioValidationError('Unsupported or overlapping fixture filter automation.');
    previousEnd = lane.range.end;
    if (
      lane.points[0]!.beat !== lane.range.start ||
      lane.points.at(-1)!.beat !== lane.range.end ||
      lane.points.at(-1)!.value !== baseline
    )
      throw new AudioValidationError(
        'Fixture filter automation requires explicit scope and reset to its observed baseline.',
      );
    let previous = -Infinity;
    for (const point of lane.points) {
      if (
        !Number.isFinite(point.beat) ||
        !Number.isFinite(point.value) ||
        point.beat < lane.range.start ||
        point.beat > lane.range.end ||
        point.beat <= previous ||
        point.value < 0 ||
        point.value > 1
      )
        throw new AudioValidationError('Invalid fixture filter automation point.');
      previous = point.beat;
    }
  }
  if (baseline === 1 && scoped.length === 0) return [];
  let state = 0,
    laneIndex = 0,
    pointIndex = 0;
  const high = Math.min(12000, sampleRate * 0.45);
  for (let frame = 0; frame < signal.length; frame++) {
    const beat = startBeat + frame / sampleRate / secondsPerBeat;
    while (laneIndex < scoped.length && beat >= scoped[laneIndex]!.range.end) {
      laneIndex++;
      pointIndex = 0;
    }
    const lane = scoped[laneIndex];
    let value = baseline;
    if (lane && beat >= lane.range.start && beat < lane.range.end) {
      while (pointIndex < lane.points.length - 2 && beat >= lane.points[pointIndex + 1]!.beat)
        pointIndex++;
      const from = lane.points[pointIndex]!,
        to = lane.points[pointIndex + 1]!;
      value =
        lane.interpolation === 'step'
          ? from.value
          : from.value + ((to.value - from.value) * (beat - from.beat)) / (to.beat - from.beat);
    }
    const dry = signal[frame]!;
    if (value >= 1) {
      state = dry;
      continue;
    }
    const cutoff = 200 * (high / 200) ** value;
    const alpha = 1 - Math.exp((-2 * Math.PI * cutoff) / sampleRate);
    state += alpha * (dry - state);
    signal[frame] = state;
  }
  return scoped.map((lane) => lane.id);
}
