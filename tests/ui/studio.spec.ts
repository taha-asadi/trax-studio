import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, expect, writeTone, readMidiHeader } from './harness';

test('real Electron starts with a sandboxed demo project and narrow validated IPC', async ({
  studio,
}) => {
  const { page, app } = studio;
  await expect(page.getByText('DEMO PROJECT', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play arrangement', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Play original', exact: true })).toBeEnabled();
  for (const slogan of [
    'Make room for what’s next.',
    'Develop the passage. Keep the identity.',
    'Your direction. Your sound.',
    'ACCEPTED CORE',
    'Develop a passage',
  ])
    await expect(page.getByText(slogan)).toHaveCount(0);
  const initial = await studio.snapshot();
  expect(initial.session.mode).toBe('fixture');
  expect(initial.session.clips).toHaveLength(6);
  expect(initial.tasks).toEqual([]);
  expect(initial.knowledge.count).toBe(18);
  const sandboxed = await app.evaluate(({ BrowserWindow, app }) => {
    const pid = BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId();
    return app.getAppMetrics().find((m) => m.pid === pid)?.sandboxed;
  });
  expect(sandboxed).toBe(true);
  const exposed = await page.evaluate(() => ({
    require: typeof (globalThis as unknown as { require?: unknown }).require,
    process: typeof (globalThis as unknown as { process?: unknown }).process,
    keys: Object.keys(window.trax),
  }));
  expect(exposed.require).toBe('undefined');
  expect(exposed.process).toBe('undefined');
  expect(exposed.keys).not.toContain('invoke');
  expect(exposed.keys).not.toContain('readFile');
  expect(exposed.keys).not.toContain('exec');
  const errors = await page.evaluate(async () => {
    const state = await window.trax.snapshot();
    const invalid = {
      workflow: 'develop',
      source: { start: 0, end: 32, unit: 'beats' },
      destination: { start: 64, end: 128, unit: 'beats' },
      trackIds: state.session.tracks.map((t) => t.id),
      protectedTrackIds: [],
      protections: ['source'],
      variations: [],
      genre: 'unspecified',
      instruction: 'Run an unsupported command',
      acceptedCore: true,
      command: 'arbitrary-shell',
    };
    const result: string[] = [];
    try {
      await window.trax.plan(invalid as never);
    } catch (e) {
      result.push(String(e));
    }
    try {
      await window.trax.readAudio('../../unapproved.wav');
    } catch (e) {
      result.push(String(e));
    }
    try {
      await window.trax.nativeSourcePlayback('start', { start: 0, end: 32, unit: 'beats' });
    } catch (e) {
      result.push(String(e));
    }
    return result;
  });
  expect(errors[0]).toContain('unsupported field command');
  expect(errors[1]).toContain('Choose this audio file');
  expect(errors[2]).toContain('requires native mode');
  expect((await studio.snapshot()).tasks).toHaveLength(0);
  const rejection = await app.evaluate(async ({ BrowserWindow }, preload) => {
    const other = new BrowserWindow({
      show: false,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    try {
      await other.loadURL('trax://app/index.html');
      return await other.webContents.executeJavaScript(
        'window.trax.snapshot().then(() => "unexpectedly authorized", e => String(e))',
      );
    } finally {
      other.destroy();
    }
  }, resolve('dist-desktop/preload.cjs'));
  expect(rejection).toContain('Untrusted client');
});

test('preview, apply, real worker playback, deliberate Keep and Revert form one flow', async ({
  studio,
}) => {
  const { page } = studio,
    before = (await studio.snapshot()).session;
  // Keep throughout is the default: every source clip repeats in both passes.
  await expect(page.getByLabel('Drums (kick excluded)')).toHaveValue('keep');
  await expect(page.getByText(/Drum tracks: 04 · Open air play throughout/)).toBeVisible();
  await studio.preview();
  let state = await studio.snapshot();
  expect(state.plans.at(-1)!.operations).toHaveLength(12);
  expect(state.session.clips).toEqual(before.clips);
  await expect(
    page.getByRole('heading', { name: '16 bars from bar 17', exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Adds 12 clip copies on/)).toBeVisible();
  await expect(page.getByText(/Original clips unchanged\./)).toBeVisible();
  await page.locator('.proposal-details > summary').click();
  await page.getByRole('button', { name: /guidance records used/ }).click();
  await expect(page.locator('.guidance-list article').first()).toBeVisible();
  await studio.apply();
  state = await studio.snapshot();
  expect(state.session.clips).toHaveLength(18);
  expect(state.session.clips.filter((c) => !c.ownerTaskId)).toEqual(before.clips);
  expect(state.session.tracks).toEqual(before.tracks);
  expect(
    state.session.clips.filter((c) => c.ownerTaskId && c.trackId === 'hats').map((c) => c.start),
  ).toEqual([64, 96]);
  // The audio device is exercised without unattended room volume. This is not a human listening verdict.
  await page.getByLabel('Playback volume').fill('0');
  await page.getByRole('button', { name: 'Play original', exact: true }).click();
  await expect(page.getByLabel('Waveform from Original loop')).toBeVisible();
  await expect(page.getByLabel('Stop playback')).toBeEnabled();
  await expect(page.locator('.wave-clock')).not.toHaveText('0:00');
  await page.getByLabel('Stop playback').click();
  // Keep is available as soon as the candidate is verified; playback is offered, never required.
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeEnabled();
  await expect(page.getByText(/Nothing is kept for you/)).toBeVisible();
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(page.getByLabel('Waveform from Arrangement')).toBeVisible();
  expect((await studio.snapshot()).tasks.at(-1)!.status).toBe('verified');
  // Completed playback of the whole range is recorded as playback, not as a listening verdict.
  // The demo renders and plays the whole 16 bars in real time before that happens.
  await expect
    .poll(async () => (await studio.snapshot()).tasks.at(-1)?.status, { timeout: 60_000 })
    .toBe('auditioned');
  await expect(page.getByText(/Playback of the arrangement completed/)).toBeVisible();
  await page.getByRole('button', { name: 'Keep', exact: true }).click();
  await studio.status('kept');
  await page.getByRole('button', { name: 'Revert this change', exact: true }).click();
  await studio.status('restored');
  expect((await studio.snapshot()).session.clips).toEqual(before.clips);
});

test('drum control brings hats in later through the existing per-track entry mechanism', async ({
  studio,
}) => {
  const { page } = studio;
  await page.getByLabel('Drums (kick excluded)').selectOption('later');
  await expect(page.getByLabel('Drums enter after bars')).toHaveValue('8');
  await expect(page.getByText(/Affected tracks: 04 · Open air/)).toBeVisible();
  await expect(page.getByText(/enter at bar 25/)).toBeVisible();
  await page.getByRole('button', { name: 'Change', exact: true }).click();
  await expect(page.getByText('Kick stays as it is.', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Bass is not part of the drum group.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Include 04 · Open air/ })).toBeChecked();
  // The last affected track cannot be unchecked into an empty change; Keep throughout is the way.
  await expect(page.getByRole('checkbox', { name: /Include 04 · Open air/ })).toBeDisabled();
  await expect(page.getByText(/choose Keep throughout/)).toBeVisible();
  await page.getByLabel('Drums (kick excluded)').selectOption('keep');
  await expect(page.getByText(/Drum tracks: 04 · Open air play throughout/)).toBeVisible();
  await page.getByLabel('Drums (kick excluded)').selectOption('later');
  await expect(page.getByLabel('Drums enter after bars')).toHaveValue('8');
  // Clearing a bar field must not form an invalid range or blank the screen.
  await page.getByLabel('Destination length in bars').fill('');
  await expect(
    page.getByRole('heading', { name: 'Loops to Arrangement', exact: true }),
  ).toBeVisible();
  await page.getByLabel('Destination length in bars').fill('16');
  await expect(page.getByLabel('Drums enter after bars')).toHaveValue('8');
  await studio.preview();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.operations).toHaveLength(11);
  expect(plan.intent.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
  await expect(page.getByText(/04 · Open air enters after 8 bars, at bar 25\./)).toBeVisible();
  await studio.apply();
  const state = await studio.snapshot();
  expect(
    state.session.clips.filter((c) => c.ownerTaskId && c.trackId === 'hats').map((c) => c.start),
  ).toEqual([96]);
  expect(state.session.clips.filter((c) => c.ownerTaskId && c.trackId === 'kick')).toHaveLength(2);
});

test('custom length and explicit final-pass variation persist across real app restarts', async ({
  studio,
}) => {
  let page = studio.page;
  await page.getByLabel('Destination length in bars').fill('24');
  await studio.moreOptions();
  await page.getByLabel('Arrangement goal').selectOption('outro');
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('exit');
  await expect(page.getByLabel('Layer entry for 04 · Open air')).toHaveValue('exit');
  await expect(page.getByLabel('Drums (kick excluded)')).toHaveValue('custom');
  await studio.preview();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.intent.destination.end).toBe(160);
  expect(plan.operations).toHaveLength(17);
  expect(plan.intent.variations).toEqual([{ trackId: 'hats', omitPasses: [2] }]);
  await studio.restart();
  page = studio.page;
  await expect(
    page.getByRole('heading', { name: '24 bars from bar 17', exact: true }),
  ).toBeVisible();
  await studio.changeSetup();
  await expect(page.getByLabel('Destination length in bars')).toHaveValue('24');
  await studio.moreOptions();
  await expect(page.getByLabel('Layer entry for 04 · Open air')).toHaveValue('exit');
  await studio.preview();
  await studio.apply();
  await studio.restart();
  page = studio.page;
  expect((await studio.snapshot()).tasks.at(-1)!.status).toBe('verified');
  expect((await studio.snapshot()).session.clips).toHaveLength(23);
  await page.getByRole('button', { name: /^History/ }).click();
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  await expect(page.getByText('17 changes retained', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Open', exact: true }).first().click();
  await page.getByRole('button', { name: 'Revert this change', exact: true }).click();
  await studio.status('restored');
  expect((await studio.snapshot()).session.clips).toHaveLength(6);
});

test('empty, partial and occupied scopes surface honest preflight without overwrites', async ({
  studio,
}) => {
  const { page } = studio;
  await studio.moreOptions();
  await page.getByLabel('Source start bar').fill('41');
  await studio.preview();
  await expect(page.getByRole('alert')).toContainText('There are no clips');
  expect((await studio.snapshot()).session.clips).toHaveLength(6);
  await studio.changeSetup();
  await studio.moreOptions();
  await page.getByLabel('Source start bar').fill('1');
  await page.getByLabel('Source length in bars').fill('4');
  await studio.preview();
  await expect(page.getByRole('alert')).toContainText('crosses the selection boundary');
  await studio.changeSetup();
  await studio.moreOptions();
  await page.getByLabel('Source length in bars').fill('8');
  await page.getByLabel('Destination start bar').fill('5');
  await studio.preview();
  await expect(page.getByRole('alert')).toContainText('overlaps the protected source');
  await studio.changeSetup();
  await page.getByLabel('Destination start bar').fill('17');
  await studio.preview();
  await studio.apply();
  const before = (await studio.snapshot()).session;
  await page.getByRole('button', { name: /^History/ }).click();
  await page.getByRole('button', { name: 'New arrangement' }).click();
  await page.getByLabel('Destination start bar').fill('17');
  await studio.preview();
  await expect(page.getByRole('alert')).toContainText('destination contains existing clips');
  await expect(page.getByRole('button', { name: /Apply to demo project/ })).toBeDisabled();
  expect((await studio.snapshot()).session.clips).toEqual(before.clips);
});

test('a refused request names the element and its one-click resolution previews again', async ({
  studio,
}) => {
  const { page } = studio;
  await page.getByLabel('Destination length in bars').fill('6');
  await studio.preview();
  const refused = (await studio.snapshot()).plans.at(-1)!;
  expect(refused.status).toBe('unsupported_capability');
  expect(refused.resolutions?.map((r) => r.label)).toEqual([
    'Make the destination 8 bars',
    'Shorten the source to 6 bars',
  ]);
  await expect(page.getByRole('alert')).toContainText(
    'destination (6 bars) is shorter than the source (8 bars)',
  );
  await page.getByRole('button', { name: 'Make the destination 8 bars', exact: true }).click();
  await expect
    .poll(async () => (await studio.snapshot()).plans.at(-1)?.status, { timeout: 20_000 })
    .toBe('ready');
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.intent.destination).toEqual({ start: 64, end: 96, unit: 'beats' });
  expect(plan.operations).toHaveLength(6);
  await expect(
    page.getByRole('heading', { name: '8 bars from bar 17', exact: true }),
  ).toBeVisible();
  expect((await studio.snapshot()).session.clips).toHaveLength(6);
});

test('layer controls reflect actual intent and wording cannot override protections', async ({
  studio,
}) => {
  const { page } = studio;
  await studio.moreOptions();
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('none');
  await expect(page.getByLabel('Layer entry for 04 · Open air')).toHaveValue('none');
  await studio.preview();
  expect((await studio.snapshot()).plans.at(-1)!.operations).toHaveLength(10);
  await studio.changeSetup();
  await studio.moreOptions();
  // Withdrawing the choice ("Let TRAX decide") is not the same as an explicit "Every pass".
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('auto');
  await expect(page.getByLabel('Layer entry for 04 · Open air')).toHaveValue('auto');
  await expect(page.getByLabel('Drums (kick excluded)')).toHaveValue('keep');
  await studio.preview();
  expect((await studio.snapshot()).plans.at(-1)!.operations).toHaveLength(12);
  await studio.changeSetup();
  // An explicit "Every pass" that contradicts later wording is one question, not a preference.
  await studio.moreOptions();
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('all');
  await expect(page.getByLabel('Layer entry for 04 · Open air')).toHaveValue('all');
  await page.locator('#direction').fill('Make 24 bars, with hats after the first pass');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByTestId('proposal')).toContainText('Which one?');
  await studio.changeSetup();
  await studio.moreOptions();
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('auto');
  await page.locator('details.more-options > summary').click();
  // Wording goes through the same request path as the controls; it is interpreted at preview.
  await page.locator('#direction').fill('Make 24 bars, with hats after the first pass');
  await studio.preview();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.status).toBe('ready');
  expect(plan.intent.destination.end - plan.intent.destination.start).toBe(96);
  expect(plan.intent.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
  expect(plan.intent.protectedTrackIds).toEqual(['kick', 'bass']);
  expect(plan.operations).toHaveLength(17);
  await expect(page.getByText(/04 · Open air enters after 8 bars, at bar 25\./)).toBeVisible();
  await studio.changeSetup();
  await expect(page.getByLabel('Destination length in bars')).toHaveValue('24');
  await expect(page.getByLabel('Drums (kick excluded)')).toHaveValue('later');
  await expect(page.getByLabel('Drums enter after bars')).toHaveValue('8');
  // Wording outside the bounded vocabulary never widens the edit and, since the audit fix,
  // never substitutes a plan either: the reason is shown, nothing new is registered.
  const before = (await studio.snapshot()).plans.length;
  await page.locator('#direction').fill('Rewrite the lead melody and make it sound professional');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByTestId('proposal')).toContainText('outside this interpreter');
  await expect(page.getByTestId('proposal')).toContainText('No plan from this wording');
  expect((await studio.snapshot()).plans).toHaveLength(before);
  await expect(page.getByRole('button', { name: /Apply to/ })).toHaveCount(0);
  expect((await studio.snapshot()).session.clips).toHaveLength(6);
});

test('compact mode, modal keyboard focus, reduced motion and accessible fallback work', async ({
  studio,
}) => {
  const { page } = studio;
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  await expect(page.getByLabel('Close settings')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Save preferences' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Close settings')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Reduced motion', { exact: true }).check();
  await page.getByLabel('Use accessible canvas fallback').check();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-reduced-motion', 'true');
  await expect(page.locator('.canvas-fallback>div')).toHaveCount(6);
  await page.getByLabel('Compact window').click();
  await expect(page.locator('.app')).toHaveClass(/compact/);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(520);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  await expect(page.getByRole('button', { name: 'Preview arrangement' })).toBeVisible();
  await expect(page.getByLabel('Drums (kick excluded)')).toBeVisible();
  await page.getByLabel('Expand window').click();
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1240);
  await studio.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setSize(900, 700),
  );
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(900);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  expect((await page.evaluate(() => window.trax.preferences())).reducedMotion).toBe(true);
});

test('native dialog grants drive actual WAV decoding, scoped folder search and stale-file rejection', async ({
  studio,
}) => {
  const { page } = studio,
    folder = join(studio.dataDir, 'owned-audio'),
    nested = join(folder, 'nested');
  await mkdir(nested, { recursive: true });
  const tone = join(folder, 'Fixture tone.wav'),
    second = join(nested, 'Fixture low.wav'),
    outside = join(studio.dataDir, 'outside.wav');
  await writeTone(tone);
  await writeTone(second, 110);
  await writeTone(outside, 880);
  await symlink(outside, join(folder, 'outside-link.wav'));
  await studio.open('Audio');
  await expect(page.getByRole('heading', { name: 'Audio', exact: true })).toBeVisible();
  await studio.openDialog(tone);
  await page.getByRole('button', { name: 'Import WAV', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Fixture tone.wav', exact: true })).toBeVisible();
  await expect(page.getByText('-20.0', { exact: true })).toBeVisible();
  await expect(page.getByText('-23.0', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Imported WAV · not linked to the Ableton session', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Play audio', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play audio', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sounds', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sounds', exact: true })).toBeVisible();
  await studio.openDialog(folder);
  await page.getByRole('button', { name: 'Choose audio folder', exact: true }).click();
  await expect(page.locator('.asset-item')).toHaveCount(2);
  await expect(page.getByText('outside-link.wav', { exact: true })).toHaveCount(0);
  await page.getByLabel('Search approved audio folder').fill('low');
  await expect(page.locator('.asset-item')).toHaveCount(1);
  await page.locator('.asset-item').click();
  await expect(page.getByRole('heading', { name: 'Fixture low.wav', exact: true })).toBeVisible();
  const grant = (await page.evaluate(() => window.trax.library()))!.entries.find(
    (e) => e.name === 'Fixture tone.wav',
  )!;
  await writeTone(tone, 550);
  const denied = await page.evaluate(async (id) => {
    try {
      await window.trax.readAudio(id);
      return 'unexpected success';
    } catch (e) {
      return String(e);
    }
  }, grant.id);
  expect(denied).toContain('changed since it was selected');
  const bad = join(studio.dataDir, 'broken.wav');
  await writeFile(bad, Buffer.alloc(100));
  await studio.openDialog(bad);
  await page.getByRole('button', { name: 'Import WAV', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(/WAV|RIFF|format|wave/i);
});

test('demo export writes ordinary Standard MIDI through the real native save boundary', async ({
  studio,
}) => {
  const { page } = studio;
  await page.getByRole('button', { name: /^History/ }).click();
  await expect(page.getByText('No changes yet', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export demo MIDI' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to Loops to Arrangement' }).click();
  await studio.preview();
  await studio.apply();
  await page.getByRole('button', { name: /^History/ }).click();
  const path = join(studio.dataDir, 'exported-passage.mid');
  await studio.saveDialog(path);
  await page.getByRole('button', { name: 'Export demo MIDI' }).click();
  await expect(page.getByRole('status')).toContainText('Exported exported-passage.mid');
  const header = await readMidiHeader(path);
  expect(header.format).toBe(1);
  expect(header.tracks).toBe(7);
  expect(header.division).toBeGreaterThan(0);
  expect(header.bytes).toBeGreaterThan(1000);
  expect((await studio.snapshot()).session.clips).toHaveLength(18);
});

test('existing demo filter controls create an audible-data change and revert only the curve', async ({
  studio,
}) => {
  const { page } = studio;
  await studio.preview();
  await studio.apply();
  const before = (await studio.snapshot()).session;
  await page.getByLabel('Playback volume').fill('0');
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(page.getByLabel('Stop playback')).toBeEnabled();
  await expect(page.getByLabel('Waveform from Arrangement')).toBeVisible();
  const originalWave = await page
    .locator('.waveform canvas')
    .evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  await page.getByLabel('Stop playback').click();
  // A verified candidate can be kept without a listening attestation; nothing is kept for you.
  await expect(page.getByRole('button', { name: 'Keep', exact: true })).toBeEnabled();
  expect((await studio.snapshot()).tasks.at(-1)!.status).toBe('verified');
  await page.getByRole('button', { name: 'Shape the demo pad filter' }).click();
  await page.getByLabel('Filter start').fill('0');
  await page.getByLabel('Filter end').fill('75');
  await studio.preview();
  await expect(page.getByText('Shape a scoped parameter curve', { exact: true })).toBeVisible();
  await studio.apply();
  let state = await studio.snapshot();
  expect(state.session.automation).toHaveLength(1);
  expect(state.session.automation[0]!.points.at(-1)!.value).toBe(1);
  expect(state.session.clips).toEqual(before.clips);
  await page.getByRole('button', { name: 'Play arrangement', exact: true }).first().click();
  await expect(page.getByLabel('Waveform from Arrangement')).toBeVisible();
  await expect(page.getByLabel('Stop playback')).toBeEnabled();
  const filteredWave = await page
    .locator('.waveform canvas')
    .evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  expect(filteredWave).not.toBe(originalWave);
  await page.getByLabel('Stop playback').click();
  await page.getByRole('button', { name: 'Revert this change', exact: true }).click();
  await studio.status('restored');
  state = await studio.snapshot();
  expect(state.session.automation).toEqual([]);
  expect(state.session.clips).toEqual(before.clips);
});

test('connection view is explicit and checking it cannot redirect demo edits into Live', async ({
  studio,
}) => {
  const { page } = studio,
    before = await studio.snapshot();
  await studio.open('Ableton connection');
  await expect(
    page.getByRole('heading', { name: 'Ableton connection', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(
    page.getByText('You are working in the demo project.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use current Live session' })).toBeVisible();
  const after = await studio.snapshot();
  expect(after.session.mode).toBe('fixture');
  expect(after.session).toEqual(before.session);
  expect(after.tasks).toEqual(before.tasks);
  await page.getByRole('button', { name: 'DEMO PROJECT', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Ableton connection', exact: true }),
  ).toBeVisible();
});
