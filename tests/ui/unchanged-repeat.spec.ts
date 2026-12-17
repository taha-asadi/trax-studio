import { join } from 'node:path';
import { LocalStore } from '../../src/desktop/store';
import { test, expect } from './harness';

// Real desktop IPC and engine with an isolated demo host whose dependency coverage is unknown.
// This deliberately does not claim that any action ran in Live.
for (const composed of [false, true]) {
  test(`unchanged repeat replaces ${composed ? 'sections and explicit layer changes' : 'the dependency question'} without applying`, async ({
    studio,
  }, testInfo) => {
    const initial = await studio.snapshot();
    await studio.close();
    expect(studio.mainErrors()).toEqual([]);
    expect(studio.exitCode).toBe(0);
    initial.session.capabilities.linkedRouting = false;
    initial.session.capabilities.dependencyCoverage = 'unknown';
    const store = new LocalStore(join(studio.dataDir, 'trax-history.sqlite'));
    store.set('fixture', { session: initial.session, receipts: [] });
    store.close();
    await studio.start();
    const { page } = studio;
    if (composed) {
      await studio.moreOptions();
      await page
        .getByLabel('Layer entry for 05 · Soft horizon', { exact: true })
        .selectOption('none');
    }
    await page
      .locator('#direction')
      .fill(composed ? 'A 16 bar intro, then the loop once' : 'Make a 16 bar intro');
    await studio.preview();
    const blocked = (await studio.snapshot()).plans.at(-1)!;
    expect(blocked.status).toBe('cannot_verify_safely');
    await expect(page.getByTestId('repeat-resolution-explanation')).toContainText(
      'replaces the section request and layer changes',
    );
    await page
      .getByRole('button', { name: 'Repeat all eligible layers unchanged', exact: true })
      .click();
    await expect(page.getByRole('button', { name: /Apply to demo project/ })).toBeEnabled();
    const ready = await studio.snapshot();
    const plan = ready.plans.at(-1)!;
    expect(plan.id).not.toBe(blocked.id);
    expect(plan.status).toBe('ready');
    expect(plan.intent.source).toEqual(blocked.intent.source);
    expect(plan.intent.destination).toEqual(blocked.intent.destination);
    expect(plan.intent.variations).toEqual([]);
    expect(plan.intent.acknowledgedUnknownDependencies).toBeUndefined();
    expect(plan.sections).toBeUndefined();
    expect(plan.intent.instruction).toBe('Repeat this region unchanged.');
    expect(ready.session.clips).toEqual(initial.session.clips);
    expect(ready.tasks.every((task) => task.receipts.length === 0)).toBe(true);
    await expect(page.getByRole('list', { name: 'Sections' })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('unchanged-repeat-ready.png') });
    await studio.restart();
    expect((await studio.snapshot()).session.clips).toEqual(initial.session.clips);
    await studio.apply();
    await studio.page.getByRole('button', { name: 'Revert this change', exact: true }).click();
    await studio.status('restored');
    expect((await studio.snapshot()).session.clips).toEqual(initial.session.clips);
  });
}
