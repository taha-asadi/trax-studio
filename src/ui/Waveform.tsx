import { useEffect, useRef } from 'react';
import type { PreparedAudio } from './use-audio';
import type { AudioPlayer } from './audio-player';
export function Waveform({
  audio,
  playing,
  player,
}: {
  audio: PreparedAudio | null;
  playing: boolean;
  player: AudioPlayer;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const draw = () => {
      const ctx = c.getContext('2d');
      if (!ctx) return;
      const w = c.clientWidth,
        h = c.clientHeight,
        dpr = Math.min(devicePixelRatio, 2);
      c.width = w * dpr;
      c.height = h * dpr;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#293333';
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();
      if (!audio) return;
      const level =
        audio.analysis.peaks.find((p) => p.bucketCount < w * 2) ??
        audio.analysis.peaks[audio.analysis.peaks.length - 1];
      if (!level) return;
      const values = level.channels[0];
      const displayGain = 1 / (audio.analysis.measurements[0]?.samplePeak || 1);
      ctx.strokeStyle = audio.target === 'import' ? '#99b5d1' : '#b4d39e';
      ctx.lineWidth = 1.25;
      for (let x = 0; x < w; x += 2) {
        const bucket = Math.min(level.bucketCount - 1, Math.floor((x / w) * level.bucketCount));
        const min = values[bucket * 2],
          max = values[bucket * 2 + 1];
        ctx.beginPath();
        ctx.moveTo(x, h / 2 - max * displayGain * (h * 0.38));
        ctx.lineTo(x, h / 2 - min * displayGain * (h * 0.38));
        ctx.stroke();
      }
    };
    draw();
    const obs = new ResizeObserver(draw);
    obs.observe(c);
    return () => obs.disconnect();
  }, [audio]);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      const seconds = player.position();
      if (head.current)
        head.current.style.transform = `translateX(${audio ? (seconds / audio.analysis.durationSeconds) * 100 : 0}cqw)`;
      if (clock.current)
        clock.current.textContent = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
      if (playing) raf = requestAnimationFrame(update);
    };
    update();
    return () => cancelAnimationFrame(raf);
  }, [audio, playing, player]);
  return (
    <div
      className="waveform"
      aria-label={audio ? `Waveform from ${audio.name}` : 'No audio prepared'}
    >
      <canvas ref={canvas} />
      {audio && <span className="wave-scale">Channel 1 · peak fit</span>}
      {audio && <div ref={head} className="wave-head" />}
      {!audio && (
        <span className="wave-empty">Press play to render the demo audio, or import a WAV.</span>
      )}
      <span ref={clock} className="wave-clock">
        0:00
      </span>
    </div>
  );
}
