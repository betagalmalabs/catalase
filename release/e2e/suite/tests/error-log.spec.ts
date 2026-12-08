import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * Persistent error log — new in 0.0.4 (main/errorLog.js).
 *
 * Exists because in 0.0.1 a user hitting a bug had no way to report it beyond
 * screenshotting a toast: errors went to the UI and the devtools console, both of which
 * vanish when the app closes. 0.0.4 writes them to
 * `%APPDATA%/Catalase/catalase-errors.log`, stamps an app/OS/version header once per
 * launch, and rotates at 2MB. It is explicitly local-only — nothing is uploaded — so
 * these tests also serve as a guard that it stays that way in shape (a plain local file
 * the user can read and delete).
 *
 * Testing this black-box is only possible because the log path is exposed to the renderer
 * via `window.catalase.errorLog.path()`.
 */

async function logPath(window: import('@playwright/test').Page): Promise<string> {
  return window.evaluate(() => (window as unknown as { catalase: any }).catalase.errorLog.path());
}

test('each launch stamps a self-describing session header into the error log', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    const file = await logPath(window);
    expect(file, 'the error log should live in the app userData dir').toMatch(/catalase-errors\.log$/i);

    await expect
      .poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''), {
        message: 'a SESSION_START header should be written on launch',
        timeout: 20_000,
      })
      .toMatch(/main\/SESSION_START/);

    const contents = fs.readFileSync(file, 'utf-8');
    // The point of the header is that a log excerpt is self-describing when a user
    // attaches it to a bug report — version and platform must actually be in there.
    const lastHeader = contents.split('\n').filter((l) => l.includes('SESSION_START')).pop() ?? '';
    const headerBlock = contents.slice(contents.lastIndexOf(lastHeader));
    expect(headerBlock).toMatch(/Catalase \d+\.\d+\.\d+/);
    expect(headerBlock).toMatch(/Electron \d+/);
    expect(headerBlock).toMatch(/win32/);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('an uncaught renderer error is recorded to the log with its stack', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const file = await logPath(window);
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';

    const marker = `catalase-e2e-probe-${Date.now()}`;
    // Thrown from a timeout so it escapes to window.onerror as a genuine uncaught error,
    // rather than being returned as a rejected evaluate() promise.
    await window.evaluate((m) => {
      setTimeout(() => {
        throw new Error(m);
      }, 0);
    }, marker);

    await expect
      .poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''), {
        message: 'an uncaught renderer error should be appended to the error log',
        timeout: 20_000,
      })
      .toContain(marker);

    const added = fs.readFileSync(file, 'utf-8').slice(before.length);
    expect(added, 'the entry should be attributed to the renderer').toMatch(/renderer\//);
    // A message with no stack is close to useless in a bug report.
    expect(added, 'the entry should carry stack/detail context').toMatch(/at |Error/);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('errorLog.read() returns the log contents to the renderer', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const file = await logPath(window);
    await expect
      .poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''), { timeout: 20_000 })
      .toMatch(/SESSION_START/);

    const result = await window.evaluate(() =>
      (window as unknown as { catalase: any }).catalase.errorLog.read()
    );
    expect(result.ok).toBe(true);
    expect(result.contents).toContain('SESSION_START');
    // What read() returns must actually match the file a user would open and attach.
    expect(result.contents).toBe(fs.readFileSync(file, 'utf-8'));
  } finally {
    await closeCatalaseWithin(app);
  }
});
