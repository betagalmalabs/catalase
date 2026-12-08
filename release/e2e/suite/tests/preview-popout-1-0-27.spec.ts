import { test, expect, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * "Pop-out to your real browser" — new in 1.0.27. A ⧉ button in the Browser preview toolbar
 * hands the current page to the OS default browser, for the devtools and extensions the
 * sandboxed in-app preview does not have.
 *
 * WHY shell.openExternal IS STUBBED. Not to make the test pass — the real call works — but
 * because letting it through would open a browser window on the machine running the suite,
 * on every run, with no way to close it from here. Stubbing it in the main process is also
 * the only way to see WHICH url the app handed over, which is the actual claim: a test that
 * merely clicked the button and asserted no crash would pass just as well on a button that
 * popped out `about:blank`.
 *
 * The stub records calls and reports them back, so the assertion is on the real argument
 * that the real handler received.
 */

test.describe.configure({ timeout: 240_000 });

let workspace: string;

test.beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-popout-'));
  fs.writeFileSync(
    path.join(workspace, 'index.html'),
    '<!doctype html><title>Popout fixture</title><h1>Popout fixture page</h1>\n',
    'utf-8'
  );
});

test.afterAll(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    /* %TEMP% gets reclaimed by the OS */
  }
});

/**
 * Replaces shell.openExternal with a recorder.
 *
 * Mutates a property on the `shell` object rather than rebinding a module: main.js holds the
 * same object reference it destructured at load time, so the patch is visible to the
 * already-registered `shell:openExternal` handler. Same technique and same reasoning as
 * stubOpenFolderDialog in fixtures/electron-app.ts.
 */
async function stubOpenExternal(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const calls: string[] = [];
    (globalThis as Record<string, unknown>).__catalaseExternalCalls = calls;
    shell.openExternal = (async (url: string) => {
      calls.push(url);
    }) as typeof shell.openExternal;
  });
}

async function externalCalls(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () => ((globalThis as Record<string, unknown>).__catalaseExternalCalls as string[]) ?? []
  );
}

test('the Browser preview offers a pop-out that hands the live preview URL to the OS browser', async ({}, testInfo) => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await stubOpenExternal(app);

    await window.locator('#open-browser-tab-btn').click({ timeout: 90_000 });

    const popout = window.locator('#preview-popout');
    await expect(popout, 'the pop-out button belongs to the Browser preview toolbar').toBeVisible({
      timeout: 60_000,
    });

    // The preview server picks an ephemeral port, so wait for the URL box to hold a real
    // address rather than asserting on a fixed one.
    await expect
      .poll(() => window.locator('#preview-url').inputValue(), { timeout: 90_000 })
      .toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    const shownUrl = await window.locator('#preview-url').inputValue();

    expect(await externalCalls(app), 'nothing should be popped out before the click').toEqual([]);

    await popout.click();

    await expect
      .poll(() => externalCalls(app), { timeout: 20_000 })
      .toEqual([shownUrl]);

    testInfo.annotations.push({
      type: 'measured',
      description: `preview URL ${shownUrl} handed to shell.openExternal exactly once`,
    });

    // The in-app tab must stay put: this is a pop-OUT, not a hand-off.
    await expect(window.locator('#preview-host')).toBeVisible();
    await expect(window.locator('.editor-tab').filter({ hasText: /browser/i })).toHaveCount(1);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The main process deliberately refuses anything that is not http(s), and says why in its
 * own comment: `shell.openExternal` on an unvalidated URL is a handoff vector for crafted
 * custom-protocol URLs. Worth a guard of its own, because the renderer sends whatever is in
 * the URL box — including whatever a user typed there.
 */
test('pop-out refuses a non-http scheme rather than handing it to the OS', async ({}, testInfo) => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await stubOpenExternal(app);
    await window.locator('#open-browser-tab-btn').click({ timeout: 90_000 });
    await expect(window.locator('#preview-popout')).toBeVisible({ timeout: 60_000 });

    const refused = await window.evaluate(async () => {
      const results: Array<{ url: string; result: unknown }> = [];
      for (const url of [
        'file:///C:/Windows/System32/calc.exe',
        'javascript:alert(1)',
        'ms-settings:privacy',
      ]) {
        results.push({ url, result: await window.catalase.openExternal(url) });
      }
      return results;
    });

    testInfo.annotations.push({
      type: 'measured',
      description: JSON.stringify(refused),
    });

    for (const { url, result } of refused) {
      expect(result, `${url} should be refused with an error, not opened`).toMatchObject({
        error: expect.stringContaining('http'),
      });
    }
    expect(
      await externalCalls(app),
      'no non-http URL should have reached shell.openExternal'
    ).toEqual([]);
  } finally {
    await closeCatalaseWithin(app);
  }
});
