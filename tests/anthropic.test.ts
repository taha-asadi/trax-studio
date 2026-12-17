import { describe, expect, it } from 'vitest';
import { createFixtureSession, defaultIntent } from '../src/engine';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  PLANNER_OUTPUT_SCHEMA,
  createAnthropicTransport,
  scrubAmbientAnthropicEnvironment,
  type MessagesClient,
} from '../src/interaction/anthropic';
import { ProviderError, createBoundedProvider } from '../src/interaction/provider';

type Create = MessagesClient['messages']['create'];
function fakeClient(
  reply: Partial<Awaited<ReturnType<Create>>> | Error,
  calls: Parameters<Create>[] = [],
) {
  const client: MessagesClient = {
    messages: {
      create: async (params, options) => {
        calls.push([params, options]);
        if (reply instanceof Error) throw reply;
        return {
          content: [
            { type: 'text', text: '{"workflow":"intro","destinationBars":16,"hatEntryPass":null}' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 120, output_tokens: 18 },
          ...reply,
        };
      },
    },
  };
  return { client, calls };
}
const request = (body = '{"schema":"trax.bounded-intent.v1"}') => ({
  url: ANTHROPIC_MESSAGES_ENDPOINT,
  method: 'POST' as const,
  headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test-key-1234567890' },
  body,
  signal: new AbortController().signal,
  maxResponseBytes: 16384,
  redirect: 'error' as const,
});
const authorization = {
  authorized: true,
  approvedEndpoint: ANTHROPIC_MESSAGES_ENDPOINT,
  textConsent: true,
  sessionSummaryConsent: true,
  maxRequestBytes: 32768,
  maxResponseBytes: 16384,
  maxRequests: 25,
  maxTotalCostUsd: 2,
  maxCostPerRequestUsd: 0.08,
};

describe('Anthropic planner transport', () => {
  it('drops ambient provider configuration so only the settings credential can be used', () => {
    const env: Record<string, string | undefined> = {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ambient',
      ANTHROPIC_AUTH_TOKEN: 'token',
      ANTHROPIC_BASE_URL: 'https://example.com',
      ANTHROPIC_CUSTOM_HEADERS: 'x: y',
      ANTHROPIC_LOG: 'debug',
    };
    expect(scrubAmbientAnthropicEnvironment(env).sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'ANTHROPIC_LOG',
    ]);
    expect(env).toEqual({ PATH: '/usr/bin' });
    expect(scrubAmbientAnthropicEnvironment(env)).toEqual([]);
  });
  it('sends one bounded structured-output Messages call and returns the JSON without nulls', async () => {
    const { client, calls } = fakeClient({});
    const transport = createAnthropicTransport({
      apiKey: 'sk-test-key-1234567890',
      model: 'claude-opus-5',
      client,
    });
    const response = await transport(request());
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ workflow: 'intro', destinationBars: 16 });
    expect(calls).toHaveLength(1);
    const [params, options] = calls[0]!;
    expect(params.model).toBe('claude-opus-5');
    expect(params.max_tokens).toBe(400);
    expect(params.messages).toEqual([
      { role: 'user', content: '{"schema":"trax.bounded-intent.v1"}' },
    ]);
    expect(params.output_config.format).toEqual({
      type: 'json_schema',
      schema: PLANNER_OUTPUT_SCHEMA,
    });
    expect(options?.maxRetries).toBe(0);
    expect(transport.usage()).toEqual({
      calls: 1,
      succeeded: 1,
      inputTokens: 120,
      outputTokens: 18,
    });
  });
  it('refuses any endpoint other than the Anthropic Messages API and malformed credentials', async () => {
    const { client } = fakeClient({});
    const transport = createAnthropicTransport({
      apiKey: 'sk-test-key-1234567890',
      model: 'claude-sonnet-5',
      client,
    });
    await expect(
      transport({ ...request(), url: 'https://example.com/v1/messages' }),
    ).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(() =>
      createAnthropicTransport({ apiKey: 'short', model: 'claude-opus-5', client }),
    ).toThrow(ProviderError);
    expect(() =>
      createAnthropicTransport({
        apiKey: 'sk-test-key-1234567890',
        model: 'claude-3' as never,
        client,
      }),
    ).toThrow('supported planner model');
  });
  it('reports refusals, oversize replies, non-JSON and SDK failures without echoing request details', async () => {
    const key = 'sk-test-key-1234567890';
    for (const [reply, code] of [
      [{ stop_reason: 'refusal' }, 'invalid_response'],
      [{ stop_reason: 'max_tokens' }, 'invalid_response'],
      [{ content: [{ type: 'text', text: 'not json' }] }, 'invalid_response'],
      [{ content: [{ type: 'text', text: '[1]' }] }, 'invalid_response'],
      [
        Object.assign(new Error(`401 invalid x-api-key ${key}`), { status: 401 }),
        'transport_failed',
      ],
    ] as const) {
      const { client } = fakeClient(reply as never);
      const transport = createAnthropicTransport({ apiKey: key, model: 'claude-opus-5', client });
      const error = await transport(request()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe(code);
      expect((error as ProviderError).message).not.toContain(key);
    }
    const { client } = fakeClient({
      content: [{ type: 'text', text: `{"workflow":"develop","note":"${'x'.repeat(20000)}"}` }],
    });
    const transport = createAnthropicTransport({ apiKey: key, model: 'claude-opus-5', client });
    await expect(transport(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it('produces a configured-provider interpretation through the bounded provider', async () => {
    const { client, calls } = fakeClient({});
    const transport = createAnthropicTransport({
      apiKey: 'sk-test-key-1234567890',
      model: 'claude-opus-5',
      client,
    });
    const provider = createBoundedProvider(
      {
        endpoint: ANTHROPIC_MESSAGES_ENDPOINT,
        credential: 'sk-test-key-1234567890',
        authorization,
        initialUsage: { requestsReserved: 3, costReservedUsd: 0.24 },
      },
      transport,
    );
    const session = createFixtureSession();
    const result = await provider.interpret('Make a 16 bar intro', {
      baseIntent: defaultIntent(session),
      session,
    });
    expect(result.interpretation.mode).toBe('configured-provider');
    expect(result.interpretation.status).toBe('ready');
    expect(result.interpretation.intent?.workflow).toBe('intro');
    expect(
      result.interpretation.intent!.destination.end -
        result.interpretation.intent!.destination.start,
    ).toBe(64);
    expect(result.usage).toEqual({ requestsReserved: 4, costReservedUsd: 0.32 });
    const sent = JSON.parse(calls[0]![0].messages[0]!.content);
    expect(Object.keys(sent.context).sort()).toEqual([
      'destinationBars',
      'meter',
      'selectedRoles',
      'sourceBars',
      'tempo',
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/Users|\.als|Foundation/);
  });
  it('honours limits carried over from earlier sessions', async () => {
    const { client } = fakeClient({});
    const transport = createAnthropicTransport({
      apiKey: 'sk-test-key-1234567890',
      model: 'claude-opus-5',
      client,
    });
    const provider = createBoundedProvider(
      {
        endpoint: ANTHROPIC_MESSAGES_ENDPOINT,
        credential: 'sk-test-key-1234567890',
        authorization,
        initialUsage: { requestsReserved: 25, costReservedUsd: 2 },
      },
      transport,
    );
    const session = createFixtureSession();
    await expect(
      provider.interpret('Make a 16 bar intro', { baseIntent: defaultIntent(session), session }),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });
    expect(transport.usage().calls).toBe(0);
  });
});
