import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioPlayer } from '../src/ui/audio-player';
import type { DecodedAudio } from '../src/audio';

const pcm: DecodedAudio = {
  sampleRate: 8000,
  frameCount: 8000,
  channels: [new Float32Array(8000)],
  format: 'synthetic-float32',
};
interface Voice {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
  buffer: unknown;
}
let resumes: (() => void)[], voices: Voice[], contexts: FakeAudioContext[];
class FakeAudioContext {
  currentTime = 0;
  destination = {};
  state = 'suspended';
  constructor() {
    contexts.push(this);
  }
  resume() {
    return new Promise<void>((resolve) =>
      resumes.push(() => {
        this.state = 'running';
        resolve();
      }),
    );
  }
  createBuffer(channels: number, frames: number, sampleRate: number) {
    return { duration: frames / sampleRate, copyToChannel: vi.fn() };
  }
  createBufferSource() {
    const voice: Voice = {
      start: vi.fn(),
      stop: vi.fn(),
      disconnect: vi.fn(),
      connect: vi.fn(),
      onended: null,
      buffer: null,
    };
    voices.push(voice);
    return voice;
  }
  createGain() {
    return { gain: { value: 0, setTargetAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
  }
  close = vi.fn(async () => {
    this.state = 'closed';
  });
}
beforeEach(() => {
  resumes = [];
  voices = [];
  contexts = [];
  vi.stubGlobal('AudioContext', FakeAudioContext);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('single-voice playback lifecycle with mocked Web Audio scheduling', () => {
  it('does not start a stale buffer if Stop was requested while context resume was pending', async () => {
    const player = new AudioPlayer(),
      play = player.play(pcm);
    player.stop();
    resumes[0]!();
    await play;
    expect(voices.reduce((total, voice) => total + voice.start.mock.calls.length, 0)).toBe(0);
    expect(player.playing).toBe(false);
    await player.dispose();
  });
  it('keeps only the newest playback when two resume promises complete out of order', async () => {
    const player = new AudioPlayer(),
      first = player.play(pcm),
      second = player.play(pcm);
    resumes[1]!();
    await second;
    resumes[0]!();
    await first;
    expect(voices.reduce((total, voice) => total + voice.start.mock.calls.length, 0)).toBe(1);
    expect(player.playing).toBe(true);
    await player.dispose();
  });
  it('reports natural completion exactly once and never treats an explicit Stop as completion', async () => {
    const player = new AudioPlayer();
    player.onCompleted = vi.fn();
    player.onEnded = vi.fn();
    const play = player.play(pcm);
    resumes[0]!();
    await play;
    const first = voices[0]!;
    first.onended!();
    first.onended?.();
    expect(player.onCompleted).toHaveBeenCalledTimes(1);
    expect(player.onEnded).toHaveBeenCalledTimes(1);
    expect(player.playing).toBe(false);
    const next = player.play(pcm);
    resumes[1]!();
    await next;
    player.stop();
    expect(voices[1]!.onended).toBeNull();
    expect(player.onCompleted).toHaveBeenCalledTimes(1);
    await player.dispose();
  });
  it('cannot restart playback after disposing while resume was pending', async () => {
    const player = new AudioPlayer(),
      play = player.play(pcm);
    await player.dispose();
    resumes[0]!();
    await play;
    expect(voices.reduce((total, voice) => total + voice.start.mock.calls.length, 0)).toBe(0);
    expect(contexts[0]!.close).toHaveBeenCalledTimes(1);
    expect(player.playing).toBe(false);
  });
});
