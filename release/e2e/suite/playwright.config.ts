import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  // tests/discover-*.spec.ts only dump the DOM and backend traffic into artifacts/ so selectors
  // can be written; they assert nothing, so a CI run (CI is set by GitHub Actions) skips them.
  testIgnore: process.env.CI ? /discover-.*\.spec\.ts$/ : undefined,
  globalSetup: './global-setup.ts',
  // Sweeps backend temp dirs this run stranded - see global-teardown.ts. Without it a
  // full run can fill the disk, which fails the run for reasons unrelated to the app.
  globalTeardown: './global-teardown.ts',
  timeout: 60_000,
  fullyParallel: false, // Electron app instances shouldn't overlap within a file...
  // ...but `fullyParallel: false` alone doesn't stop different FILES running
  // concurrently in separate workers. Found by evidence (documents/Findings.md,
  // "intermittent app.close() teardown hang"): a run with the default 2 workers hit two
  // separate 60s+ teardown/timeout failures on different tests, consistent with real
  // Electron instances contending for resources on launch/close. Force full
  // serialization instead - this suite launches heavyweight real app instances, so
  // cross-file parallelism buys speed at the cost of exactly this kind of flakiness.
  workers: 1,
  retries: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
});
