/// <reference lib="webworker" />
import { analyzeAudio } from './analyze';
import { renderFixtureSession, type FixtureRenderOptions } from './fixture';
import type { AudioAnalysis, AudioAssociation, DecodedAudio } from './types';
import { decodeWav } from './wav';

export type AudioWorkerRequest =
  | { id: string; type: 'analyze-wav'; buffer: ArrayBuffer; association: AudioAssociation }
  | { id: string; type: 'render-fixture'; options: FixtureRenderOptions };
export type AudioWorkerResponse =
  | {
      id: string;
      ok: true;
      audio: DecodedAudio;
      analysis: AudioAnalysis;
      association: AudioAssociation;
      limitations: string[];
      renderedAutomationLaneIds?: string[];
    }
  | { id: string; ok: false; error: string };

/** Pure handler also exercised headlessly. The worker owns decode and analysis. */
export function processAudioRequest(request: AudioWorkerRequest): AudioWorkerResponse {
  try {
    if (!request || typeof request.id !== 'string' || request.id.length > 128)
      throw new Error('Invalid audio request.');
    if (request.type === 'render-fixture') {
      const rendered = renderFixtureSession(request.options);
      return {
        id: request.id,
        ok: true,
        audio: rendered.audio,
        analysis: analyzeAudio(rendered.audio),
        association: rendered.association,
        limitations: rendered.limitations,
        renderedAutomationLaneIds: rendered.renderedAutomationLaneIds,
      };
    }
    if (request.type === 'analyze-wav') {
      if (
        !request.association ||
        request.association.externalProcessingConsent !== false ||
        request.association.sourceKind !== 'user-import' ||
        request.association.association !== 'user-associated-unverified'
      )
        throw new Error('Imported audio requires explicit unverified local association.');
      const audio = decodeWav(request.buffer);
      return {
        id: request.id,
        ok: true,
        audio,
        analysis: analyzeAudio(audio),
        association: request.association,
        limitations: [
          'Imported WAV, associated by the user. Session identity, timing and audible scope are not independently verified.',
          'Sample peak and unweighted RMS are not true peak or LUFS. No musical verdict.',
        ],
      };
    }
    throw new Error('Unsupported audio request.');
  } catch (error) {
    return {
      id: request?.id ?? 'invalid',
      ok: false,
      error: error instanceof Error ? error.message : 'Audio processing failed.',
    };
  }
}

const workerScope =
  typeof self !== 'undefined' &&
  typeof WorkerGlobalScope !== 'undefined' &&
  self instanceof WorkerGlobalScope;
if (workerScope) {
  self.onmessage = (event: MessageEvent<AudioWorkerRequest>) => {
    const response = processAudioRequest(event.data);
    const transfers: Transferable[] = response.ok
      ? [
          ...response.audio.channels.map((channel) => channel.buffer as ArrayBuffer),
          ...response.analysis.peaks.flatMap((level) =>
            level.channels.map((channel) => channel.buffer as ArrayBuffer),
          ),
        ]
      : [];
    self.postMessage(response, { transfer: transfers });
  };
}
