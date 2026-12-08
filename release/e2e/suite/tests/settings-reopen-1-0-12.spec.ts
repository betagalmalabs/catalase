import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { ensureSharedBackend } from '../fixtures/backend';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';

/**
 * Opening Settings more than once.
 *
 * 1.0.12 reports that a fix for an interval/listener leak in the per-task model selectors
 * shipped with its own bug: the cleanup function referenced two values that were never
 * saved, so it threw a ReferenceError the moment it ran - breaking the second and every
 * later open of Settings. The notes say that was caught before release and fixed.
 *
 * This suite never saw the broken build (its baseline is 1.0.10), so these tests do NOT
 * claim to have watched the bug disappear. What they establish is the contract the bug
 * would have broken, on this build, and they will catch it if it ever returns: four
 * consecutive open/close cycles with no renderer error, and model routing still working on
 * the last one rather than only the first.
 */

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#global-toolbar')).toBeVisible({ timeout: 30_000 });
}

// Settings reads the backend when it opens, and other tests in this suite stop the backend
// deliberately. Start from a known-up backend so these tests are about Settings rather than
// about whichever test ran before them.
test.beforeEach(async ({}, testInfo) => {
  // The hook gets its own budget, because `testInfo.setTimeout()` inside a test body does
  // not apply to the hook that ran before it. ensureSharedBackend() may have to start a
  // backend from cold, and on 1.0.26 that is a 403MB PyInstaller onefile extraction — the
  // app's own source measures it at ~37s, and startHealthyOrphanBackend() will retry up to
  // three times. Against the default 60s this hook timed out on 1.0.26 while doing exactly
  // what it was supposed to.
  testInfo.setTimeout(300_000);
  await ensureSharedBackend();
});

test('Settings survives four open/close cycles without a renderer error', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  const errors: string[] = [];
  // Both channels matter: an exception inside a cleanup callback surfaces as a pageerror,
  // while anything the app catches and logs itself only ever reaches console.
  //
  // Backend-connectivity noise is filtered out, and deliberately so. Several tests in this
  // suite stop the backend on purpose, so in a full run Settings can open against a backend
  // that is down and log a string of ERR_CONNECTION_REFUSED lines. Those are the suite's
  // doing, not the app's, and they made this test fail in a full run while passing twice
  // standalone. The bug this guards is a ReferenceError thrown from a cleanup function, so
  // the filter keeps every exception and every error the app itself raises, and drops only
  // "could not reach 127.0.0.1:7432".
  const CONNECTIVITY_NOISE = /ERR_CONNECTION_REFUSED|Failed to load resource|WebSocket connection to/i;
  window.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  window.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (CONNECTIVITY_NOISE.test(text)) return;
    errors.push(`console: ${text}`);
  });

  try {
    await ready(window);

    for (let cycle = 1; cycle <= 4; cycle++) {
      await new SettingsPanel(window).openForTest(); // B14/B16: see SettingsPanel.openForTest
      await expect(window.locator('#settings-panel'), `Settings should open on cycle ${cycle}`).toBeVisible({
        timeout: 15_000,
      });
      await window.waitForTimeout(800);
      await window.locator('#settings-close').click();
      await expect(window.locator('#settings-panel'), `Settings should close on cycle ${cycle}`).toBeHidden({
        timeout: 15_000,
      });
      await window.waitForTimeout(500);
    }

    testInfo.annotations.push({
      type: 'measured',
      description: `4 open/close cycles, ${errors.length} renderer error(s)`,
    });
    expect(errors, `Settings raised errors across four cycles:\n${errors.join('\n')}`).toEqual([]);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The visible consequence the ReferenceError would have had: routing is built when Settings
 * opens, so if the teardown threw, the second open would leave the per-task selectors empty
 * or stale. Checking the FOURTH open is what makes this a regression test rather than a
 * re-run of the first-open path everything else already covers.
 */
test('per-task model routing is still populated on the fourth open of Settings', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    const optionCounts: number[] = [];
    for (let cycle = 1; cycle <= 4; cycle++) {
      const settings = new SettingsPanel(window);
      await settings.openForTest(); // B14/B16: see SettingsPanel.openForTest
      await expect(window.locator('#settings-panel')).toBeVisible({ timeout: 15_000 });
      // 0.0.1-alpha made the sections collapsible and remembers which were closed, so a
      // collapsed Model routing section genuinely hides its selectors -- see
      // SettingsPanel.expandSection.
      await settings.expandSection('Model routing');
      await window.locator('#model-routing-body').scrollIntoViewIfNeeded();

      // The routing section is built after the panel paints, and how long that takes varies
      // with whether the backend is already warm. A fixed wait passed this file standalone
      // and failed it as the second test in the same run, which is a flaky test rather than
      // a finding -- wait for the selectors themselves.
      const selects = window.locator('#model-routing-body select');
      await expect(
        selects.first(),
        `routing should expose its per-task selectors on cycle ${cycle}`
      ).toBeAttached({ timeout: 30_000 });
      // Let the options finish populating before counting them.
      await expect
        .poll(async () => selects.first().locator('option').count(), { timeout: 30_000 })
        .toBeGreaterThan(0);
      optionCounts.push(await selects.first().locator('option').count());

      await window.locator('#settings-close').click();
      await expect(window.locator('#settings-panel')).toBeHidden({ timeout: 15_000 });
      await window.waitForTimeout(500);
    }

    testInfo.annotations.push({
      type: 'measured',
      description: `options in the first routing selector per cycle: ${optionCounts.join(', ')}`,
    });
    expect(
      optionCounts[3],
      `the fourth open offered ${optionCounts[3]} options against ${optionCounts[0]} on the first - routing must not degrade as Settings is reopened`
    ).toBe(optionCounts[0]);
  } finally {
    await closeCatalaseWithin(app);
  }
});
