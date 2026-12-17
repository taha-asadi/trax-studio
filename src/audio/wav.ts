import { DEFAULT_AUDIO_LIMITS, type AudioLimits, type DecodedAudio } from './types';

export class AudioValidationError extends Error {
  readonly name = 'AudioValidationError';
}

function fail(message: string): never {
  throw new AudioValidationError(message);
}
function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(...Array.from({ length: 4 }, (_, i) => view.getUint8(offset + i)));
}
function writeFourCC(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < 4; i++) view.setUint8(offset + i, value.charCodeAt(i));
}

/** Strict bounded RIFF/WAVE reader. No compressed, RF64, extensible or big-endian guessing. */
export function decodeWav(buffer: ArrayBuffer, overrides: Partial<AudioLimits> = {}): DecodedAudio {
  const limits = { ...DEFAULT_AUDIO_LIMITS, ...overrides };
  if (!(buffer instanceof ArrayBuffer)) fail('WAV input must be an ArrayBuffer.');
  if (buffer.byteLength > limits.maxBytes) fail('Audio exceeds the permitted file size.');
  if (buffer.byteLength < 44) fail('WAV header is missing or truncated.');
  const view = new DataView(buffer);
  if (fourCC(view, 0) !== 'RIFF' || fourCC(view, 8) !== 'WAVE')
    fail('Choose a little-endian RIFF WAV file.');
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd !== buffer.byteLength) fail('WAV RIFF size does not match the complete file.');
  let format:
    | { tag: number; channels: number; sampleRate: number; blockAlign: number; bits: number }
    | undefined;
  let dataOffset = -1;
  let dataLength = 0;
  let chunkCount = 0;
  for (let offset = 12; offset < riffEnd;) {
    if (++chunkCount > 4096) fail('WAV contains too many chunks.');
    if (offset + 8 > riffEnd) fail('WAV chunk header is truncated.');
    const kind = fourCC(view, offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > riffEnd) fail('WAV chunk extends beyond the file.');
    if (kind === 'fmt ') {
      if (format || length < 16) fail('WAV format chunk is duplicated or incomplete.');
      const tag = view.getUint16(start, true);
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      const byteRate = view.getUint32(start + 8, true);
      const blockAlign = view.getUint16(start + 12, true);
      const bits = view.getUint16(start + 14, true);
      if (tag !== 1 && tag !== 3) fail('Only PCM and IEEE float WAV are currently supported.');
      if (channels < 1 || channels > limits.maxChannels) fail('Unsupported channel count.');
      if (sampleRate < 8000 || sampleRate > limits.maxSampleRate) fail('Unsupported sample rate.');
      if (tag === 1 && ![8, 16, 24, 32].includes(bits)) fail('Unsupported PCM bit depth.');
      if (tag === 3 && ![32, 64].includes(bits)) fail('Unsupported floating-point bit depth.');
      if (blockAlign !== (channels * bits) / 8 || byteRate !== sampleRate * blockAlign)
        fail('WAV frame alignment is inconsistent.');
      format = { tag, channels, sampleRate, blockAlign, bits };
    } else if (kind === 'data') {
      if (dataOffset >= 0) fail('Multiple WAV data chunks are not supported.');
      dataOffset = start;
      dataLength = length;
    }
    offset = start + length + (length % 2);
    if (offset > riffEnd) fail('WAV chunk padding is missing.');
  }
  if (!format || dataOffset < 0) fail('WAV must contain format and audio data chunks.');
  if (dataLength === 0 || dataLength % format.blockAlign)
    fail('WAV contains no complete audio frames.');
  const frameCount = dataLength / format.blockAlign;
  if (frameCount / format.sampleRate > limits.maxDurationSeconds)
    fail('Audio exceeds the permitted duration.');
  if (frameCount * format.channels * 4 > limits.maxDecodedBytes)
    fail('Decoded audio exceeds the memory limit.');
  const channels = Array.from({ length: format.channels }, () => new Float32Array(frameCount));
  const bytesPerSample = format.bits / 8;
  for (let frame = 0; frame < frameCount; frame++) {
    for (let channel = 0; channel < channels.length; channel++) {
      const offset = dataOffset + frame * format.blockAlign + channel * bytesPerSample;
      let sample: number;
      if (format.tag === 3)
        sample = format.bits === 32 ? view.getFloat32(offset, true) : view.getFloat64(offset, true);
      else if (format.bits === 8) sample = (view.getUint8(offset) - 128) / 128;
      else if (format.bits === 16) sample = view.getInt16(offset, true) / 32768;
      else if (format.bits === 24) {
        let raw =
          view.getUint8(offset) |
          (view.getUint8(offset + 1) << 8) |
          (view.getUint8(offset + 2) << 16);
        if (raw & 0x800000) raw |= 0xff000000;
        sample = raw / 8388608;
      } else sample = view.getInt32(offset, true) / 2147483648;
      if (!Number.isFinite(sample) || Math.abs(sample) > 1000)
        fail('WAV contains non-finite or implausibly large samples.');
      channels[channel]![frame] = sample;
    }
  }
  return {
    sampleRate: format.sampleRate,
    frameCount,
    channels,
    format: `${format.tag === 1 ? 'pcm' : 'float'}${format.bits}` as DecodedAudio['format'],
  };
}

export function validateDecodedAudio(audio: DecodedAudio): void {
  if (!Number.isInteger(audio.sampleRate) || audio.sampleRate < 8000 || audio.sampleRate > 192000)
    fail('Invalid decoded sample rate.');
  if (
    !Number.isInteger(audio.frameCount) ||
    audio.frameCount < 1 ||
    audio.frameCount > audio.sampleRate * 600
  )
    fail('Invalid decoded frame count.');
  if (!Array.isArray(audio.channels) || audio.channels.length < 1 || audio.channels.length > 8)
    fail('Invalid decoded channels.');
  if (audio.frameCount * audio.channels.length * 4 > DEFAULT_AUDIO_LIMITS.maxDecodedBytes)
    fail('Decoded audio exceeds the memory limit.');
  for (const channel of audio.channels) {
    if (!(channel instanceof Float32Array) || channel.length !== audio.frameCount)
      fail('Decoded channel lengths do not agree.');
  }
}

/** Export ordinary 16-bit PCM. Export intentionally clips out-of-range values. */
export function encodeWav(audio: DecodedAudio): ArrayBuffer {
  validateDecodedAudio(audio);
  const channels = audio.channels.length;
  const dataLength = audio.frameCount * channels * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  writeFourCC(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeFourCC(view, 8, 'WAVE');
  writeFourCC(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeFourCC(view, 36, 'data');
  view.setUint32(40, dataLength, true);
  for (let frame = 0; frame < audio.frameCount; frame++)
    for (let channel = 0; channel < channels; channel++) {
      const sample = audio.channels[channel]![frame]!;
      if (!Number.isFinite(sample)) fail('Cannot export non-finite samples.');
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(
        44 + (frame * channels + channel) * 2,
        Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767),
        true,
      );
    }
  return buffer;
}
