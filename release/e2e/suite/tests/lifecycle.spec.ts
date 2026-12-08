import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { startHealthyOrphanBackend, stopBackendGracefully } from '../fixtures/backend';
import { ChatPanel } from '../page-objects/ChatPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * App launch timing.
 *
 * The ai-backend process lifecycle tests that used to live here moved to
 * `backend-lifecycle.spec.ts` when 0.0.4 made the app own that process.
 *
 * IMPORTANT 0.0.4 CHANGE — launch time is now bimodal, and the old single 20s ceiling
 * hid that. `main/main.js` does:
 *
 *     await startBundledBackend();   // waits for GET /health, up to 15s
 *     createWindow();
 *
 * so when the backend has to be spawned, NO WINDOW EXISTS AT ALL until it answers
 * /health. When a healthy backend is already up, `reclaimStalePort()` returns 'reuse'
 * almost immediately and the window appears right away. Measured on this machine
 * (2026-09-09):
 *
 *     backend reused  ->  ~4.1s to interactive
 *     backend spawned -> ~20.1s to interactive
 *
 * The 0.0.1 baseline (4.4s-19s, ceiling 20s) was measured without knowing this
 * distinction, which is why it looked so noisy. These two tests replace it, so a
 * regression in either path is attributable instead of averaged away.
 */

async function measureLaunchToInteractive(): Promise<{ elapsedMs: number; close: () => Promise<void> }> {
  const start = Date.now();
  const { app, window } = await launchCatalase();
  await new OnboardingModal(window).dismissIfPresent();
  await expect(new ChatPanel(window).askInput).toBeVisible({ timeout: 40_000 });
  return {
    elapsedMs: Date.now() - start,
    close: async () => {
      await closeCatalaseWithin(app);
    },
  };
}

test('warm launch (backend already healthy) reaches an interactive state quickly', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await stopBackendGracefully();
  expect(await startHealthyOrphanBackend(), 'precondition: a healthy backend should be up').toBe(true);

  const { elapsedMs, close } = await measureLaunchToInteractive();
  try {
    console.log(`Warm launch to interactive: ${elapsedMs}ms`);
    await testInfo.attach('warm-launch-ms', { body: String(elapsedMs) });
    // Observed 4.1s on this machine; generous headroom, this is a regression guard
    // against a major slowdown rather than a product SLA.
    expect(elapsedMs, 'warm launch took much longer than the observed baseline').toBeLessThan(15_000);
  } finally {
    await close();
    // Deliberately leave the backend this test started running: a cleared port would push
    // the next test's launch onto the slow, hang-prone spawn path.
  }
});

/**
 * The cold path, where the app must spawn the backend and blocks window creation on its
 * /health check. This is what a user gets on the first launch after a reboot.
 *
 * The ceiling is deliberately set from measurement (20.1s observed) plus headroom rather
 * than from what would be desirable — a tighter number would just fail noisily without
 * telling anyone anything new. The UX concern that there is no window at all for ~20s is
 * recorded in documents/Findings.md as a product observation, not asserted here as a bug.
 */
// Untagged and back in `test:ci` as of 0.1.0: forcing the spawn path no longer forces a
// quit hang, so this app closes on its own and leaves no unsettled `app.close()` to blow
// up worker teardown. Same reasoning as backend-lifecycle.spec.ts.
test('cold launch (backend must be spawned) reaches an interactive state', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await stopBackendGracefully();

  const { elapsedMs, close } = await measureLaunchToInteractive();
  try {
    console.log(`Cold launch to interactive (backend spawned): ${elapsedMs}ms`);
    await testInfo.attach('cold-launch-ms', { body: String(elapsedMs) });
    expect(elapsedMs, 'cold launch took much longer than the observed baseline').toBeLessThan(35_000);
  } finally {
    await close();
    // Leave a healthy backend behind rather than a cleared port. Clearing it would force
    // the NEXT test's launch down the slow spawn path, cascading through the rest of the
    // run (measured on 0.0.4: 12 -> 34 minutes when every launch had to spawn).
    await stopBackendGracefully();
    await startHealthyOrphanBackend();
  }
});
