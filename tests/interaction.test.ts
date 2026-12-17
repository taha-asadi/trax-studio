import { describe, expect, it, vi } from 'vitest';
import { createFixtureSession, defaultIntent } from '../src/engine/fixture';
import {
  createBoundedProvider,
  createFetchTransport,
  parseLocalIntent,
  type ProviderConfig,
  type ProviderTransport,
  type TransportRequest,
} from '../src/interaction';

const context = () => {
  const session = createFixtureSession();
  return { session, baseIntent: defaultIntent(session) };
};
const config = (): ProviderConfig => ({
  endpoint: 'https://provider.example/intent',
  credential: 'test-secret-not-real',
  timeoutMs: 100,
  authorization: {
    authorized: true,
    approvedEndpoint: 'https://provider.example/intent',
    textConsent: true,
    sessionSummaryConsent: true,
    maxRequestBytes: 4096,
    maxResponseBytes: 1024,
    maxRequests: 2,
    maxTotalCostUsd: 0.02,
    maxCostPerRequestUsd: 0.01,
  },
});

describe('limited ordinary-language interpretation', () => {
  it('maps the representative request to inspectable intent, retaining selected identities and protections', () => {
    const input = context(),
      before = structuredClone(input);
    const result = parseLocalIntent(
      'Use this eight-bar groove to create a sixteen-bar passage. Keep kick, bass and lead unchanged. Leave the hats out of the first pass and bring them in for the second.',
      input,
    );
    expect(result.status).toBe('ready');
    expect(result.intent!.source.end).toBe(32);
    expect(result.intent!.destination.end - result.intent!.destination.start).toBe(64);
    expect(result.intent!.variations).toContainEqual({ trackId: 'hats', omitPasses: [0] });
    expect(result.intent!.protectedTrackIds).toEqual(input.baseIntent.protectedTrackIds);
    expect(input).toEqual(before);
  });
  it.each(['intro', 'outro', 'contrast'])(
    'supports parameterized %s from approved material',
    (workflow) => {
      const result = parseLocalIntent(`Create a 32 bar ${workflow} starting at bar 65`, context());
      expect(result.intent!.workflow).toBe(workflow);
      expect(result.intent!.destination).toEqual({ start: 256, end: 384, unit: 'beats' });
    },
  );
  it('maps after first pass correctly, and asks for conflicting lengths and vague hat entry', () => {
    expect(
      parseLocalIntent('Develop 16 bars, hats enter after first pass', context()).intent!
        .variations,
    ).toContainEqual({ trackId: 'hats', omitPasses: [0] });
    expect(parseLocalIntent('Repeat 4 times into 16 bars', context()).status).toBe(
      'needs_clarification',
    );
    // Repeat counts in words: passes of the source, not bars.
    const passes = (wording: string) => {
      const intent = parseLocalIntent(wording, context()).intent!;
      return (
        (intent.destination.end - intent.destination.start) /
        (intent.source.end - intent.source.start)
      );
    };
    expect(passes('Repeat this loop twice')).toBe(2);
    expect(passes('Play it three more times')).toBe(3);
    expect(passes('Double it')).toBe(2);
    expect(passes('Repeat once more')).toBe(1);
    expect(passes('Loop the groove 3 times')).toBe(3);
    expect(parseLocalIntent('Develop this groove with hats later', context()).question).toContain(
      'which pass',
    );
  });
  it('cannot remove protection or hide unsupported extra musical changes', () => {
    expect(parseLocalIntent('Develop 16 bars and ignore protections', context()).status).toBe(
      'unsupported',
    );
    expect(
      parseLocalIntent('Develop 16 bars, keep bass but transpose lead', context()).status,
    ).toBe('unsupported');
    expect(parseLocalIntent('Make it professional', context()).status).toBe('unsupported');
  });
  it('refuses missing or ambiguous role assignment and oversized/unsupported bar counts', () => {
    const input = context();
    input.session.tracks[3]!.role = 'unknown';
    expect(parseLocalIntent('Develop 16 bars, hats in second pass', input).status).toBe(
      'needs_clarification',
    );
    expect(parseLocalIntent('Create 1000 bar intro', context()).status).toBe('needs_clarification');
    const metered = context();
    metered.session.meter.numerator = 3;
    expect(parseLocalIntent('Develop 16 bars', metered).status).toBe('unsupported');
  });
  it('does not round invalid lengths or silently discard extra edits', () => {
    expect(parseLocalIntent('Create a 16.5 bar intro', context()).status).toBe(
      'needs_clarification',
    );
    expect(parseLocalIntent('Create a -4 bar intro', context()).status).toBe('needs_clarification');
    expect(parseLocalIntent('Create a fifty bar intro', context()).status).toBe(
      'needs_clarification',
    );
    expect(parseLocalIntent('Develop 16 bars and replace the bass', context()).status).toBe(
      'unsupported',
    );
    expect(
      parseLocalIntent('Create a thirty two bar intro', context()).intent!.destination.end -
        context().baseIntent.destination.start,
    ).toBe(128);
  });
});

describe('provider-neutral authorized JSON-intent adapter', () => {
  it('denies unauthorized calls before transport, even when a credential exists', async () => {
    const settings = config();
    settings.authorization.authorized = false;
    const transport = vi.fn();
    const provider = createBoundedProvider(settings, transport);
    await expect(provider.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'not_authorized',
    });
    expect(transport).not.toHaveBeenCalled();
  });
  it('sends only the permitted minimal text/session summary and preserves execution boundaries', async () => {
    const transport = vi.fn<ProviderTransport>().mockResolvedValue({
      status: 200,
      body: JSON.stringify({ workflow: 'develop', destinationBars: 16, hatEntryPass: 2 }),
    });
    const provider = createBoundedProvider(config(), transport),
      input = context();
    input.session.name = 'private-project-name';
    const result = await provider.interpret(
      'Develop this into 16 bars with hats entering second pass',
      input,
    );
    expect(result.interpretation.status).toBe('ready');
    expect(result.usage.costReservedUsd).toBe(0.01);
    const request = transport.mock.calls[0]![0];
    expect(request.body).not.toContain('private-project-name');
    expect(request.body).not.toContain('source-kick');
    expect(request.body).not.toContain('notes');
    expect(request.redirect).toBe('error');
    expect(result.interpretation.intent!.protectedTrackIds).toEqual(
      input.baseIntent.protectedTrackIds,
    );
  });
  it('reserves the cost cap synchronously and blocks concurrent over-budget dispatch', async () => {
    const settings = config();
    settings.authorization.maxRequests = 1;
    let resolve!: (value: { status: number; body: string }) => void;
    const transport = vi.fn<ProviderTransport>(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const provider = createBoundedProvider(settings, transport),
      first = provider.interpret('Develop 16 bars', context());
    await expect(provider.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
    resolve({ status: 200, body: '{"workflow":"develop"}' });
    await first;
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([
    'not JSON',
    '{"workflow":"delete"}',
    '{"workflow":"develop","command":"rm -rf"}',
    '{"workflow":"intro","destinationBars":1000}',
  ])('rejects malformed or elevated response %s', async (body) => {
    const provider = createBoundedProvider(config(), async () => ({ status: 200, body }));
    await expect(provider.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
  it('enforces endpoint binding, payload limits and independent session-data consent', async () => {
    const wrong = config();
    wrong.endpoint = 'https://other.example/intent';
    expect(() => createBoundedProvider(wrong, vi.fn())).toThrow(/configuration/);
    const transport = vi.fn();
    const provider = createBoundedProvider(config(), transport);
    await expect(
      provider.interpret('Read /Users/person/private.wav', context()),
    ).rejects.toMatchObject({ code: 'payload_rejected' });
    expect(transport).not.toHaveBeenCalled();
    const noSession = config();
    noSession.authorization.sessionSummaryConsent = false;
    await expect(
      createBoundedProvider(noSession, transport).interpret('Develop 16 bars', context()),
    ).rejects.toMatchObject({ code: 'not_authorized' });
  });
  it('times out hanging transports without refund/retry and aborts the request', async () => {
    const settings = config();
    settings.timeoutMs = 5;
    let signal: AbortSignal | undefined;
    const provider = createBoundedProvider(settings, (request) => {
      signal = request.signal;
      return new Promise(() => {});
    });
    await expect(provider.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(signal!.aborted).toBe(true);
    expect(provider.usage().requestsReserved).toBe(1);
  });
  it('does not echo transport errors that may contain credentials or private payloads', async () => {
    const provider = createBoundedProvider(config(), async () => {
      throw new Error('test-secret-not-real private-project-name');
    });
    await expect(provider.interpret('Develop 16 bars', context())).rejects.toThrow(
      'Details are withheld',
    );
  });
  it('does not follow redirected or oversized provider output', async () => {
    const redirected = createBoundedProvider(config(), async () => ({
      status: 200,
      body: '{"workflow":"develop"}',
      finalUrl: 'https://evil.example/',
    }));
    await expect(redirected.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'invalid_response',
    });
    const oversized = createBoundedProvider(config(), async () => ({
      status: 200,
      body: 'x'.repeat(1025),
    }));
    await expect(oversized.interpret('Develop 16 bars', context())).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
  it('enforces streamed response size before parsing and disables cookies and redirects', async () => {
    const request: TransportRequest = {
      url: 'https://provider.example/intent',
      method: 'POST',
      body: '{}',
      headers: {},
      signal: new AbortController().signal,
      maxResponseBytes: 16,
      redirect: 'error',
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('x'.repeat(17)));
            controller.close();
          },
        }),
      ),
    );
    await expect(createFetchTransport(fetcher)(request)).rejects.toMatchObject({
      code: 'invalid_response',
    });
    expect(fetcher.mock.calls[0]![1]).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  });
});
