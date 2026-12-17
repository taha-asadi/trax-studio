import type { EngineSnapshot, Role } from '../../src/contracts';
import { createFixtureSession, defaultIntent } from '../../src/engine/fixture';
import { Studio, test, expect } from './harness';

/** Renderer-only contract checks. No native bridge or Live control is exercised here. */
async function mockNativeUi(
  studio: Studio,
  verified = false,
  unavailable = false,
  startupPending = false,
) {
  const session = createFixtureSession();
  session.mode = 'native';
  session.id = 'renderer-only-native-session';
  session.connectionId = 'renderer-only-native-connection';
  session.name = 'Renderer test copy';
  session.capabilities.limitations = ['Renderer contract test. This is not native evidence.'];
  session.tracks = session.tracks.filter((track) => track.role === 'hats');
  session.clips = session.clips.filter((clip) => clip.trackId === 'hats');
  session.tracks[0].roleSource = 'producer';
  // Observed loop brace only; the renderer must treat it as a brace, never as a highlighted selection.
  session.native = {
    savedPath: '/renderer/test/copy.als',
    coverage: ['Renderer contract test'],
    selection: {
      selectedTrackId: null,
      loopStartBeat: 0,
      loopLengthBeats: 32,
      kind: 'loop-brace-not-verified-time-selection',
    },
  };
  const state: EngineSnapshot = {
    schemaVersion: 1,
    session,
    plans: [],
    tasks: [],
    knowledge: { count: 13, ids: [], source: 'Renderer test' },
  };
  if (verified) {
    const plan: EngineSnapshot['plans'][number] = {
      id: 'renderer-plan',
      taskId: 'renderer-task',
      createdAt: new Date().toISOString(),
      sessionId: session.id,
      connectionId: session.connectionId,
      sourceRevision: session.revision,
      status: 'ready',
      title: 'Renderer test passage',
      summary: 'UI contract simulation only.',
      reasons: [],
      warnings: [],
      intent: defaultIntent(session),
      operations: [],
      guidance: [],
      sourceFingerprint: 'renderer-test',
      protectedFingerprint: 'renderer-test',
      expectedEffects: [],
    };
    state.plans = [plan];
    state.tasks = [
      {
        id: plan.taskId,
        planId: plan.id,
        status: 'verified',
        createdAt: plan.createdAt,
        updatedAt: plan.createdAt,
        nextOperation: plan.operations.length,
        receipts: [
          {
            operationId: 'renderer-operation',
            taskId: plan.taskId,
            sessionId: session.id,
            type: 'add_clip',
            objectId: 'renderer-owned-clip',
            fingerprint: 'renderer-test',
            revision: session.revision,
            appliedAt: plan.createdAt,
            status: 'applied',
          },
        ],
        stopRequested: false,
        events: [],
        producerVerdict: 'pending',
        verification: { passed: true, checkedAt: plan.createdAt, checks: ['Renderer test only'] },
      },
    ];
  } else {
    session.tracks[0].role = 'unknown';
    session.tracks[0].roleSource = 'unresolved';
  }
  await studio.app.evaluate(
    ({ ipcMain }, value) => {
      let state = value.state;
      let unavailable = value.unavailable;
      let playback: {
        playing: boolean;
        completed: boolean;
        starting?: boolean;
        transportPlaying?: boolean;
      } = { playing: false, completed: false };
      const control = globalThis as unknown as {
        nativeUiPlaybackPhase: 'starting' | 'playing' | 'completed';
        nativeUiRecoveryCalls: { action: string; taskId?: string }[];
      };
      control.nativeUiPlaybackPhase = value.startupPending ? 'starting' : 'completed';
      control.nativeUiRecoveryCalls = [];
      const counters = { nativeStarts: 0, sourceStarts: 0, attested: 0, kept: 0 };
      let sourcePlayback: Record<string, unknown> = {
        playing: false,
        completed: false,
        kind: 'source-preview',
      };
      (globalThis as unknown as { nativeUiCounters: typeof counters }).nativeUiCounters = counters;
      ipcMain.removeHandler('trax:command');
      ipcMain.handle('trax:command', (_event, request: { command: string; payload?: unknown }) => {
        switch (request.command) {
          case 'snapshot':
            if (unavailable) throw new Error('Native connection unavailable.');
            return state;
          case 'preferences':
            return { genre: 'unspecified', protectionNote: '', reducedMotion: false };
          case 'library':
            return null;
          case 'connection':
            return {
              status: 'live-read-only',
              message: 'Renderer test connection',
              bridgeVersion: '0.3.2',
            };
          case 'set-mode':
            unavailable = false;
            state = {
              ...state,
              session: { ...state.session, mode: request.payload as 'native' | 'fixture' },
              plans: [],
              tasks: [],
            };
            return state;
          case 'set-native-roles':
            for (const track of state.session.tracks) {
              const role = (request.payload as Record<string, Role>)[track.id];
              if (role) {
                track.role = role;
                track.roleSource = 'producer';
              }
            }
            return state;
          case 'native-playback': {
            const { action, taskId } = request.payload as { action: string; taskId?: string };
            if (state.tasks[0] && taskId !== state.tasks[0].id)
              throw new Error('Renderer playback lost its exact task identity.');
            if (action === 'start') {
              counters.nativeStarts++;
              playback = value.startupPending
                ? { playing: false, starting: true, transportPlaying: false, completed: false }
                : { playing: true, completed: false };
            }
            if (action === 'status') {
              playback = value.startupPending
                ? {
                    playing: control.nativeUiPlaybackPhase === 'playing',
                    starting: control.nativeUiPlaybackPhase === 'starting',
                    transportPlaying: control.nativeUiPlaybackPhase === 'playing',
                    completed: control.nativeUiPlaybackPhase === 'completed',
                  }
                : { playing: false, completed: true };
            }
            if (action === 'stop') {
              control.nativeUiRecoveryCalls.push({ action: 'stop', taskId });
              playback = { playing: false, completed: false };
            }
            return playback;
          }
          case 'native-source-playback': {
            const { action } = request.payload as { action: string };
            if (action === 'start') {
              counters.sourceStarts++;
              // Renderer contract only: a completed pre-Apply source preview with restored transport.
              sourcePlayback = {
                playing: false,
                starting: false,
                transportPlaying: false,
                completed: true,
                kind: 'source-preview',
                range: { start: 0, end: 32, unit: 'beats' },
                transportRestore: {
                  loop: 'restored',
                  cursor: 'restored',
                  loopBrace: 'unchanged',
                  baselineCursorBeat: 0,
                  baselineLoopEnabled: true,
                },
                humanTransportChange: false,
              };
            }
            if (action === 'stop') control.nativeUiRecoveryCalls.push({ action: 'source-stop' });
            return sourcePlayback;
          }
          case 'native-selection-support':
            return {
              hostVersion: '12.4.6',
              timeSelection: {
                verified: false,
                reason:
                  'Renderer test: no arrangement time-selection member found among candidates.',
                candidatesPresent: [],
              },
              loopBrace: {
                readable: true,
                loopEnabled: true,
                loopStartBeat: 0,
                loopLengthBeats: 32,
              },
              selectedTrack: { id: 'hats', name: '04 · Open air' },
              songViewPublicNames: ['selected_track'],
              coverage: 'renderer test',
            };
          case 'restore':
            control.nativeUiRecoveryCalls.push({
              action: 'restore',
              taskId: request.payload as string,
            });
            state.tasks[0].status = 'restored';
            state.tasks[0].receipts[0].status = 'restored';
            return state.tasks[0];
          case 'auditioned':
            counters.attested++;
            state.tasks[0].status = 'auditioned';
            return state.tasks[0];
          case 'keep':
            counters.kept++;
            state.tasks[0].status = 'kept';
            state.tasks[0].producerVerdict = 'kept';
            return state.tasks[0];
          default:
            throw new Error(`Unmocked renderer test command: ${request.command}`);
        }
      });
    },
    { state, unavailable, startupPending },
  );
  await studio.page.reload();
}

test('native renderer reads the region, plays the original before Apply and never offers demo audio', async ({
  studio,
}) => {
  await mockNativeUi(studio);
  const { page } = studio;
  await expect(page.getByText('ABLETON', { exact: true })).toBeVisible();
  await expect(page.getByText('Renderer test copy').first()).toBeVisible();
  // No role questionnaire and no loop confirmation: the working region is read and summarised.
  await expect(page.getByRole('combobox', { name: /Role for/ })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /This is the loop/ })).toHaveCount(0);
  await expect(
    page.getByText(/8 bars from bar 1 · 1 track has material \(1 MIDI, 0 audio\)/),
  ).toBeVisible();
  await expect(page.getByText(/1 ready to copy/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play arrangement', exact: true })).toBeDisabled();
  await expect(page.getByText(/Play arrangement becomes available after Apply/)).toBeVisible();
  // Play original works before any plan; it never enables listening confirmation or Keep.
  await expect(page.getByRole('button', { name: 'Play original', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Play original', exact: true }).click();
  await expect(
    page.getByText(
      'Played the original in Live. Transport cursor and loop settings were put back.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'I listened in Live', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toHaveCount(0);
  expect(
    await studio.app.evaluate(
      () => (globalThis as unknown as { nativeUiCounters: object }).nativeUiCounters,
    ),
  ).toEqual({ nativeStarts: 0, sourceStarts: 1, attested: 0, kept: 0 });
  // Included tracks are listed with their inferred part; nothing is preassigned or required.
  await page.getByText(/1 of 1 track included/).click();
  await expect(page.getByRole('checkbox', { name: 'Include 04 · Open air' })).toBeChecked();
  // The part is inferred from note content (repeated short notes), never presented as a fact.
  await expect(page.getByText('possibly Percussion', { exact: true })).toBeVisible();
  // The loop-brace route reads Live's brace into the source fields without touching Live.
  await page.getByRole('button', { name: 'Use Ableton loop range' }).click();
  await expect(
    page.getByText(/Source set from the Live loop brace: 8 bars from bar 1/),
  ).toBeVisible();
  await expect(page.getByText(/From the Live loop brace\. Beats 0 to 32/)).toBeVisible();
  expect((await studio.snapshot()).plans).toHaveLength(0);
  await studio.moreOptions();
  await expect(page.getByText(/highlighted Arrangement selection is not verified/)).toBeVisible();
  await studio.open('Audio');
  await expect(page.getByRole('button', { name: 'Prepare demo audio' })).toHaveCount(0);
  await expect(page.getByText(/Live audio is not captured/)).toBeVisible();
  await studio.open('Ableton connection');
  await expect(page.getByTestId('loaded-bridge-version')).toContainText('Loaded companion 0.3.2');
  await page.getByText('Selection support', { exact: true }).click();
  await page.getByRole('button', { name: 'Check selection support' }).click();
  await expect(page.getByText(/Highlighted Arrangement selection: not verified/)).toBeVisible();
});

test('native renderer separates playback completion from Keep without a listening attestation', async ({
  studio,
}) => {
  await mockNativeUi(studio, true);
  const { page } = studio;
  const counters = () =>
    studio.app.evaluate(
      () => (globalThis as unknown as { nativeUiCounters: object }).nativeUiCounters,
    );
  // A verified candidate can be kept or reverted at once. Nothing is kept for the producer.
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeEnabled();
  await expect(page.getByText(/Nothing is kept for you/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Shape the demo pad filter' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Revert this change', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'I listened in Live', exact: true })).toHaveCount(
    0,
  );
  await page.getByRole('button', { name: 'Play original', exact: true }).click();
  await expect(page.getByText(/Played the original in Live\./)).toBeVisible();
  expect(await counters()).toEqual({ nativeStarts: 0, sourceStarts: 1, attested: 0, kept: 0 });
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(
    page.getByText('Playback completed. Listening and acceptance remain your decision.'),
  ).toBeVisible();
  // Completed playback of the whole range is recorded as playback evidence, never as listening.
  await expect.poll(counters).toEqual({ nativeStarts: 1, sourceStarts: 1, attested: 1, kept: 0 });
  await expect(
    page.getByText(/Playback of the arrangement completed\. Keep it, or revert/),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Keep', exact: true }).click();
  expect(await counters()).toEqual({ nativeStarts: 1, sourceStarts: 1, attested: 1, kept: 1 });
});

test('native startup failure offers a deliberate retry or local demo', async ({ studio }) => {
  await mockNativeUi(studio, false, true);
  const { page } = studio;
  await expect(page.getByRole('button', { name: 'Retry connection' })).toBeVisible();
  await page.getByRole('button', { name: 'Open demo project' }).click();
  await expect(page.getByText('DEMO PROJECT', { exact: true })).toBeVisible();
});

test('native transport startup keeps Keep disabled until playback settles', async ({ studio }) => {
  await mockNativeUi(studio, true, false, true);
  const { page } = studio;
  const counters = () =>
    studio.app.evaluate(
      () => (globalThis as unknown as { nativeUiCounters: object }).nativeUiCounters,
    );
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(page.getByText('Starting in Live', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop Live playback' })).toBeEnabled();
  await expect(
    page.getByRole('button', { name: 'Play arrangement', exact: true }).first(),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeDisabled();
  await studio.app.evaluate(() => {
    (globalThis as unknown as { nativeUiPlaybackPhase: string }).nativeUiPlaybackPhase = 'playing';
  });
  await expect(page.getByText('Playing in Live', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeDisabled();
  await studio.app.evaluate(() => {
    (globalThis as unknown as { nativeUiPlaybackPhase: string }).nativeUiPlaybackPhase =
      'completed';
  });
  await expect(
    page.getByText('Playback completed. Listening and acceptance remain your decision.'),
  ).toBeVisible();
  await expect.poll(counters).toEqual({ nativeStarts: 1, sourceStarts: 0, attested: 1, kept: 0 });
  await expect(page.getByRole('button', { name: 'I listened in Live', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeEnabled();
  await studio.app.evaluate(() => {
    (globalThis as unknown as { nativeUiPlaybackPhase: string }).nativeUiPlaybackPhase = 'starting';
  });
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(page.getByText('Starting in Live', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Stop Live playback' }).click();
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeEnabled();
});

test('native Restore retains task identity after renderer recovery without prior playback', async ({
  studio,
}) => {
  await mockNativeUi(studio, true);
  await studio.page.reload();
  await studio.page.getByRole('button', { name: 'Revert this change', exact: true }).click();
  await expect.poll(async () => (await studio.snapshot()).tasks[0].status).toBe('restored');
  expect(
    await studio.app.evaluate(
      () => (globalThis as unknown as { nativeUiRecoveryCalls: object[] }).nativeUiRecoveryCalls,
    ),
  ).toEqual([
    { action: 'stop', taskId: 'renderer-task' },
    { action: 'restore', taskId: 'renderer-task' },
  ]);
});
