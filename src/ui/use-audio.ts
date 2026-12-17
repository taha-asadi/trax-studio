import { useEffect, useRef, useState } from 'react';
import type { AudioWorkerRequest, AudioWorkerResponse } from '../audio/worker';
import type { Session, Range } from '../contracts';
import type { AudioFile } from './host';
import { host } from './host';
import { AudioPlayer } from './audio-player';
export type PreparedAudio = Extract<AudioWorkerResponse, { ok: true }> & {
  name: string;
  target: 'source' | 'candidate' | 'import';
};
export function useAudio() {
  const worker = useRef<Worker | null>(null);
  const generation = useRef(0);
  const player = useRef(new AudioPlayer());
  const waiting = useRef(
    new Map<string, { resolve: (r: AudioWorkerResponse) => void; reject: (e: Error) => void }>(),
  );
  const [prepared, setPrepared] = useState<PreparedAudio | null>(null);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const w = new Worker(new URL('../audio/worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = (event: MessageEvent<AudioWorkerResponse>) => {
      const item = waiting.current.get(event.data.id);
      waiting.current.delete(event.data.id);
      item?.resolve(event.data);
    };
    w.onerror = () => {
      for (const item of waiting.current.values())
        item.reject(new Error('Audio preparation stopped. Try a smaller WAV file.'));
      waiting.current.clear();
      setBusy(false);
    };
    const p = player.current;
    p.onEnded = () => setPlaying(false);
    return () => {
      generation.current++;
      worker.current = null;
      w.terminate();
      for (const item of waiting.current.values()) item.reject(new Error('Audio worker closed.'));
      waiting.current.clear();
      void p.dispose();
    };
  }, []);
  const request = (
    message: AudioWorkerRequest,
    transfer: Transferable[] = [],
  ): Promise<AudioWorkerResponse> =>
    new Promise((resolve, reject) => {
      if (!worker.current) {
        reject(new Error('Audio worker is not ready.'));
        return;
      }
      waiting.current.set(message.id, { resolve, reject });
      worker.current.postMessage(message, transfer);
    });
  const prepare = async (
    session: Session,
    range: Range,
    target: 'source' | 'candidate',
  ): Promise<PreparedAudio | null> => {
    if (session.mode === 'native') {
      setError(
        'Playback for a Live session comes from Ableton. Demo audio cannot stand in for it.',
      );
      return null;
    }
    const version = ++generation.current;
    setError(null);
    setBusy(true);
    player.current.stop();
    setPlaying(false);
    try {
      const result = await request({
        id: crypto.randomUUID(),
        type: 'render-fixture',
        options: { session, startBeat: range.start, endBeat: range.end, sampleRate: 22050 },
      });
      if (version !== generation.current) return null;
      if (!result.ok) throw new Error(result.error);
      const audio = {
        ...result,
        name: target === 'source' ? 'Original loop' : 'Arrangement',
        target,
      };
      setPrepared(audio);
      return audio;
    } catch (e) {
      if (version === generation.current)
        setError(e instanceof Error ? e.message : 'Audio could not be prepared.');
      return null;
    } finally {
      if (version === generation.current) setBusy(false);
    }
  };
  const importFile = async (file: AudioFile, session: Session): Promise<void> => {
    const version = ++generation.current;
    setError(null);
    setBusy(true);
    player.current.stop();
    setPlaying(false);
    try {
      const data = await host.readAudio(file.id);
      const buffer = new Uint8Array(data).buffer;
      const result = await request(
        {
          id: crypto.randomUUID(),
          type: 'analyze-wav',
          buffer,
          association: {
            sessionId: session.id,
            sessionRevision: session.revision,
            sourceKind: 'user-import',
            scope: 'unknown',
            startBeat: null,
            endBeat: null,
            association: 'user-associated-unverified',
            alignmentUncertaintyMs: null,
            cueOrMonitorIncluded: 'unknown',
            externalProcessingConsent: false,
          },
        },
        [buffer],
      );
      if (version !== generation.current) return;
      if (!result.ok) throw new Error(result.error);
      setPrepared({ ...result, name: file.name, target: 'import' });
    } catch (e) {
      if (version === generation.current)
        setError(e instanceof Error ? e.message : 'Audio import failed.');
    } finally {
      if (version === generation.current) setBusy(false);
    }
  };
  const play = async (audio = prepared) => {
    if (!audio) return;
    const version = generation.current;
    try {
      const started = await player.current.play(audio.audio);
      if (version === generation.current) setPlaying(started && player.current.playing);
    } catch (e) {
      if (version === generation.current)
        setError(e instanceof Error ? e.message : 'Playback unavailable.');
    }
  };
  const stop = () => {
    generation.current++;
    player.current.stop();
    setBusy(false);
    setPlaying(false);
  };
  const clear = () => {
    stop();
    setPrepared(null);
  };
  return {
    prepared,
    busy,
    playing,
    error,
    prepare,
    importFile,
    play,
    stop,
    clear,
    player: player.current,
  };
}
