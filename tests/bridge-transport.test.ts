import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { probeBridge, readBridgeSession } from '../src/bridge/client';

it('TypeScript client interoperates with real Python transport and synthetic host (not native Live)', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'trax-python-wire-')));
  await chmod(directory, 0o700);
  const credentialPath = join(directory, 'connection.json');
  const child = spawn(
    'python3',
    ['-B', resolve('bridge/tests/fixture_server.py'), credentialPath],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (value) => {
    stderr += String(value);
  });
  try {
    await new Promise<void>((resolveReady, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Synthetic Python transport startup timed out')),
        5000,
      );
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code) reject(new Error(`Synthetic transport failed (${code}): ${stderr}`));
      });
      child.stdout.on('data', (value) => {
        if (String(value).includes('READY_SYNTHETIC_TRANSPORT')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });
    const status = await probeBridge({ credentialPath });
    expect(status.state).toBe('live-read-only');
    expect(status.handshake?.hostVersion).toBe('0.0.0');
    expect(status.nativeEditing).toBe(false);
    const snapshot = await readBridgeSession({
      credentialPath,
      expectedConnectionId: status.handshake!.connectionId,
      expectedSessionId: status.handshake!.sessionId,
    });
    expect(snapshot.tempo).toBe(126);
    expect(snapshot.tracks).toEqual([]);
    expect(snapshot.identity.savedPath).toBeNull();
    const second = await readBridgeSession({ credentialPath });
    expect(second.observedRevision).toBe(snapshot.observedRevision);
  } finally {
    child.stdin.end('\n');
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) resolveExit();
      else {
        const timer = setTimeout(() => {
          child.kill();
          resolveExit();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      }
    });
    await rm(directory, { recursive: true, force: true });
  }
});
