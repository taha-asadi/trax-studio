import { test, expect } from './harness';

/**
 * Audit F4: a late Preview reply must not replace newer input. The desktop honours
 * TRAX_TEST_INTERPRETER_DELAY_MS only with isolated app data, so every interpretation here takes
 * 1.5 s; the producer keeps editing and re-previewing in that window. Demo project, no Live.
 */
process.env.TRAX_TEST_INTERPRETER_DELAY_MS = '1500';

test('a newer Preview supersedes the pending one; only the newest reply becomes the proposal', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('#direction').fill('Make a 16 bar intro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  // Still pending: the field stays editable and the edit is reflected at once.
  await page.locator('#direction').fill('Make a 16 bar outro');
  await expect(page.locator('#direction')).toHaveValue('Make a 16 bar outro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByTestId('proposal')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1800);
  const snapshot = await studio.snapshot();
  expect(snapshot.plans.map((p) => p.intent.workflow)).toEqual(['outro']);
  expect(snapshot.tasks).toHaveLength(1);
  await expect(page.getByTestId('proposal')).toContainText('leaves before the final repeat');
  expect(studio.errors).toEqual([]);
});

test('editing the range while a Preview is pending discards its reply and keeps the edit', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('#direction').fill('Make a 16 bar intro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await page.getByLabel('Destination length in bars').fill('24');
  await expect(page.getByLabel('Destination length in bars')).toHaveValue('24');
  await page.waitForTimeout(2500);
  // The late reply neither shows a proposal nor registers a plan; the edited value stands.
  await expect(page.getByTestId('proposal')).toHaveCount(0);
  await expect(page.getByLabel('Destination length in bars')).toHaveValue('24');
  const snapshot = await studio.snapshot();
  expect(snapshot.plans).toEqual([]);
  expect(snapshot.tasks).toEqual([]);
  await expect(page.getByRole('button', { name: 'Preview arrangement' })).toBeEnabled();
  expect(studio.errors).toEqual([]);
});

test('duplicate submissions produce one request, and the shortcut respects the same rule', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('#direction').fill('Make a 16 bar intro');
  const button = page.getByRole('button', { name: 'Preview arrangement' });
  await button.click();
  await page.locator('#direction').press('Meta+Enter');
  await page.locator('#direction').press('Control+Enter');
  await expect(page.getByTestId('proposal')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1800);
  const snapshot = await studio.snapshot();
  expect(snapshot.plans).toHaveLength(1);
  expect(snapshot.plans[0]!.intent.workflow).toBe('intro');
  expect(studio.errors).toEqual([]);
});

test('closing the window while a Preview is pending aborts it without a main-process error', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('#direction').fill('Make a 16 bar intro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  // The 0.5.1 close handler read the destroyed window's webContents here and threw in the
  // main process; Electron then kept the app alive behind an error dialog.
  await studio.close();
  expect(studio.exitCode).toBe(0);
  expect(studio.mainErrors()).toEqual([]);
});

test('reloading the renderer while a Preview is pending discards its reply', async ({ studio }) => {
  const { page } = studio;
  await page.locator('#direction').fill('Make a 16 bar intro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Loops to Arrangement', exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(2500);
  const snapshot = await studio.snapshot();
  expect(snapshot.plans).toEqual([]);
  expect(snapshot.tasks).toEqual([]);
  await expect(page.getByTestId('proposal')).toHaveCount(0);
  expect(studio.errors).toEqual([]);
});
