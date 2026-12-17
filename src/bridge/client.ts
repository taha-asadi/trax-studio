/** Main-process only. Authenticated local reads, with no model/renderer-supplied URLs. */
import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import type {
  BridgeClientOptions,
  BridgeHandshake,
  BridgeSnapshot,
  BridgeStatus,
  BridgeCapabilityId,
} from './types';

type Credential = {
  version: 1;
  host: '127.0.0.1';
  port: number;
  token: string;
  connectionId: string;
};
const CLIENT_ID = `desktop_${randomUUID().replaceAll('-', '')}`;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CAPABILITIES: BridgeCapabilityId[] = [
  'session.read',
  'arrangement.read',
  'session.saved_identity',
  'arrangement.additive_edit',
  'arrangement.targeted_restore',
  'audio.capture',
  'transport.playback',
];
export const defaultBridgeCredentialPath = () =>
  join(homedir(), '.trax', 'bridge-v1', 'connection.json');
export class BridgeClientError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeClientError';
  }
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v);
const string = (v: unknown, limit = 512): v is string => typeof v === 'string' && v.length <= limit;
const nullableNumber = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
const nullableBool = (v: unknown) => v === null || typeof v === 'boolean';
// A host-reported filename is observation only, never an edit or ownership grant.
const observedSavedPath = (v: unknown) =>
  v === null ||
  (string(v, 4096) &&
    isAbsolute(v) &&
    extname(v).toLowerCase() === '.als' &&
    !v.endsWith('/') &&
    !Array.from(v).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    }));

async function credential(path: string): Promise<Credential> {
  let handle;
  try {
    if ((await realpath(dirname(path))) !== resolve(dirname(path)))
      throw new BridgeClientError(
        'UNSAFE_CREDENTIAL',
        'Bridge credential directory must use its canonical path.',
      );
    const directory = await lstat(dirname(path));
    if (
      directory.isSymbolicLink() ||
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())
    )
      throw new BridgeClientError(
        'UNSAFE_CREDENTIAL',
        'Bridge settings directory must be private to this user.',
      );
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.size > 2048 ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new BridgeClientError('UNSAFE_CREDENTIAL', 'Bridge credential permissions are unsafe.');
    const data: unknown = JSON.parse(await handle.readFile('utf8'));
    if (
      !record(data) ||
      data.version !== 1 ||
      data.host !== '127.0.0.1' ||
      !Number.isInteger(data.port) ||
      Number(data.port) < 1024 ||
      Number(data.port) > 65535 ||
      typeof data.token !== 'string' ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(data.token) ||
      !identifier(data.connectionId)
    )
      throw new BridgeClientError('INVALID_CREDENTIAL', 'Bridge credential format is invalid.');
    return data as Credential;
  } catch (error) {
    if (error instanceof BridgeClientError) throw error;
    if (record(error) && error.code === 'ENOENT')
      throw new BridgeClientError(
        'NOT_CONFIGURED',
        'The TRAX control surface has not created a local connection yet.',
      );
    throw new BridgeClientError(
      'INVALID_CREDENTIAL',
      'Bridge credential could not be read safely.',
    );
  } finally {
    await handle?.close();
  }
}

export type NativeBridgeMethod =
  | 'native_passage_observe'
  | 'native_passage_apply'
  | 'native_passage_status'
  | 'native_passage_restore'
  | 'native_passage_audition'
  | 'native_passage_source_audition'
  | 'native_passage_stop'
  | 'native_passage_playback_status';
/** Fixed read-only diagnostics. Presence of a host member never enables an operation. */
export type BridgeReadMethod = 'handshake' | 'read_session' | 'inspect_selection_api';

/** Main process transport with a fixed method vocabulary, never renderer-provided URLs. */
export async function callBridge(
  method: BridgeReadMethod | NativeBridgeMethod,
  options: BridgeClientOptions,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const auth = await credential(options.credentialPath ?? defaultBridgeCredentialPath());
  if (options.expectedConnectionId && options.expectedConnectionId !== auth.connectionId)
    throw new BridgeClientError(
      'STALE_CONNECTION',
      'The connected Live instance changed. Reconnect before reading.',
    );
  const id = randomUUID().replaceAll('-', '');
  const body = JSON.stringify({
    version: 1,
    id,
    clientId: CLIENT_ID,
    connectionId: auth.connectionId,
    method,
    params,
  });
  if (Buffer.byteLength(body) > 8192)
    throw new BridgeClientError(
      'REQUEST_LIMIT',
      'Bridge request exceeds the bounded operation limit.',
    );
  const timeout = Math.max(
    100,
    Math.min(options.timeoutMs ?? (method.startsWith('native_passage_') ? 5000 : 2800), 5000),
  );
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: auth.port,
        method: 'POST',
        path: '/v1/request',
        agent: false,
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Host: `127.0.0.1:${auth.port}`,
        },
      },
      (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (
            size >
            (method === 'native_passage_observe' ? 8 * MAX_RESPONSE_BYTES : MAX_RESPONSE_BYTES)
          ) {
            req.destroy();
            reject(
              new BridgeClientError('RESPONSE_LIMIT', 'Bridge response exceeded the read limit.'),
            );
          } else chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          try {
            const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!record(value))
              throw new BridgeClientError(
                'INVALID_RESPONSE',
                'Bridge returned an invalid response.',
              );
            if (res.statusCode !== 200 || value.ok !== true) {
              const code =
                record(value.error) &&
                typeof value.error.code === 'string' &&
                /^[A-Z_]{1,40}$/.test(value.error.code)
                  ? value.error.code
                  : 'UNAVAILABLE';
              // Never propagate arbitrary remote error text or paths into UI.
              throw new BridgeClientError(
                code,
                code === 'UNAUTHORIZED'
                  ? 'Bridge authentication failed. Reconnect the TRAX control surface.'
                  : 'The bridge rejected this request. No automatic retry was performed.',
              );
            }
            if (value.version !== 1 || value.id !== id || value.connectionId !== auth.connectionId)
              throw new BridgeClientError(
                'PROTOCOL_MISMATCH',
                'Bridge response identity or protocol did not match.',
              );
            if (!record(value.result) || value.result.connectionId !== auth.connectionId)
              throw new BridgeClientError(
                'PROTOCOL_MISMATCH',
                'Bridge result belongs to a different connection.',
              );
            if (
              record(value.result) &&
              options.expectedSessionId &&
              value.result.sessionId !== options.expectedSessionId
            )
              throw new BridgeClientError(
                'STALE_SESSION',
                'The observed Live session changed. Read its new identity before continuing.',
              );
            resolve(value.result);
          } catch (error) {
            reject(
              error instanceof BridgeClientError
                ? error
                : new BridgeClientError(
                    'INVALID_RESPONSE',
                    'Bridge response could not be validated.',
                  ),
            );
          }
        });
        res.on('error', () => {
          clearTimeout(deadline);
          reject(
            new BridgeClientError(
              'UNAVAILABLE',
              'The bridge connection ended before its response completed.',
            ),
          );
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy();
      reject(
        new BridgeClientError(
          'TIMEOUT',
          method === 'handshake' ||
            method === 'read_session' ||
            method === 'inspect_selection_api' ||
            method === 'native_passage_observe' ||
            method === 'native_passage_status' ||
            method === 'native_passage_playback_status'
            ? 'The Live read request timed out. No edit was requested.'
            : 'The Live operation response timed out. Reconcile its original identity before any retry.',
        ),
      );
    }, timeout);
    req.on('error', () => {
      clearTimeout(deadline);
      reject(new BridgeClientError('UNAVAILABLE', 'The TRAX control surface is not reachable.'));
    });
    req.end(body);
  });
}

function parseHandshake(value: unknown): BridgeHandshake {
  if (
    !record(value) ||
    value.protocolVersion !== 1 ||
    value.host !== 'Ableton Live' ||
    !['live-read-only', 'live-native'].includes(String(value.mode)) ||
    !identifier(value.connectionId) ||
    !identifier(value.sessionId) ||
    !string(value.hostVersion, 50) ||
    !string(value.bridgeVersion, 50) ||
    !string(value.nativeWriteBlocker, 1000) ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.length > 16 ||
    !record(value.limits) ||
    !Number.isInteger(value.limits.tracks) ||
    !Number.isInteger(value.limits.clips) ||
    !Number.isInteger(value.limits.requestBytes)
  )
    throw new BridgeClientError('PROTOCOL_MISMATCH', 'Bridge handshake is unsupported.');
  const ids = new Set();
  for (const cap of value.capabilities) {
    if (
      !record(cap) ||
      !CAPABILITIES.includes(cap.id as BridgeCapabilityId) ||
      typeof cap.available !== 'boolean' ||
      typeof cap.nativeVerified !== 'boolean' ||
      !string(cap.reason, 1000) ||
      ids.has(cap.id)
    )
      throw new BridgeClientError('PROTOCOL_MISMATCH', 'Bridge capability report is invalid.');
    ids.add(cap.id);
    const nativeCapability =
      value.mode === 'live-native' &&
      ['arrangement.additive_edit', 'arrangement.targeted_restore', 'transport.playback'].includes(
        String(cap.id),
      );
    if (
      !['session.read', 'arrangement.read'].includes(String(cap.id)) &&
      cap.available &&
      !nativeCapability
    )
      throw new BridgeClientError(
        'PROTOCOL_MISMATCH',
        'This bridge mode or capability is not supported. A capability report cannot establish write authorization.',
      );
  }
  if (!ids.has('session.read'))
    throw new BridgeClientError(
      'PROTOCOL_MISMATCH',
      'Bridge did not report required read coverage.',
    );
  return value as unknown as BridgeHandshake;
}

export async function probeBridge(options: BridgeClientOptions = {}): Promise<BridgeStatus> {
  try {
    const handshake = parseHandshake(await callBridge('handshake', options));
    const nativeEditing =
      handshake.mode === 'live-native' &&
      handshake.capabilities.some(
        (capability) => capability.id === 'arrangement.additive_edit' && capability.available,
      );
    return {
      state: handshake.mode,
      message: nativeEditing
        ? 'Native MIDI passage capabilities are connected. Explicit working-copy and task approval are still required. Native audio capture is unavailable.'
        : 'Connected for bounded metadata inspection. Native editing and audio capture are unavailable.',
      nativeEditing,
      handshake,
    };
  } catch (error) {
    const code = error instanceof BridgeClientError ? error.code : 'UNAVAILABLE';
    const state =
      code === 'NOT_CONFIGURED'
        ? 'not-configured'
        : code === 'UNAUTHORIZED'
          ? 'authentication-failed'
          : code === 'PROTOCOL_MISMATCH'
            ? 'protocol-mismatch'
            : 'unavailable';
    return {
      state,
      message: error instanceof BridgeClientError ? error.message : 'Bridge is unavailable.',
      nativeEditing: false,
    };
  }
}

export async function readBridgeSession(
  options: BridgeClientOptions = {},
): Promise<BridgeSnapshot> {
  const value = await callBridge('read_session', options);
  if (
    !record(value) ||
    !identifier(value.connectionId) ||
    !identifier(value.sessionId) ||
    typeof value.observedRevision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.observedRevision) ||
    !record(value.identity) ||
    !observedSavedPath(value.identity.savedPath) ||
    value.identity.verifiedDisposable !== false ||
    value.identity.identityKind !== 'connection-scoped-observation' ||
    !nullableNumber(value.tempo) ||
    !record(value.timeSignature) ||
    !nullableNumber(value.timeSignature.numerator) ||
    !nullableNumber(value.timeSignature.denominator) ||
    !record(value.transport) ||
    !nullableBool(value.transport.playing) ||
    !nullableBool(value.transport.recording) ||
    !record(value.selection) ||
    value.selection.kind !== 'loop-brace-not-verified-time-selection' ||
    !(value.selection.selectedTrackId === null || identifier(value.selection.selectedTrackId)) ||
    !nullableNumber(value.selection.loopStartBeat) ||
    !nullableNumber(value.selection.loopLengthBeats) ||
    !Array.isArray(value.tracks) ||
    value.tracks.length > 128 ||
    typeof value.truncated !== 'boolean' ||
    !string(value.coverage, 512)
  )
    throw new BridgeClientError(
      'INVALID_RESPONSE',
      'Session metadata is invalid or exceeds supported coverage.',
    );
  const ids = new Set();
  let clips = 0;
  for (const track of value.tracks) {
    if (
      !record(track) ||
      !identifier(track.id) ||
      ids.has(track.id) ||
      !Number.isInteger(track.index) ||
      !string(track.name, 256) ||
      !nullableBool(track.muted) ||
      !nullableBool(track.isMidiTrack) ||
      !nullableBool(track.isAudioTrack) ||
      typeof track.arrangementReadable !== 'boolean' ||
      typeof track.devicesTruncated !== 'boolean' ||
      track.role !== 'unknown' ||
      track.routing !== 'unavailable' ||
      !Array.isArray(track.clips) ||
      track.clips.length > 256 ||
      !Array.isArray(track.devices) ||
      track.devices.length > 32
    )
      throw new BridgeClientError('INVALID_RESPONSE', 'Track metadata failed validation.');
    ids.add(track.id);
    for (const device of track.devices)
      if (!record(device) || !string(device.name, 256) || !string(device.className, 256))
        throw new BridgeClientError('INVALID_RESPONSE', 'Device metadata failed validation.');
    for (const clip of track.clips) {
      clips++;
      if (
        !record(clip) ||
        !identifier(clip.id) ||
        ids.has(clip.id) ||
        !string(clip.name, 256) ||
        !['startBeat', 'endBeat', 'loopStartBeat', 'loopEndBeat', 'startMarkerBeat'].every((key) =>
          nullableNumber(clip[key]),
        ) ||
        !['looping', 'muted', 'isMidiClip'].every((key) => nullableBool(clip[key])) ||
        clip.notes !== 'unavailable' ||
        clip.expression !== 'unavailable' ||
        clip.automation !== 'unavailable'
      )
        throw new BridgeClientError('INVALID_RESPONSE', 'Clip metadata failed validation.');
      ids.add(clip.id);
    }
  }
  if (clips > 1024)
    throw new BridgeClientError('RESPONSE_LIMIT', 'Session contains too many observed clips.');
  return value as unknown as BridgeSnapshot;
}
