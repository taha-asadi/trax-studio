import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { chmod, mkdtemp, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { probeBridge, readBridgeSession, BridgeClientError } from '../src/bridge/client';

const connectionId = 'live_test';
const handshake = () => ({
  protocolVersion: 1,
  bridgeVersion: '0.1.0',
  host: 'Ableton Live',
  hostVersion: '12.4.6',
  connectionId,
  sessionId: 'session_test',
  mode: 'live-read-only',
  capabilities: [
    { id: 'session.read', available: true, nativeVerified: true, reason: 'Fake host test' },
    {
      id: 'arrangement.additive_edit',
      available: false,
      nativeVerified: false,
      reason: 'Not native verified',
    },
  ],
  limits: { tracks: 128, clips: 1024, requestBytes: 8192 },
  nativeWriteBlocker: 'Fake host only',
});
const snapshot = () => ({
  connectionId,
  sessionId: 'session_test',
  observedRevision: 'a'.repeat(64),
  identity: {
    savedPath: null,
    verifiedDisposable: false,
    identityKind: 'connection-scoped-observation',
  },
  tempo: 126,
  timeSignature: { numerator: 4, denominator: 4 },
  transport: { playing: false, recording: false },
  selection: {
    selectedTrackId: null,
    loopStartBeat: 0,
    loopLengthBeats: 32,
    kind: 'loop-brace-not-verified-time-selection',
  },
  tracks: [],
  truncated: false,
  coverage: 'fake-host metadata test',
});
describe('bridge client (fake loopback server, not native Live)', () => {
  let directory: string;
  let credentialPath: string;
  let server: Server | undefined;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'trax-bridge-test-')));
    await chmod(directory, 0o700);
    credentialPath = join(directory, 'connection.json');
  });
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    await rm(directory, { recursive: true, force: true });
  });
  async function serve(transform: (request: Record<string, unknown>) => unknown, status = 200) {
    server = createServer((req, res) => {
      expect(req.headers.authorization).toBe(`Bearer ${'t'.repeat(64)}`);
      expect(req.headers.origin).toBeUndefined();
      let body = '';
      req.on('data', (part) => {
        body += part;
      });
      req.on('end', () => {
        const request = JSON.parse(body);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(transform(request)));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    await writeFile(
      credentialPath,
      JSON.stringify({
        version: 1,
        host: '127.0.0.1',
        port: address.port,
        connectionId,
        token: 't'.repeat(64),
      }),
      { mode: 0o600 },
    );
  }
  const envelope = (request: Record<string, unknown>, result: unknown) => ({
    ok: true,
    version: 1,
    id: request.id,
    connectionId,
    result,
  });
  it('reports no configuration without exposing credentials', async () => {
    const result = await probeBridge({ credentialPath });
    expect(result.state).toBe('not-configured');
    expect(result.nativeEditing).toBe(false);
    expect(JSON.stringify(result)).not.toContain('token');
  });
  it('authenticates and returns bounded read-only capability status', async () => {
    await serve((request) => envelope(request, handshake()));
    const result = await probeBridge({ credentialPath });
    expect(result.state).toBe('live-read-only');
    expect(result.handshake?.hostVersion).toBe('12.4.6');
    expect(result.nativeEditing).toBe(false);
  });
  it('reads metadata with explicit unknown saved-session association', async () => {
    await serve((request) => envelope(request, snapshot()));
    expect((await readBridgeSession({ credentialPath })).identity).toEqual(snapshot().identity);
  });
  it('reads an observed saved filename without granting native editing or ownership', async () => {
    const savedPath = '/Users/producer/Music/Disposable Project/Session.als';
    await serve((request) =>
      envelope(
        request,
        request.method === 'handshake'
          ? handshake()
          : { ...snapshot(), identity: { ...snapshot().identity, savedPath } },
      ),
    );
    const observed = await readBridgeSession({ credentialPath });
    expect(observed.identity).toEqual({ ...snapshot().identity, savedPath });
    const status = await probeBridge({ credentialPath });
    expect(status.state).toBe('live-read-only');
    expect(status.nativeEditing).toBe(false);
  });
  it.each([
    ['empty', ''],
    ['relative', 'Session.als'],
    ['parent-relative', '../Session.als'],
    ['file URL', 'file:///Users/producer/Session.als'],
    ['wrong extension', '/Users/producer/Session.wav'],
    ['directory', '/Users/producer/Session.als/'],
    ['NUL character', '/Users/producer/Session\u0000.als'],
    ['line break', '/Users/producer/Session\n.als'],
    ['oversized', `/${'x'.repeat(4092)}.als`],
    ['non-string', 42],
  ])('rejects %s observed saved filenames', async (_label, savedPath) => {
    await serve((request) =>
      envelope(request, { ...snapshot(), identity: { ...snapshot().identity, savedPath } }),
    );
    await expect(readBridgeSession({ credentialPath })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
  it('requires a fresh observed identity after Save As within the same connection', async () => {
    await serve((request) =>
      envelope(request, {
        ...snapshot(),
        sessionId: 'session_after_save_as',
        identity: { ...snapshot().identity, savedPath: '/Users/producer/New Session.als' },
      }),
    );
    await expect(
      readBridgeSession({ credentialPath, expectedSessionId: 'session_test' }),
    ).rejects.toMatchObject({ code: 'STALE_SESSION' });
  });
  it('refuses a credential symlink or permissive file', async () => {
    await serve((request) => envelope(request, handshake()));
    await chmod(credentialPath, 0o644);
    expect((await probeBridge({ credentialPath })).state).toBe('unavailable');
    await chmod(credentialPath, 0o600);
    const link = join(directory, 'linked.json');
    await symlink(credentialPath, link);
    expect((await probeBridge({ credentialPath: link })).state).toBe('unavailable');
  });
  it('never connects to non-loopback host in a credential', async () => {
    await writeFile(
      credentialPath,
      JSON.stringify({
        version: 1,
        host: 'example.com',
        port: 80,
        connectionId,
        token: 't'.repeat(64),
      }),
      { mode: 0o600 },
    );
    expect((await probeBridge({ credentialPath })).state).toBe('unavailable');
  });
  it('rejects stale expected connection before connecting', async () => {
    await serve((request) => envelope(request, handshake()));
    await expect(
      readBridgeSession({ credentialPath, expectedConnectionId: 'different' }),
    ).rejects.toMatchObject({ code: 'STALE_CONNECTION' });
  });
  it('rejects a session changed within the same host connection', async () => {
    await serve((request) => envelope(request, snapshot()));
    await expect(
      readBridgeSession({ credentialPath, expectedSessionId: 'session_old' }),
    ).rejects.toMatchObject({ code: 'STALE_SESSION' });
  });
  it('rejects wrong request identity and incompatible protocol', async () => {
    await serve((request) => ({ ...envelope(request, handshake()), id: 'unrelated' }));
    expect((await probeBridge({ credentialPath })).state).toBe('protocol-mismatch');
  });
  it.each([
    'session.saved_identity',
    'arrangement.additive_edit',
    'arrangement.targeted_restore',
    'audio.capture',
    'transport.playback',
  ])('refuses unsupported %s capability upgrades', async (capabilityId) => {
    await serve((request) =>
      envelope(request, {
        ...handshake(),
        capabilities: [
          { id: 'session.read', available: true, nativeVerified: true, reason: '' },
          {
            id: capabilityId,
            available: true,
            nativeVerified: true,
            reason: 'claimed',
          },
        ],
      }),
    );
    expect((await probeBridge({ credentialPath })).state).toBe('protocol-mismatch');
  });
  it('accepts explicit production native capability without treating it as task authorization', async () => {
    await serve((request) =>
      envelope(request, {
        ...handshake(),
        bridgeVersion: '0.2.0',
        mode: 'live-native',
        capabilities: [
          { id: 'session.read', available: true, nativeVerified: true, reason: 'Observed' },
          {
            id: 'arrangement.additive_edit',
            available: true,
            nativeVerified: false,
            reason: 'Requires explicit task grant',
          },
          {
            id: 'arrangement.targeted_restore',
            available: true,
            nativeVerified: false,
            reason: 'Owned references only',
          },
          {
            id: 'transport.playback',
            available: true,
            nativeVerified: false,
            reason: 'Scoped Live outputs',
          },
          { id: 'audio.capture', available: false, nativeVerified: false, reason: 'Unavailable' },
        ],
      }),
    );
    const status = await probeBridge({ credentialPath });
    expect(status.state).toBe('live-native');
    expect(status.nativeEditing).toBe(true);
    expect(status.message).toContain('approval are still required');
    expect(
      status.handshake!.capabilities.find((cap) => cap.id === 'arrangement.additive_edit')!
        .nativeVerified,
    ).toBe(false);
  });
  it.each(['audio.capture', 'session.saved_identity'])(
    'does not accept unsupported %s even in native mode',
    async (capabilityId) => {
      await serve((request) =>
        envelope(request, {
          ...handshake(),
          mode: 'live-native',
          capabilities: [
            { id: 'session.read', available: true, nativeVerified: true, reason: 'Observed' },
            {
              id: capabilityId,
              available: true,
              nativeVerified: true,
              reason: 'Unestablished claim',
            },
          ],
        }),
      );
      expect((await probeBridge({ credentialPath })).state).toBe('protocol-mismatch');
    },
  );
  it('does not relay arbitrary server error text', async () => {
    await serve(
      () => ({ ok: false, error: { code: 'UNAUTHORIZED', message: 'secret-private-path' } }),
      401,
    );
    const result = await probeBridge({ credentialPath });
    expect(result.state).toBe('authentication-failed');
    expect(result.message).not.toContain('secret');
  });
  it('rejects metadata pretending to have verified session ownership', async () => {
    await serve((request) =>
      envelope(request, {
        ...snapshot(),
        identity: {
          ...snapshot().identity,
          savedPath: '/human/set.als',
          verifiedDisposable: true,
        },
      }),
    );
    await expect(readBridgeSession({ credentialPath })).rejects.toBeInstanceOf(BridgeClientError);
  });
  it('rejects server result identity mismatching its envelope', async () => {
    await serve((request) => envelope(request, { ...snapshot(), connectionId: 'different' }));
    await expect(readBridgeSession({ credentialPath })).rejects.toMatchObject({
      code: 'PROTOCOL_MISMATCH',
    });
  });
  it('rejects oversized response bodies', async () => {
    await serve((request) => envelope(request, { ...snapshot(), extra: 'x'.repeat(1024 * 1024) }));
    await expect(readBridgeSession({ credentialPath })).rejects.toMatchObject({
      code: 'RESPONSE_LIMIT',
    });
  });
});
