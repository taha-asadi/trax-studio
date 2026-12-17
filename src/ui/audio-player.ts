import type { DecodedAudio } from '../audio/types';
/** One local playback voice. A new audition always stops the previous one. */
export class AudioPlayer {
  private context: AudioContext | null = null;
  private node: AudioBufferSourceNode | null = null;
  private gain: GainNode | null = null;
  private startedAt = 0;
  private duration = 0;
  private generation = 0;
  private level = 0.22;
  onEnded: () => void = () => {};
  onCompleted: () => void = () => {};
  async play(audio: DecodedAudio): Promise<boolean> {
    this.stop();
    const version = this.generation;
    this.context ??= new AudioContext();
    await this.context.resume();
    if (version !== this.generation) return false;
    const buffer = this.context.createBuffer(
      audio.channels.length,
      audio.frameCount,
      audio.sampleRate,
    );
    audio.channels.forEach((channel, index) =>
      buffer.copyToChannel(new Float32Array(channel), index),
    );
    this.node = this.context.createBufferSource();
    this.gain = this.context.createGain();
    this.gain.gain.value = this.level;
    this.node.buffer = buffer;
    this.node.connect(this.gain);
    this.gain.connect(this.context.destination);
    const node = this.node;
    node.onended = () => {
      if (this.node === node) {
        this.node = null;
        node.disconnect();
        this.gain?.disconnect();
        this.gain = null;
        this.onEnded();
        this.onCompleted();
      }
    };
    this.startedAt = this.context.currentTime;
    this.duration = buffer.duration;
    node.start();
    return true;
  }
  stop(): void {
    this.generation++;
    const node = this.node;
    this.node = null;
    if (node) {
      node.onended = null;
      try {
        node.stop();
      } catch {
        /* Already completed. */
      }
      node.disconnect();
    }
    this.gain?.disconnect();
    this.gain = null;
  }
  setVolume(value: number): void {
    this.level = Math.min(0.6, Math.max(0, value));
    if (this.gain && this.context)
      this.gain.gain.setTargetAtTime(this.level, this.context.currentTime, 0.03);
  }
  position(): number {
    return this.node && this.context
      ? Math.min(this.duration, Math.max(0, this.context.currentTime - this.startedAt))
      : 0;
  }
  get playing(): boolean {
    return this.node !== null;
  }
  async dispose(): Promise<void> {
    this.stop();
    await this.context?.close();
    this.context = null;
  }
}
