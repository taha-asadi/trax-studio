import { test, expect } from './harness';

/**
 * v5 behaviours in the real Electron app on the demo project: the starting context and next
 * steps before any goal, a next step turning into a proposal, and a composed multi-section plan
 * from wording and from the Sections control. Replay/local evidence; Live is not involved.
 */
test('the region states what it looks like and offers next steps that become proposals', async ({
  studio,
}) => {
  const { page } = studio;
  await expect(page.getByTestId('context-line')).toContainText('A developed groove');
  const steps = page.getByTestId('next-steps');
  await expect(steps).toBeVisible();
  await expect(steps.getByRole('button')).toHaveCount(3);
  await steps.getByRole('button', { name: /Repeat it twice, one layer held back/ }).click();
  await expect(page.getByTestId('proposal')).toBeVisible();
  const snapshot = await studio.snapshot();
  const plan = snapshot.plans.at(-1)!;
  expect(plan.status).toBe('ready');
  expect(plan.intent.workflow).toBe('develop');
  expect(plan.intent.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
  expect(plan.decisions?.some((d) => d.patternIds.includes('trax.d088'))).toBe(true);
  // The goal text came from the step and is recorded on the plan.
  expect(plan.intent.instruction).toBe('Repeat this twice with variation');
});

test('an open-ended goal answers with fitting steps instead of a guessed plan', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('#direction').fill('What should I do next?');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByTestId('proposal')).toContainText('steps below');
  await expect(page.getByTestId('request-next-steps').getByRole('button')).toHaveCount(3);
  expect((await studio.snapshot()).plans).toHaveLength(0);
  await page
    .getByTestId('request-next-steps')
    .getByRole('button', { name: /intro → loop → variation → outro/ })
    .click();
  await expect(page.getByRole('list', { name: 'Sections' })).toBeVisible();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.sections?.map((s) => s.kind)).toEqual(['intro', 'core', 'variation', 'outro']);
  expect(plan.status).toBe('ready');
});

test('sections from wording and from the control compose one plan with per-section decisions', async ({
  studio,
}) => {
  const { page } = studio;
  await page
    .locator('#direction')
    .fill('A 32 bar intro, then the loop twice, then a variation, then a 16 bar outro');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByTestId('proposal')).toBeVisible();
  const list = page.getByRole('list', { name: 'Sections' });
  await expect(list.getByRole('listitem')).toHaveCount(4);
  await expect(list).toContainText('Intro');
  await expect(list).toContainText('Outro');
  let plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.title).toBe('Sections from this loop');
  expect(plan.sections?.map((s) => s.passes)).toEqual([4, 2, 2, 2]);
  expect(plan.intent.destination.end - plan.intent.destination.start).toBe(80 * 4);
  // The same through the control, without wording.
  await page.getByRole('button', { name: 'Change setup' }).click();
  await page.locator('#direction').fill('');
  await page.locator('details.more-options > summary').click();
  await page.getByLabel('Sections').selectOption('intro+core+outro');
  await page.getByLabel('Intro length in bars').fill('16');
  await page.locator('details.more-options > summary').click();
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByRole('list', { name: 'Sections' }).getByRole('listitem')).toHaveCount(3);
  plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.sections?.map((s) => [s.kind, s.passes])).toEqual([
    ['intro', 2],
    ['core', 2],
    ['outro', 2],
  ]);
  // Apply runs the composed plan through the same engine; the demo host verifies it.
  await page.getByRole('button', { name: /Apply to demo project/ }).click();
  await expect(page.getByRole('button', { name: 'Revert this change', exact: true })).toBeVisible();
  const task = (await studio.snapshot()).tasks.at(-1)!;
  expect(task.status).toBe('verified');
  expect(task.receipts.filter((r) => r.status === 'applied')).toHaveLength(plan.operations.length);
  expect(studio.errors).toEqual([]);
});

test('a rejected interpretation shows its reason and creates no plan, task or Apply path', async ({
  studio,
}) => {
  const { page } = studio;
  for (const wording of ['Make it better.', 'Transpose this loop up a semitone']) {
    await page.locator('#direction').fill(wording);
    await page.getByRole('button', { name: 'Preview arrangement' }).click();
    await expect(page.getByTestId('proposal')).toContainText('No plan from this wording');
    await expect(page.getByRole('button', { name: /Apply to/ })).toHaveCount(0);
    const snapshot = await studio.snapshot();
    expect(snapshot.plans).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    await page.getByRole('button', { name: 'Change setup' }).click();
  }
  // The deliberate empty goal still repeats the region unchanged.
  await page.locator('#direction').fill('');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByRole('button', { name: /Apply to demo project/ })).toBeEnabled();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.status).toBe('ready');
  expect(plan.intent.variations).toEqual([]);
});

test('per-track choices survive the Sections preset, and an explicit "Every pass" is a keep', async ({
  studio,
}) => {
  const { page } = studio;
  await page.locator('details.more-options > summary').click();
  await page.getByLabel('Sections').selectOption('intro+core+outro');
  // The lead is protected in the demo project, so its control is disabled; the pad is free.
  await page.getByLabel('Layer entry for 05 · Soft horizon').selectOption('none');
  await page.getByLabel('Layer entry for 04 · Open air').selectOption('all');
  await page.locator('details.more-options > summary').click();
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByRole('list', { name: 'Sections' })).toBeVisible();
  const plan = (await studio.snapshot()).plans.at(-1)!;
  expect(plan.status).toBe('ready');
  const omitted = Object.fromEntries(plan.intent.variations.map((v) => [v.trackId, v.omitPasses]));
  expect(omitted.pad).toEqual([0, 1, 2, 3, 4, 5]);
  expect(omitted).not.toHaveProperty('hats');
  expect(
    plan.operations.filter((o) => o.type === 'add_clip' && o.clip.trackId === 'pad'),
  ).toHaveLength(0);
  expect(
    plan.operations.filter((o) => o.type === 'add_clip' && o.clip.trackId === 'hats'),
  ).toHaveLength(6);
  await expect(page.getByTestId('proposal')).toContainText(
    'Your choice: 05 · Soft horizon is left out entirely',
  );
});

test('a breakdown "without the kick" stays in the breakdown when typed in the app', async ({
  studio,
}) => {
  const { page } = studio;
  await page
    .locator('#direction')
    .fill('A 16 bar intro, then a 16 bar breakdown without the kick, then the loop twice');
  await page.getByRole('button', { name: 'Preview arrangement' }).click();
  await expect(page.getByRole('list', { name: 'Sections' }).getByRole('listitem')).toHaveCount(3);
  const plan = (await studio.snapshot()).plans.at(-1)!;
  const kick = plan.intent.variations.find((v) => v.trackId === 'kick')!;
  expect(kick.omitPasses).toEqual([2, 3]);
  expect(
    plan.operations.filter((o) => o.type === 'add_clip' && o.clip.trackId === 'kick'),
  ).toHaveLength(4);
});
