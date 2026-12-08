import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { meiDirs, stopBackendGracefully } from '../fixtures/backend';
import { CONNECTED_TEXT, RESTART_ADVICE_TEXT } from '../fixtures/status';

/**
 * Backend readiness — 1.0.24's single readiness signal, first delivered here in 1.0.26.
 *
 * 1.0.24's claim is that the app no longer looks broken while the backend is starting:
 * "the chat status shows '⏳ Starting the AI backend…' during a normal start and reserves
 * 'gone quiet — try restarting' for genuine failure".
 *
 * That second half is the part worth guarding. The bug being fixed was not "the backend is
 * slow" — it was the app telling the user to RESTART an app that was seconds away from
 * working. A regression here is invisible to any test that only waits for Connected,
 * because the app does eventually connect either way; the damage is done by what it said
 * while it was getting there.
 *
 * `window.catalase.backend.getState()` and the `backend:state-changed` event are real
 * preload APIs (main/preload.js), so readiness is readable directly instead of being
 * inferred from the status line.
 *
 * TIMING NOTE. These tests deliberately do NOT assert an upper bound on the cold start.
 * A fixed timeout is exactly the mistake 1.0.24 was fixing — the app's own former 15s
 * budget against a ~37s real start — and a test that hardcodes a number is one that will
 * fail on a slower disk or during an AV scan without anything being wrong.
 */

const STARTUP_TIMEOUT_MS = 180_000;

// Every test here deliberately starts from a stopped backend, and the second one does it
// twice in a row, so the per-test budget has to cover two full cold starts (403MB each on
// 1.0.26, 149MB on 1.0.27 — the budget is kept at the 1.0.26 worst case deliberately).
test.describe.configure({ timeout: 600_000 });

interface BackendState {
  state: 'starting' | 'ready' | 'failed';
  reason: string;
  detail: string;
  mode: string;
}

async function backendState(window: Page): Promise<BackendState> {
  return window.evaluate(() => (window as unknown as { catalase: { backend: { getState: () => Promise<BackendState> } } }).catalase.backend.getState());
}

test('a cold start reaches ready, and never advises restarting on the way', async () => {
  // A genuinely cold start: ask any existing backend to exit first, the way the app does.
  await stopBackendGracefully();

  const statusesSeen: string[] = [];
  const startedAt = Date.now();
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();

    // Sample the status line while the backend comes up, so the assertion is about what the
    // user was actually shown rather than only the end state.
    const sampler = setInterval(() => {
      void window
        .locator('#chat-status')
        .innerText({ timeout: 1_000 })
        .then((text) => {
          const trimmed = (text ?? '').trim();
          if (trimmed && statusesSeen[statusesSeen.length - 1] !== trimmed) {
            statusesSeen.push(trimmed);
          }
        })
        .catch(() => {
          // The window can be mid-navigation; a missed sample is not a failure.
        });
    }, 500);

    try {
      await expect
        .poll(async () => (await backendState(window)).state, {
          message: 'the backend should report ready on a normal cold start',
          timeout: STARTUP_TIMEOUT_MS,
        })
        .toBe('ready');
    } finally {
      clearInterval(sampler);
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(`[cold start] ready after ${(elapsedMs / 1000).toFixed(1)}s`);
    console.log(`[cold start] status line showed: ${statusesSeen.join(' -> ')}`);

    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: 60_000 });

    // The actual 1.0.24 contract: a successful start must never have told the user to
    // restart. `statusesSeen` is every distinct status the user could have read.
    const advisedRestart = statusesSeen.filter((s) => RESTART_ADVICE_TEXT.test(s));
    expect(
      advisedRestart,
      `a cold start that succeeded in ${(elapsedMs / 1000).toFixed(1)}s should never have ` +
        `advised restarting, but the status line showed: ${advisedRestart.join(' | ')}`
    ).toEqual([]);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The backend ships as a PyInstaller ONEFILE executable, which unpacks its whole payload
 * into a fresh `_MEI<random>` directory on startup and deletes it on a clean exit. As of the
 * 2026-10-24 15:51 build that directory lives under `<userData>/backend-tmp` rather than the
 * shared %TEMP%; fixtures/backend.ts watches both roots.
 * In 1.0.26 that payload was 403MB (up from 149MB in 1.0.22); 1.0.27 reverts it to 149MB,
 * which this suite measures as 265.6MB extracted per launch instead of 910MB, and 26.0s then
 * 23.6s to backend-ready instead of 41.9s. The per-launch behaviour itself is unchanged,
 * which is the point of the test below.
 *
 * This test is about WHEN that cost is paid, because the delivered release notes say only
 * that "First launch after installing can take up to a minute while the AI backend
 * unpacks". A fresh extraction directory appearing on a second, later launch is the
 * observable proof that the unpack is per-launch rather than per-install.
 *
 * Asserting on a NEW directory rather than on elapsed time is deliberate: the OS file cache
 * legitimately makes a second launch quicker, so a timing comparison would be measuring the
 * cache. Whether the bytes are re-extracted at all is not cache-dependent.
 */
test('every launch re-extracts the backend payload, not only the first', async () => {
  await stopBackendGracefully();

  // Takes an ABSOLUTE path: meiDirs() returns absolute paths now that the backend extracts
  // into its own private directory rather than the shared %TEMP% (see fixtures/backend.ts).
  const dirSizeMb = (root: string): number => {
    let total = 0;
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // being written or removed underneath us
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          try {
            total += fs.statSync(full).size;
          } catch {
            /* vanished mid-scan */
          }
        }
      }
    };
    walk(root);
    return total / 1_048_576;
  };

  const before = new Set(meiDirs());

  // --- launch 1 ---
  const first = await launchCatalase();
  let firstDirs: string[] = [];
  try {
    await new OnboardingModal(first.window).dismissIfPresent();
    await expect
      .poll(async () => (await backendState(first.window)).state, { timeout: STARTUP_TIMEOUT_MS })
      .toBe('ready');
    firstDirs = meiDirs().filter((d) => !before.has(d));
    const firstMb = firstDirs.length ? dirSizeMb(firstDirs[0]) : 0;
    console.log(`[unpack] launch 1 created ${firstDirs.length} dir(s), ${firstMb.toFixed(0)}MB`);
  } finally {
    await closeCatalaseWithin(first.app);
  }
  await stopBackendGracefully();

  // --- launch 2, same install, nothing reinstalled in between ---
  const afterFirst = new Set(meiDirs());
  const second = await launchCatalase();
  try {
    await new OnboardingModal(second.window).dismissIfPresent();
    await expect
      .poll(async () => (await backendState(second.window)).state, { timeout: STARTUP_TIMEOUT_MS })
      .toBe('ready');
    const secondDirs = meiDirs().filter((d) => !afterFirst.has(d));
    const secondMb = secondDirs.length ? dirSizeMb(secondDirs[0]) : 0;
    console.log(`[unpack] launch 2 created ${secondDirs.length} dir(s), ${secondMb.toFixed(0)}MB`);

    expect(
      secondDirs.length,
      'the second launch of an already-installed build should have re-extracted the ' +
        'PyInstaller payload into a new _MEI directory; the release notes describe this ' +
        'unpack cost as belonging to the FIRST launch after installing'
    ).toBeGreaterThan(0);
  } finally {
    await closeCatalaseWithin(second.app);
  }

  // Not a leak check — backend-lifecycle.spec.ts owns that — but a clean quit should have
  // taken its own extraction with it, so record whether it did.
  const stranded = meiDirs().filter((d) => !before.has(d));
  console.log(`[unpack] stranded after both launches: ${stranded.length}`);
});
