import { useEffect, useRef, useState } from 'react';
import { Application, Graphics, Text } from 'pixi.js';
// Pixi's static shader synchronizers keep the renderer compatible with strict CSP.
import 'pixi.js/unsafe-eval';
import type { Plan, Session, Clip, Range } from '../contracts';
import type { AudioPlayer } from './audio-player';
export interface CanvasProps {
  session: Session;
  plan: Plan | null;
  source: Range;
  destination: Range;
  playing: boolean;
  player: AudioPlayer;
  playRange: Range | null;
  forceFallback?: boolean;
  focusTrackIds?: string[];
}
const colors: Record<string, number> = {
  kick: 0xf4b77b,
  bass: 0xaf9cef,
  lead: 0x85d8cb,
  hats: 0x7cb8f6,
  pad: 0xbaad83,
  fx: 0xdf9dc6,
};
export function MusicalCanvas(props: CanvasProps) {
  const element = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState(false);
  const [gpu, setGpu] = useState('Preparing canvas');
  const propsRef = useRef(props);
  propsRef.current = props;
  useEffect(() => {
    const container = element.current;
    if (!container) return;
    let app: Application | null = null;
    let disposed = false;
    let raf = 0;
    let draw: () => void = () => {};
    const observer = new ResizeObserver(() => draw());
    observer.observe(container);
    const run = async () => {
      if (props.forceFallback) {
        setFallback(true);
        setGpu('Accessible list');
        return;
      }
      try {
        setFallback(false);
        app = new Application();
        await app.init({
          width: container.clientWidth,
          height: container.clientHeight,
          backgroundAlpha: 0,
          antialias: true,
          autoStart: false,
          preference: 'webgl',
          resolution: Math.min(window.devicePixelRatio, 2),
          autoDensity: true,
          powerPreference: 'low-power',
        });
        if (disposed) {
          app.destroy(true);
          return;
        }
        container.appendChild(app.canvas);
        app.canvas.setAttribute('aria-hidden', 'true');
        setGpu('WebGL • on demand');
        app.canvas.addEventListener('webglcontextlost', () => {
          setFallback(true);
          setGpu('Graphics paused • controls available');
        });
        let playhead: Graphics | null = null;
        const text = (
          value: string,
          x: number,
          y: number,
          size = 11,
          color = 0x939b9d,
          weight: 'normal' | '600' = 'normal',
        ) => {
          const t = new Text({
            text: value,
            style: {
              fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
              fontSize: size,
              fill: color,
              fontWeight: weight,
            },
          });
          t.position.set(x, y);
          app!.stage.addChild(t);
          return t;
        };
        draw = () => {
          if (!app || disposed) return;
          const { session, plan, source, destination, focusTrackIds } = propsRef.current;
          const focused = focusTrackIds !== undefined;
          const tracks = focused
            ? session.tracks.filter((track) => focusTrackIds.includes(track.id))
            : session.tracks;
          const width = container.clientWidth,
            viewport = container.clientHeight;
          const compact = viewport < 240;
          const left = compact ? 68 : 100,
            right = compact ? 12 : 22,
            top = compact ? 49 : 68,
            bottom = compact ? 22 : 36;
          // Rows never compress below a readable height; with many tracks the canvas grows and
          // the wrapper scrolls instead of squeezing every name into a few pixels.
          const minRow = compact ? 18 : 26;
          const height = Math.max(viewport, top + bottom + minRow * Math.max(1, tracks.length));
          app.renderer.resize(width, height);
          app.stage.removeChildren().forEach((c) => c.destroy());
          const start = focused ? Math.max(0, Math.min(source.start, destination.start) - 4) : 0;
          const end = focused
            ? Math.max(source.end, destination.end) + 4
            : Math.max(
                source.end + 8,
                destination.end + 8,
                ...session.clips.map((clip) => clip.start + clip.duration + 4),
                64,
              );
          const x = (beat: number) =>
            left + ((beat - start) / (end - start)) * (width - left - right);
          const rowHeight = (height - top - bottom) / Math.max(1, tracks.length);
          const backdrop = new Graphics();
          app.stage.addChild(backdrop);
          backdrop
            .roundRect(
              x(source.start),
              27,
              Math.max(10, x(source.end) - x(source.start)),
              height - 52,
              6,
            )
            .fill({ color: 0x86d6c0, alpha: 0.038 });
          backdrop
            .roundRect(
              x(destination.start),
              27,
              Math.max(10, x(destination.end) - x(destination.start)),
              height - 52,
              6,
            )
            .fill({ color: 0xc9dbb0, alpha: 0.025 })
            .stroke({ color: 0xb6c89d, alpha: 0.15, width: 1 });
          const gridStep =
            4 *
            Math.max(
              1,
              2 **
                Math.ceil(Math.log2((end - start) / Math.max(4, (width - left - right) / 18) / 4)),
            );
          for (let beat = Math.ceil(start / gridStep) * gridStep; beat <= end; beat += gridStep) {
            const major = beat % (gridStep * 4) === 0;
            backdrop
              .moveTo(x(beat), top - 8)
              .lineTo(x(beat), height - bottom)
              .stroke({ color: 0x657073, alpha: major ? 0.22 : 0.08, width: 1 });
            if (major) text(String(beat / 4 + 1), x(beat) + 3, 8, 10, 0x929b9e);
          }
          text('SOURCE', x(source.start) + 7, 36, 9, 0x99caba, '600');
          if (plan?.sections?.length) {
            for (const section of plan.sections) {
              if (section.range.start > destination.start)
                backdrop
                  .moveTo(x(section.range.start), 27)
                  .lineTo(x(section.range.start), height - 25)
                  .stroke({ color: 0xb6c89d, alpha: 0.32, width: 1 });
              text(section.label.toUpperCase(), x(section.range.start) + 7, 36, 9, 0xcbdab6, '600');
            }
          } else
            text(
              plan ? 'PROPOSED ARRANGEMENT' : 'DESTINATION',
              x(destination.start) + 7,
              36,
              9,
              0xcbdab6,
              '600',
            );
          const added =
            plan?.status === 'ready'
              ? plan.operations.filter((op) => op.type === 'add_clip').map((op) => op.clip)
              : [];
          const renderClip = (clip: Clip, lane: number, proposed: boolean) => {
            const track = tracks[lane];
            if (!track || clip.start >= end || clip.start + clip.duration <= start) return;
            const color = colors[track.role] ?? 0x9aa4ae;
            const y = top + lane * rowHeight + (compact ? 3 : 7);
            const h = Math.max(5, rowHeight - (compact ? 6 : 17));
            const xx = x(Math.max(start, clip.start)) + 1,
              w = Math.max(2, x(Math.min(end, clip.start + clip.duration)) - xx - 1);
            const g = new Graphics();
            g.roundRect(xx, y, w, h, 3)
              .fill({ color, alpha: proposed ? 0.085 : 0.16 })
              .stroke({ color, alpha: proposed ? 0.5 : 0.28, width: 1 });
            const notes = clip.notes.filter((n) => !n.muted);
            const pitches = notes.map((n) => n.pitch);
            const min = Math.min(...pitches, 36),
              max = Math.max(...pitches, 72);
            const loopLength = clip.loop.end - clip.loop.start;
            for (const note of notes) {
              const initial = clip.loop.enabled
                ? clip.start +
                  ((((note.start - clip.startOffset) % loopLength) + loopLength) % loopLength)
                : clip.start + note.start - clip.startOffset;
              const count = clip.loop.enabled
                ? Math.min(128, Math.ceil(clip.duration / loopLength))
                : 1;
              for (let n = 0; n < count; n++) {
                const start = initial + (clip.loop.enabled ? n * loopLength : 0);
                if (
                  start < clip.start ||
                  start >= clip.start + clip.duration ||
                  x(start) < left ||
                  x(start) > width - right
                )
                  continue;
                const nx = x(start),
                  nw = Math.max(
                    1.5,
                    x(Math.min(start + note.duration, clip.start + clip.duration)) - nx,
                  );
                const ny =
                  y +
                  (compact ? 1 : 6) +
                  ((max - note.pitch) / (max - min + 1)) * Math.max(1, h - (compact ? 4 : 12));
                g.roundRect(
                  nx,
                  ny,
                  nw,
                  track.role === 'kick' || track.role === 'hats' ? 3 : 2.5,
                  1,
                ).fill({ color, alpha: proposed ? 0.6 : 0.86 });
              }
            }
            app!.stage.addChild(g);
          };
          tracks.forEach((track, index) => {
            const y = top + index * rowHeight;
            const color = colors[track.role] ?? 0xaabbcc;
            backdrop
              .moveTo(left, y + rowHeight)
              .lineTo(width - right, y + rowHeight)
              .stroke({ color: 0x657073, alpha: 0.12, width: 1 });
            const dot = new Graphics().circle(15, y + rowHeight / 2, 3).fill(color);
            app!.stage.addChild(dot);
            const dense = rowHeight < 34;
            const label = focused ? track.name : track.role.toUpperCase();
            const maxChars = compact ? 8 : dense ? 11 : 13;
            text(
              label.length > maxChars ? `${label.slice(0, maxChars - 1)}…` : label,
              27,
              y + rowHeight / 2 - (compact || dense ? 5 : 7),
              compact ? 8 : dense ? 9 : 10,
              0xc2c9c9,
              '600',
            );
            if (!compact && !dense)
              text(
                focused
                  ? track.role === 'unknown'
                    ? ''
                    : track.role.toUpperCase()
                  : ['kick', 'bass', 'lead'].includes(track.role)
                    ? 'PROTECTED'
                    : 'EXISTING',
                27,
                y + rowHeight / 2 + 7,
                7,
                0x788382,
              );
            session.clips
              .filter((c) => c.trackId === track.id)
              .forEach((c) => renderClip(c, index, false));
            added.filter((c) => c.trackId === track.id).forEach((c) => renderClip(c, index, true));
          });
          const curves = [
            ...session.automation,
            ...(plan?.status === 'ready'
              ? plan.operations
                  .filter((op) => op.type === 'add_automation')
                  .map((op) => op.automation)
              : []),
          ];
          for (const curve of curves) {
            const lane = tracks.findIndex((t) => t.id === curve.trackId);
            if (lane < 0) continue;
            const line = new Graphics();
            curve.points.forEach((point, index) => {
              const xx = x(point.beat),
                yy = top + lane * rowHeight + 3 + (1 - point.value) * Math.max(3, rowHeight - 7);
              if (index === 0) line.moveTo(xx, yy);
              else line.lineTo(xx, yy);
            });
            line.stroke({ color: 0xe6ecc3, width: 1.7, alpha: 0.9 });
            app.stage.addChild(line);
          }
          text('1 bar = 4 beats', left, height - 18, 9, 0x606b6c);
          text('Structure · no inferred audio', width - 176, height - 18, 9, 0x606b6c);
          playhead = new Graphics();
          app.stage.addChild(playhead);
          app.render();
          const frame = () => {
            if (disposed || !app || !playhead) return;
            const p = propsRef.current;
            playhead.clear();
            if (p.playing && p.playRange) {
              const beat = p.playRange.start + (p.player.position() * session.tempo) / 60;
              playhead
                .moveTo(x(beat), top - 10)
                .lineTo(x(beat), height - bottom)
                .stroke({ color: 0xe8f1d7, width: 1.5, alpha: 0.9 });
              app.render();
              raf = requestAnimationFrame(frame);
            }
          };
          cancelAnimationFrame(raf);
          if (propsRef.current.playing) raf = requestAnimationFrame(frame);
        };
        draw();
      } catch (error) {
        console.warn('Musical canvas unavailable:', error);
        setFallback(true);
        setGpu('Accessible list');
      }
    };
    void run();
    const repaint = () => draw();
    container.addEventListener('trax:paint', repaint);
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      container.removeEventListener('trax:paint', repaint);
      if (app?.renderer) app.destroy(true, { children: true });
    };
  }, [props.forceFallback]);
  useEffect(() => {
    element.current?.dispatchEvent(new Event('trax:paint'));
  }, [
    props.session,
    props.plan,
    props.source,
    props.destination,
    props.playing,
    props.playRange,
    props.focusTrackIds,
  ]);
  return (
    <div className="canvas-wrap">
      <div className="canvas-engine-label">{gpu}</div>
      <div
        ref={element}
        className={`musical-canvas ${fallback ? 'fallback' : ''}`}
        role="img"
        aria-label={`Arrangement view: ${props.focusTrackIds?.length ?? props.session.tracks.length} tracks. Source bars ${props.source.start / 4 + 1} to ${props.source.end / 4 + 1}. Destination bars ${props.destination.start / 4 + 1} to ${props.destination.end / 4 + 1}.`}
      />
      {fallback && (
        <div className="canvas-fallback">
          {props.session.tracks
            .filter(
              (track) =>
                props.focusTrackIds === undefined || props.focusTrackIds.includes(track.id),
            )
            .map((t) => (
              <div key={t.id}>
                <span style={{ color: t.color }}>{props.focusTrackIds ? t.name : t.role}</span>
                <span>
                  {props.session.clips.filter((c) => c.trackId === t.id).length} existing clips
                </span>
                <span>
                  {props.plan?.operations.filter(
                    (o) => o.type === 'add_clip' && o.clip.trackId === t.id,
                  ).length ?? 0}{' '}
                  proposed
                </span>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
