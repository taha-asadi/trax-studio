/** Audio evidence does not establish musical quality or producer acceptance. */
export interface AudioAssociation {
  sessionId: string;
  sessionRevision: number | string;
  sourceKind: 'synthetic-fixture' | 'user-import';
  scope: 'mix' | 'track' | 'stem' | 'unknown';
  startBeat: number | null;
  endBeat: number | null;
  association: 'fixture-derived' | 'user-associated-unverified';
  alignmentUncertaintyMs: number | null;
  cueOrMonitorIncluded: 'no' | 'unknown';
  externalProcessingConsent: false;
}

export interface DecodedAudio {
  sampleRate: number;
  channels: Float32Array[];
  frameCount: number;
  format: 'pcm8' | 'pcm16' | 'pcm24' | 'pcm32' | 'float32' | 'float64' | 'synthetic-float32';
}

export interface AudioLimits {
  maxBytes: number;
  maxDurationSeconds: number;
  maxChannels: number;
  maxSampleRate: number;
  maxDecodedBytes: number;
}

export const DEFAULT_AUDIO_LIMITS: Readonly<AudioLimits> = Object.freeze({
  maxBytes: 128 * 1024 * 1024,
  maxDurationSeconds: 600,
  maxChannels: 8,
  maxSampleRate: 192000,
  maxDecodedBytes: 256 * 1024 * 1024,
});

export interface ChannelMeasurement {
  samplePeak: number;
  samplePeakDbfs: number | null;
  rms: number;
  rmsDbfs: number | null;
  dcOffset: number;
  samplesAtOrAboveFullScale: number;
}

export interface PeakLevel {
  framesPerBucket: number;
  bucketCount: number;
  /** Interleaved minimum/maximum for each bucket, one array per channel. */
  channels: Float32Array[];
}

export interface AudioAnalysis {
  version: 1;
  method: 'sample-domain-linear-pcm-v1';
  sampleRate: number;
  frameCount: number;
  channelCount: number;
  durationSeconds: number;
  measurements: ChannelMeasurement[];
  samplePeakDbfs: number | null;
  rmsDbfs: number | null;
  peaks: PeakLevel[];
  unavailableMeasurements: ['truePeak', 'integratedLUFS', 'musicalQuality'];
  silenceDbfsRepresentation: 'null means negative infinity';
}
