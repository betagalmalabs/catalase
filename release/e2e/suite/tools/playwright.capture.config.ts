import { defineConfig } from '@playwright/test';

/**
 * A separate config for the screenshot tooling, so these never join a test run.
 *
 * The captures drive the app the same way the suite does (same fixtures, same installed
 * binary), but they are not tests: they assert nothing and they exist to regenerate the
 * images under each release's `html/img/` folder when the UI changes. Keeping them under
 * their own `testDir` means `npm test`, `test:ci` and `test:known-bugs` never pick them up, so no
 * grep-invert tag has to be maintained for them.
 *
 * Run with:  npx playwright test -c tools/playwright.capture.config.ts
 */
export default defineConfig({
  testDir: '.',
  // Both hooks still apply: global-setup prepares the shared backend and backs up the
  // tester's preferences, global-teardown restores them and sweeps leaked temp dirs. A
  // capture run touches the same real profile a test run does, so it needs the same care.
  globalSetup: '../global-setup.ts',
  globalTeardown: '../global-teardown.ts',
  timeout: 900_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
});
