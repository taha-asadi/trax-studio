import type { Interpretation } from '../contracts';
import { interpretProposal, type BoundedIntentProposal, type InterpretationContext } from './local';

export interface ProviderAuthorization {
  authorized: boolean;
  approvedEndpoint: string;
  textConsent: boolean;
  sessionSummaryConsent: boolean;
  /** No raw MIDI, paths, audio, device chains or project names are sent. */
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxRequests: number;
  maxTotalCostUsd: number;
  maxCostPerRequestUsd: number;
}
export interface ProviderConfig {
  endpoint: string;
  credential: string;
  timeoutMs?: number;
  authorization: ProviderAuthorization;
  /** Usage already reserved in earlier sessions, so limits hold across restarts. */
  initialUsage?: { requestsReserved: number; costReservedUsd: number };
}
export interface TransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  maxResponseBytes: number;
  redirect: 'error';
}
export interface TransportResponse {
  status: number;
  body: string;
  finalUrl?: string;
}
export type ProviderTransport = (request: TransportRequest) => Promise<TransportResponse>;
export interface ProviderResult {
  interpretation: Interpretation;
  usage: { requestsReserved: number; costReservedUsd: number };
  mode: 'configured-provider';
}
export class ProviderError extends Error {
  constructor(
    public readonly code:
      | 'not_authorized'
      | 'invalid_configuration'
      | 'budget_exceeded'
      | 'payload_rejected'
      | 'timeout'
      | 'transport_failed'
      | 'invalid_response',
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

/** Optional real transport, never called implicitly. Stream cap precedes JSON parsing. */
export function createFetchTransport(
  fetchImpl: typeof fetch = globalThis.fetch,
): ProviderTransport {
  return async (request) => {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    const declared = Number(response.headers.get('content-length'));
    if (declared > request.maxResponseBytes) {
      await response.body?.cancel();
      throw new ProviderError(
        'invalid_response',
        'Provider response exceeds the approved data limit.',
      );
    }
    if (!response.body)
      throw new ProviderError('invalid_response', 'Provider returned no response body.');
    const reader = response.body.getReader(),
      decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '',
      bytes = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > request.maxResponseBytes) {
          await reader.cancel();
          throw new ProviderError(
            'invalid_response',
            'Provider response exceeds the approved data limit.',
          );
        }
        body += decoder.decode(next.value, { stream: true });
      }
      body += decoder.decode();
      return { status: response.status, body, finalUrl: response.url || request.url };
    } finally {
      reader.releaseLock();
    }
  };
}

function validateEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ProviderError(
      'invalid_configuration',
      'Provider endpoint must be a valid HTTPS URL.',
    );
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search)
    throw new ProviderError(
      'invalid_configuration',
      'Provider endpoint must use HTTPS without embedded credentials, fragments or query parameters.',
    );
  return url;
}
function parseProposal(value: unknown): BoundedIntentProposal {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError(
      'invalid_response',
      'Provider must return one bounded JSON intent object.',
    );
  const object = value as Record<string, unknown>;
  const keys = ['workflow', 'destinationBars', 'sourceBars', 'destinationBar', 'hatEntryPass'];
  if (
    Object.keys(object).some((key) => !keys.includes(key)) ||
    !['develop', 'intro', 'outro', 'contrast'].includes(String(object.workflow))
  )
    throw new ProviderError(
      'invalid_response',
      'Provider returned an unsupported intent field or workflow.',
    );
  for (const key of keys.slice(1))
    if (
      object[key] !== undefined &&
      (typeof object[key] !== 'number' ||
        !Number.isInteger(object[key]) ||
        (object[key] as number) < 1 ||
        (object[key] as number) > (key === 'destinationBar' ? 4096 : 128))
    )
      throw new ProviderError(
        'invalid_response',
        'Provider returned an out-of-range musical value.',
      );
  return object as unknown as BoundedIntentProposal;
}

/**
 * Provider-neutral HTTPS JSON-intent gateway contract. No SDK, ambient credentials,
 * default endpoint, file access or live request. The caller injects transport.
 * Reserve the entire approved per-request upper cost bound before dispatch. A
 * failed/uncertain request is never refunded or silently retried.
 */
export function createBoundedProvider(config: ProviderConfig, transport: ProviderTransport) {
  const authorization = structuredClone(config.authorization);
  const endpoint = validateEndpoint(config.endpoint).href;
  const approved = validateEndpoint(authorization.approvedEndpoint).href;
  const credential = config.credential;
  const timeoutMs = config.timeoutMs ?? 10000;
  let requestsReserved = Math.max(0, Math.floor(config.initialUsage?.requestsReserved ?? 0)),
    costReservedUsd = Math.max(0, config.initialUsage?.costReservedUsd ?? 0);
  if (!Number.isFinite(requestsReserved) || !Number.isFinite(costReservedUsd))
    throw new ProviderError('invalid_configuration', 'Provider usage record is invalid.');
  if (
    endpoint !== approved ||
    !credential ||
    credential.length > 8192 ||
    /[\r\n]/.test(credential) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60000
  )
    throw new ProviderError('invalid_configuration', 'Provider configuration is invalid.');
  const numeric = [
    authorization.maxRequestBytes,
    authorization.maxResponseBytes,
    authorization.maxRequests,
    authorization.maxTotalCostUsd,
    authorization.maxCostPerRequestUsd,
  ];
  if (
    numeric.some((value) => !Number.isFinite(value) || value <= 0) ||
    !Number.isInteger(authorization.maxRequests) ||
    authorization.maxRequestBytes > 32768 ||
    authorization.maxResponseBytes > 16384
  )
    throw new ProviderError(
      'invalid_configuration',
      'Provider requires explicit bounded payload, request and spending limits.',
    );
  return {
    usage: () => ({ requestsReserved, costReservedUsd }),
    async interpret(instruction: string, context: InterpretationContext): Promise<ProviderResult> {
      if (
        !authorization.authorized ||
        !authorization.textConsent ||
        !authorization.sessionSummaryConsent
      )
        throw new ProviderError(
          'not_authorized',
          'External interpretation is off until provider, text, minimal session data and cost limits are explicitly approved.',
        );
      if (
        typeof instruction !== 'string' ||
        instruction.length < 1 ||
        instruction.length > 4000 ||
        /(?:\/Users\/|[A-Za-z]:\\|sk-[A-Za-z0-9]{12}|-----BEGIN|api[_-]?key\s*[:=])/i.test(
          instruction,
        )
      )
        throw new ProviderError(
          'payload_rejected',
          'The instruction is empty, too long or includes a path or credential-like value.',
        );
      const body = JSON.stringify({
        schema: 'trax.bounded-intent.v1',
        instruction,
        context: {
          meter: context.session.meter,
          tempo: context.session.tempo,
          selectedRoles: context.session.tracks
            .filter((track) => context.baseIntent.trackIds.includes(track.id))
            .map((track) => track.role),
          sourceBars: (context.baseIntent.source.end - context.baseIntent.source.start) / 4,
          destinationBars:
            (context.baseIntent.destination.end - context.baseIntent.destination.start) / 4,
        },
        budget: {
          maxCostUsd: authorization.maxCostPerRequestUsd,
          maxResponseBytes: authorization.maxResponseBytes,
        },
        allowedOutput: {
          workflow: ['develop', 'intro', 'outro', 'contrast'],
          optionalIntegerFields: [
            'destinationBars',
            'sourceBars',
            'destinationBar',
            'hatEntryPass',
          ],
          maxBars: 128,
        },
      });
      if (byteLength(body) > authorization.maxRequestBytes)
        throw new ProviderError(
          'payload_rejected',
          'Provider request exceeds the approved data limit.',
        );
      if (
        requestsReserved >= authorization.maxRequests ||
        costReservedUsd + authorization.maxCostPerRequestUsd > authorization.maxTotalCostUsd + 1e-12
      )
        throw new ProviderError(
          'budget_exceeded',
          'The approved provider request or spending allowance is exhausted.',
        );
      requestsReserved++;
      costReservedUsd += authorization.maxCostPerRequestUsd;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              new ProviderError(
                'timeout',
                'Provider timed out. The cost reservation is retained; no automatic retry was made.',
              ),
            );
          }, timeoutMs);
        });
        const response = await Promise.race([
          transport({
            url: endpoint,
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
            body,
            signal: controller.signal,
            maxResponseBytes: authorization.maxResponseBytes,
            redirect: 'error',
          }),
          timeout,
        ]);
        if (
          !response ||
          response.status !== 200 ||
          (response.finalUrl && response.finalUrl !== endpoint) ||
          typeof response.body !== 'string' ||
          byteLength(response.body) > authorization.maxResponseBytes
        )
          throw new ProviderError(
            'invalid_response',
            'Provider response failed the endpoint, size or status contract.',
          );
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.body);
        } catch {
          throw new ProviderError('invalid_response', 'Provider returned malformed JSON.');
        }
        const interpretation = interpretProposal(parseProposal(parsed), context);
        if (interpretation.intent) interpretation.intent.instruction = instruction;
        // The proposal came from the configured provider; the local rules only bounded it.
        interpretation.mode = 'configured-provider';
        return {
          interpretation,
          usage: { requestsReserved, costReservedUsd },
          mode: 'configured-provider',
        };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        // Transport errors may contain credentials or private input. Do not echo.
        throw new ProviderError(
          'transport_failed',
          'Provider transport failed. Details are withheld to protect private request data.',
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
