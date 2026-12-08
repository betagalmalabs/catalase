import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { AgentActivityPanel } from '../page-objects/AgentActivityPanel';

/**
 * Agent Activity dashboard — the left-panel list of scheduled / running / completed jobs.
 *
 * This file used to contain a single `@slow` test that waited up to 34 real minutes for a
 * periodic VCM snapshot, because in 0.0.1 the 30-minute timer was the only observable
 * trigger. 0.0.4 added `POST /vcm/snapshot` and an on-close trigger, so that test has been
 * replaced outright by `tests/vcm-snapshot.spec.ts` (three tests, well under a minute, and
 * they run in CI). The `@slow` tag no longer exists anywhere in the suite.
 *
 * SCOPE NOTE — why there is no "a completed job appears in the completed list" test here:
 * the dashboard is populated by the RENDERER, which registers a job before calling the
 * backend and marks it complete afterwards. Driving `POST /vcm/snapshot` directly (the
 * only on-demand trigger that exists) bypasses that bookkeeping entirely, so it produces
 * no dashboard entry — confirmed by probing: after a successful REST snapshot the
 * completed list is still empty. The renderer-side triggers are a 30-minute timer, a chat
 * "remember" and app close, none of which can be driven cheaply from a test without real
 * model calls. Covering the completed/running lists therefore belongs with the `@live-ai`
 * set; asserting it here would only have produced a test that passes for the wrong reason.
 */

test('the VCM Snapshot job is scheduled and shown in the Agent Activity panel', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const activity = new AgentActivityPanel(window);

    await expect(activity.vcmSnapshotItem).toBeVisible({ timeout: 30_000 });
    // The renderer schedules it as "Periodic snapshot" due 30 minutes out
    // (`bZ = 30 * 60 * 1e3`) and re-schedules after each fire.
    await expect(window.locator('#activity-list-scheduled')).toContainText(/Periodic snapshot/i);
    await expect(window.locator('#activity-list-scheduled')).toContainText(/VCM Snapshot/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('the dashboard exposes scheduled, running and completed lists', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#activity-dashboard-host')).toBeVisible({ timeout: 30_000 });

    // All three buckets must exist even when empty — the renderer appends into them by id,
    // so a missing one means jobs silently vanish rather than showing up somewhere else.
    for (const id of ['#activity-list-scheduled', '#activity-list-running', '#activity-list-completed']) {
      await expect(window.locator(id), `${id} should exist`).toBeAttached();
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});
