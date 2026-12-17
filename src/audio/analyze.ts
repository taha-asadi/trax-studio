import type { AudioAnalysis, DecodedAudio, PeakLevel } from './types';
import { AudioValidationError, validateDecodedAudio } from './wav';

export function amplitudeDbfs(amplitude: number): number | null {
  if (!Number.isFinite(amplitude) || amplitude < 0)
    throw new AudioValidationError('Amplitude must be finite and nonnegative.');
  return amplitude === 0 ? null : 20 * Math.log10(amplitude);
}

/** RMS includes DC; channels are measured independently. No loudness weighting or oversampling. */
export function analyzeAudio(
  audio: DecodedAudio,
  bucketSizes: readonly number[] = [128, 512, 2048, 8192],
): AudioAnalysis {
  validateDecodedAudio(audio);
  if (
    bucketSizes.length > 8 ||
    bucketSizes.some((size) => !Number.isInteger(size) || size < 16 || size > 65536)
  )
    throw new AudioValidationError('Invalid waveform resolution request.');
  const measurements = audio.channels.map((channel) => {
    let samplePeak = 0,
      sum = 0,
      squareSum = 0,
      samplesAtOrAboveFullScale = 0;
    for (let i = 0; i < channel.length; i++) {
      const value = channel[i]!;
      if (!Number.isFinite(value) || Math.abs(value) > 1000)
        throw new AudioValidationError('Cannot measure non-finite or implausibly large samples.');
      samplePeak = Math.max(samplePeak, Math.abs(value));
      sum += value;
      squareSum += value * value;
      if (Math.abs(value) >= 1) samplesAtOrAboveFullScale++;
    }
    const rms = Math.sqrt(squareSum / channel.length);
    return {
      samplePeak,
      samplePeakDbfs: amplitudeDbfs(samplePeak),
      rms,
      rmsDbfs: amplitudeDbfs(rms),
      dcOffset: sum / channel.length,
      samplesAtOrAboveFullScale,
    };
  });
  const peaks: PeakLevel[] = [...new Set(bucketSizes)]
    .sort((a, b) => a - b)
    .map((framesPerBucket) => {
      const bucketCount = Math.ceil(audio.frameCount / framesPerBucket);
      return {
        framesPerBucket,
        bucketCount,
        channels: audio.channels.map((channel) => {
          const values = new Float32Array(bucketCount * 2);
          for (let bucket = 0; bucket < bucketCount; bucket++) {
            let min = Infinity,
              max = -Infinity;
            const end = Math.min(channel.length, (bucket + 1) * framesPerBucket);
            for (let frame = bucket * framesPerBucket; frame < end; frame++) {
              min = Math.min(min, channel[frame]!);
              max = Math.max(max, channel[frame]!);
            }
            values[bucket * 2] = min;
            values[bucket * 2 + 1] = max;
          }
          return values;
        }),
      };
    });
  const overallRms = Math.sqrt(
    measurements.reduce((total, measurement) => total + measurement.rms ** 2, 0) /
      measurements.length,
  );
  return {
    version: 1,
    method: 'sample-domain-linear-pcm-v1',
    sampleRate: audio.sampleRate,
    frameCount: audio.frameCount,
    channelCount: audio.channels.length,
    durationSeconds: audio.frameCount / audio.sampleRate,
    measurements,
    samplePeakDbfs: amplitudeDbfs(
      Math.max(...measurements.map((measurement) => measurement.samplePeak)),
    ),
    rmsDbfs: amplitudeDbfs(overallRms),
    peaks,
    unavailableMeasurements: ['truePeak', 'integratedLUFS', 'musicalQuality'],
    silenceDbfsRepresentation: 'null means negative infinity',
  };
}
