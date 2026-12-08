import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import {
  backendPids,
  startHealthyOrphanBackend,
  waitForBackendHealthy,
  stopBackendGracefully,
  ensureSharedBackend,
} from '../fixtures/backend';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { CONNECTED_TEXT, CONNECT_TIMEOUT_MS } from '../fixtures/status';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');
const SNAPSHOT_DIR = path.join(FIXTURE_FOLDER, '.catalase', 'context');

/**
 * VCM Snapshot — rewritten for 0.0.4 (replaces the ~34-minute @slow polling test).
 *
 * In 0.0.1 the only observable trigger was a 30-minute timer with no on-demand control
 * anywhere in the UI or Settings, so the only honest test was to wait it out
 * (documents/Findings.md, "VCM Snapshot: no on-demand trigger"). It passed after 13.7 real
 * minutes, and the mismatch with the panel's "in 30m" label was never explained.
 *
 * 0.0.4 makes this cheap and deterministic. The renderer now snapshots on THREE triggers:
 *   1. `setInterval(30 min)`        -> reason "periodic"   (the 0.0.1 behaviour)
 *   2. chat "remember"              -> reason "remember"
 *   3. `beforeunload` on app close  -> reason "on-close"
 * all funnelling into `POST /vcm/snapshot {root}`, which is directly callable. That also
 * retroactively explains the 0.0.1 13.7-minute observation: the snapshot never had to come
 * from the timer, so the "in 30m" label was not actually contradicted.
 *
 * TWO BACKEND BEHAVIOURS THESE TESTS DEPEND ON, both established by direct probing rather
 * than assumption (an earlier version of this file got both wrong and was order-dependent
 * as a result):
 *
 *   - A snapshot requires the workspace to be INDEXED first. Posting for a root the
 *     backend has not indexed returns `400 NOT_INDEXED` ("This workspace hasn't been
 *     indexed yet. / Open the folder again to trigger indexing."). Indexing is kicked off
 *     by `POST /repo-map/build {root}` (which folder-open also calls), so every test here
 *     drives that explicitly rather than assuming a previous test left the root indexed.
 *   - Snapshot files are named by DATE (`snapshot_YYYYMMDD.{png,json,txt}`), so repeat
 *     snapshots on the same day OVERWRITE rather than accumulate. Assert on existence,
 *     never on a growing file count.
 */

// The on-close tests below deliberately stop the backend. Restore the shared one afterwards
// so later specs don't all run cold (see ensureSharedBackend).
test.afterAll(async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await ensureSharedBackend();
});

function snapshotFiles(): string[] {
  if (!fs.existsSync(SNAPSHOT_DIR)) return [];
  return fs.readdirSync(SNAPSHOT_DIR).filter((f) => f.startsWith('snapshot_'));
}

async function postSnapshot(window: Page, root: unknown) {
  return window.evaluate(async (r) => {
    const res = await fetch('http://127.0.0.1:7432/vcm/snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(typeof r === 'string' ? { root: r } : (r as object)),
    });
    return { status: res.status, body: await res.json() };
  }, root);
}

async function openFixture(app: Awaited<ReturnType<typeof launchCatalase>>['app'], window: Page) {
  await new OnboardingModal(window).dismissIfPresent();
  // 60s: the owned-backend test below launches cold, and a 1.0.0 cold start (26-31s) outlasts
  // the app's own 15s wait. At 30s that test's first attempt timed out here, before reaching
  // the assertion it exists for.
  await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: CONNECT_TIMEOUT_MS });
  const workspace = new WorkspacePanel(window);
  await stubOpenFolderDialog(app, FIXTURE_FOLDER);
  await workspace.openFolder();
  await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 15_000 });
}

/**
 * Makes sure the backend will accept a snapshot for this root, i.e. that the workspace is
 * indexed. Polling the snapshot endpoint is the only readiness signal exposed, and it
 * writes a snapshot as a side effect, so callers needing a clean slate should clear
 * SNAPSHOT_DIR afterwards.
 *
 * Drives indexing explicitly via `POST /repo-map/build {root}` — the same call the renderer
 * makes on folder-open — rather than opening the folder in the UI and hoping.
 *
 * Relying on folder-open alone was measurably unreliable: these tests passed in isolation
 * and then failed for 120s straight in a full-suite run, and the fixture's
 * `.catalase/repomap.db` had not been written for days, so folder-open was not
 * consistently producing an index at all. Calling the build endpoint makes the
 * precondition explicit and order-independent, and it is still black-box — the same HTTP
 * request the app itself issues.
 */
async function ensureIndexed(window: Page): Promise<void> {
  const build = await window.evaluate(async (root) => {
    const res = await fetch('http://127.0.0.1:7432/repo-map/build', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root }),
    });
    return { status: res.status, body: await res.json() };
  }, FIXTURE_FOLDER);
  expect(
    build.status,
    `POST /repo-map/build failed: ${JSON.stringify(build.body)}`
  ).toBe(200);

  // The index is written as part of that call, so the snapshot endpoint should accept the
  // root immediately afterwards; poll briefly rather than assuming it is synchronous.
  await expect
    .poll(async () => (await postSnapshot(window, FIXTURE_FOLDER)).status, {
      message: 'workspace should be snapshot-able once repo-map has built its index',
      timeout: 60_000,
      intervals: [1000],
    })
    .toBe(200);
}

test('POST /vcm/snapshot rejects a root the backend has not indexed', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  // An endpoint contract test, not a launch test: don't let a cold backend decide the
  // result. In a full 1.0.0 run this test failed four launches running on "connected",
  // because an earlier spec had left no backend and a cold start outran the wait.
  await ensureSharedBackend();
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: CONNECT_TIMEOUT_MS });

    const unknownRoot = await postSnapshot(window, 'C:/definitely/not/a/real/workspace');
    expect(unknownRoot.status).toBe(400);
    expect(unknownRoot.body).toMatchObject({ error: { code: 'NOT_INDEXED' } });
    // The error carries a hint, which is what makes it actionable in the UI.
    expect((unknownRoot.body as any).error.hint).toBeTruthy();

    const noRoot = await postSnapshot(window, {});
    expect(noRoot.status).toBe(400);
    expect(noRoot.body).toMatchObject({ error: { code: 'BAD_REQUEST' } });
  } finally {
    await closeCatalaseWithin(app);
  }
});

// Generous timeout: ensureIndexed() drives a real repo-map build and then polls for the
// snapshot endpoint to accept the root, which can exceed the config's 60s default.
test('POST /vcm/snapshot writes a snapshot for an indexed workspace', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await ensureSharedBackend(); // see the test above
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });

  const { app, window } = await launchCatalase();
  try {
    await openFixture(app, window);
    await ensureIndexed(window);

    const result = await postSnapshot(window, FIXTURE_FOLDER);
    expect(result.status).toBe(200);

    const body = result.body as { file_count: number; png: string; json: string; txt: string };
    // The renderer reports completions as `${file_count} files` in the Agent Activity
    // dashboard, and the three paths are the snapshot artefacts themselves — both are
    // contract, not incidental.
    expect(typeof body.file_count).toBe('number');
    for (const key of ['png', 'json', 'txt'] as const) {
      expect(body[key], `response should name the ${key} artefact`).toBeTruthy();
      expect(fs.existsSync(body[key]), `${key} artefact should exist on disk`).toBe(true);
    }

    expect(snapshotFiles().length).toBeGreaterThan(0);

    // 1.0.0 feature B: the snapshot becomes cross-session memory. On Resume the renderer
    // calls GET /vcm/restore-prompt and hands BOTH fields to the chat
    // (injectRestorePrompt(text_fallback_prompt, png_data_url)): the image for vision
    // models, the text for everything else. The release notes say the backend "returns it
    // as a base64 data URL ready for a vision model", so that is the contract pinned here.
    const restore = await window.evaluate(async (root) => {
      const res = await fetch(`http://127.0.0.1:7432/vcm/restore-prompt?root=${encodeURIComponent(root)}`);
      return { status: res.status, body: await res.json() };
    }, FIXTURE_FOLDER);
    expect(restore.status, JSON.stringify(restore.body).slice(0, 300)).toBe(200);
    expect(typeof restore.body.text_fallback_prompt).toBe('string');
    expect(restore.body.text_fallback_prompt.length).toBeGreaterThan(0);
    expect(restore.body.png_data_url).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]/);
    // A real PNG, not just the right prefix: decode and check the signature bytes.
    const png = Buffer.from(restore.body.png_data_url.split(',')[1], 'base64');
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * FIXED IN 1.0.9, kept as a regression test. This one took three attempts to get right, so
 * the history is worth keeping.
 *
 * 1.0.9 stopped waiting for a signal the renderer could not send yet: before-quit now PUSHES
 * a `vcm:take-snapshot-now` request to the renderer while its window is still fully alive,
 * and waits (up to 2,500ms) for the `vcm:snapshot-done` reply. The source cites a timing
 * trace showing beforeunload firing ~4.6s after quit was requested -- long after the old
 * grace window had expired -- which matches what this suite measured independently as a
 * ~2.5s stall on every quit.
 *
 * PREVIOUS ATTEMPTS, for context:
 *
 * 1.0.5 added a 2,500ms "snapshot grace window" to main.js: before-quit now waits for a
 * `vcm:snapshot-done` IPC message from the renderer before tearing the backend down. The
 * guard still fails, and the timing says why -- the signal never arrives inside the window:
 *
 *   - the renderer only sends it from `beforeunload`, which Electron fires while the window
 *     is being destroyed, i.e. AFTER before-quit has finished waiting and allowed the quit;
 *   - so the window always runs to its full timeout. A reuse-backend quit took ~0.3-0.7s on
 *     1.0.0 and takes ~2.9s on 1.0.5 across six measurements, a difference that matches
 *     VCM_SNAPSHOT_GRACE_MS almost exactly.
 *
 * Net effect: the snapshot is still lost when the app owns its backend, and every quit is
 * now ~2.5s slower. A fix has to make the renderer take (or at least start) the snapshot
 * while the window is still alive -- before-quit can ask it to, rather than waiting for a
 * signal the renderer cannot send yet -- or take the snapshot in the main process.
 *
 * ORIGINAL FINDING (0.1.0):
 * REGRESSION INTRODUCED BY 0.1.0's BACKEND-SHUTDOWN FIX — the on-close VCM snapshot is
 * silently lost whenever the app owns its backend, which is the normal case for a user.
 *
 * This test passed on 0.0.4 and fails on 0.1.0. The cause is an ordering problem created
 * by the fix for the 0.0.4 quit hang, and it was isolated by controlled experiment rather
 * than inferred:
 *
 *   1. `beforeunload` still fires on quit. Proven directly: a handler injected at runtime
 *      wrote localStorage markers that were still there after relaunch (beforeunload,
 *      pagehide and unload all recorded).
 *   2. The snapshot endpoint still works at quit time. `POST /vcm/snapshot` returned 200
 *      immediately before the quit in the same session.
 *   3. With a backend the app did NOT start (pre-started externally, so the app REUSES it
 *      and `stopBundledBackend()` has nothing to stop), the app's OWN on-close handler
 *      writes all three artefacts: snapshot_YYYYMMDD.{json,png,txt}. Confirmed twice.
 *   4. With a backend the app DID start, the same handler writes nothing.
 *
 * The difference between 3 and 4 is solely whether the backend is still alive when the
 * renderer's `beforeunload` runs. 0.1.0's `before-quit` cancels the quit, awaits
 * `stopBundledBackend()` (which POSTs /shutdown and then tree-kills), and only then
 * re-quits — so by the time the renderer is torn down and fires `beforeunload`, the
 * backend it wants to POST to is already gone.
 *
 * Why 0.0.4 passed: its `stopBundledBackend()` killed only the PyInstaller bootloader and
 * the real server survived (that WAS bug #1), so the on-close POST always had a live
 * backend to reach. The old bug was masking this ordering flaw.
 *
 * A second, independent weakness is worth fixing at the same time: the renderer's on-close
 * POST is a plain `fetch()` with no `keepalive`, so it is a request started by a document
 * that is being destroyed. It survives today only because the shutdown is slow enough.
 *
 * EXPECTED TO FAIL until teardown stops the backend AFTER the renderer has flushed its
 * on-close work (or the snapshot is taken in the main process, which is not racing its own
 * teardown).
 */
test('closing an app that owns its backend still writes an on-close snapshot', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  expect(backendPids(), 'precondition: the app must start its own backend').toEqual([]);

  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });

  const { app, window } = await launchCatalase();
  await openFixture(app, window);
  await ensureIndexed(window);
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  expect(snapshotFiles(), 'precondition: no snapshot before close').toEqual([]);

  const { outcome } = await closeCatalaseWithin(app);
  expect(outcome, 'precondition: the app should close on its own on 0.1.0').toBe('closed');

  await expect
    .poll(() => snapshotFiles().length, {
      message:
        'closing the app should have triggered an on-close VCM snapshot; on 0.1.0 the backend ' +
        'is already shut down by the time the renderer fires beforeunload',
      timeout: 30_000,
      intervals: [500],
    })
    .toBeGreaterThan(0);
});

/**
 * FIXED IN 1.0.10, kept as a regression test -- the FIRST on-close snapshot for a project used
 * to be lost, because the grace window was shorter than the operation it waited for.
 *
 * 1.0.10 raised VCM_SNAPSHOT_GRACE_MS from 2,500ms to 6,000ms and pre-warms matplotlib in the
 * backend at startup. This test passes 4 of 4 runs.
 *
 * WHAT THE NUMBERS SAY ON THIS MACHINE, measured 2026-09-23 against a freshly started backend,
 * three rounds (restarting the backend each round so "first" really means first):
 *
 *   first snapshot   4288ms, 4273ms, 4378ms
 *   second snapshot  5695ms, 6486ms, 4373ms
 *
 * The cost did NOT drop to the 0.6-0.7s the release notes report, and a second snapshot is no
 * faster than the first -- on this hardware the ~4-6s is the render itself, not a one-time
 * matplotlib import. What makes the fix hold here is the wider window: 6,000ms against a ~4.3s
 * snapshot leaves about 1.5s of margin, and a snapshot has already been seen at 6,486ms. A
 * larger project could still exceed it, so this test stays pointed at the cold path.
 *
 * ORIGINAL FINDING (1.0.9):
 *
 * 1.0.9 pushes `vcm:take-snapshot-now` to the renderer at quit and waits up to
 * VCM_SNAPSHOT_GRACE_MS (2,500ms) for the reply. But a snapshot POST measured on this small
 * fixture takes 4.5-6.8 seconds (three consecutive calls: 6753ms, 5730ms, 4498ms). It usually
 * survives anyway, because once the window expires the app still asks the backend to shut down
 * gracefully and waits ~3s more, which is often just enough for the write to land.
 *
 * That makes the margin accidental rather than designed:
 *   - the test above takes a snapshot during setup, so its on-close one is WARM: 6 of 7 runs
 *     pass;
 *   - here the on-close snapshot is the project's FIRST, with nothing cached: 3 of 3 failed.
 *
 * For a user that is the first quit after opening a project -- exactly when "session memory"
 * has the most to capture.
 *
 * SUGGESTED FIX: make the wait longer than a real snapshot, or wait for the reply without a
 * fixed cap and bound the whole quit instead. 2,500ms was chosen to stay under aiBackend.js's
 * 3,000ms graceful-exit wait, but the operation it covers takes twice that.
 */
test('the first on-close snapshot for a project is written', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);
  await stopBackendGracefully(); // force the app to own its backend, the affected case

  // Deliberately NO pre-snapshot: the on-close one must be this project's first today.
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });

  const { app, window } = await launchCatalase();
  try {
    await openFixture(app, window);

    // Index it so a snapshot is possible -- but do not take one.
    const build = await window.evaluate(async (root) => {
      const res = await fetch('http://127.0.0.1:7432/repo-map/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ root }),
      });
      return res.status;
    }, FIXTURE_FOLDER);
    expect(build, 'precondition: the workspace should index').toBe(200);
    expect(snapshotFiles(), 'precondition: no snapshot exists yet').toEqual([]);
  } finally {
    const { elapsedMs } = await closeCatalaseWithin(app, 30_000);
    await testInfo.attach('quit-ms', { body: String(elapsedMs), contentType: 'text/plain' });
  }

  await expect
    .poll(() => snapshotFiles().length, {
      message:
        "the project's FIRST on-close snapshot must be written too, not only later ones that " +
        'benefit from a warm cache',
      timeout: 30_000,
      intervals: [500],
    })
    .toBeGreaterThan(0);
});

/**
 * The same feature on the path where it still works: a backend the app did not start.
 *
 * This is the control for the guard above — it is what proves the on-close trigger itself
 * is intact and that the regression is purely about teardown ORDER. If this one ever goes
 * red too, the on-close snapshot is broken outright rather than merely mis-sequenced, and
 * that is a different (worse) bug.
 */
test('closing an app that reuses an existing backend writes an on-close snapshot', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  expect(await startHealthyOrphanBackend(), 'precondition: a healthy backend should be up').toBe(true);
  const orphanPids = backendPids();

  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });

  const { app, window } = await launchCatalase();

  // The app REUSING the backend is the whole premise of this test, and it is not
  // guaranteed: reclaimStalePort() only reuses a backend that answers /health in time, and
  // otherwise kills it and spawns its own. When that happens this test is measuring the
  // bug case, not the control case, and would fail for the wrong reason — which is exactly
  // how it first showed up as flaky. Check it, and skip rather than mis-report.
  const pidsAfterLaunch = backendPids();
  const spawnedItsOwn = pidsAfterLaunch.some((pid) => !orphanPids.includes(pid));
  test.skip(
    spawnedItsOwn,
    'the app spawned its own backend instead of reusing the pre-started one, so the ' +
      'reuse path this test is the control for was never exercised'
  );

  await openFixture(app, window);
  await ensureIndexed(window);
  fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  expect(snapshotFiles(), 'precondition: no snapshot before close').toEqual([]);

  const { outcome } = await closeCatalaseWithin(app);
  expect(outcome).toBe('closed');

  await expect
    .poll(() => snapshotFiles().length, {
      message: 'an app that reuses a backend leaves it running, so the on-close snapshot must land',
      timeout: 30_000,
      intervals: [500],
    })
    .toBeGreaterThan(0);

  // Also record the thing that makes this the control case: the backend outlived the app.
  expect(await waitForBackendHealthy(5_000), 'the reused backend should still be running').toBe(true);

  await stopBackendGracefully();
});

/**
 * 1.0.12's snapshot-race fix, tested by repetition rather than by instrumentation.
 *
 * The reported defect: on a normal quit, two independent paths each started a snapshot --
 * the main process's `vcm:take-snapshot-now` push (1.0.9's fix) and an older `beforeunload`
 * fallback meant only for quits that skip the push. The two writes raced on the same files
 * and OCCASIONALLY lost the snapshot. The shipped fix memoises the request so both callers
 * share one in-flight promise.
 *
 * WHY NOT COUNT THE REQUESTS. The obvious test -- wrap `fetch` in the renderer and count
 * calls to `/vcm/snapshot` -- was written first and thrown away. Wrapping `fetch` perturbs
 * the exact path under test: across two runs it recorded 0 requests once and 1 the other
 * time, and in the run where it recorded one, the snapshot that the unmodified app writes
 * reliably did not appear at all. An instrument that changes the outcome it is measuring
 * cannot be the basis for a finding, in either direction.
 *
 * So this asserts the property a user cares about and the race actually broke: the on-close
 * snapshot is written EVERY time, not most times. Intermittent by nature, so it repeats.
 * Each round starts from a cleared directory, which also makes every round the slow cold
 * case rather than a cheap warm one.
 */
test('the on-close snapshot is written on every one of three consecutive quits', async ({}, testInfo) => {
  testInfo.setTimeout(600_000);

  const quitTimes: number[] = [];
  const written: boolean[] = [];

  for (let round = 1; round <= 3; round++) {
    await stopBackendGracefully(); // the app must own its backend: the path the race was on
    fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });

    const { app, window } = await launchCatalase();
    try {
      await openFixture(app, window);
      const build = await window.evaluate(async (root) => {
        const res = await fetch('http://127.0.0.1:7432/repo-map/build', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ root }),
        });
        return res.status;
      }, FIXTURE_FOLDER);
      expect(build, `precondition: the workspace should index on round ${round}`).toBe(200);
      expect(snapshotFiles(), `precondition: round ${round} starts with no snapshot`).toEqual([]);
    } finally {
      const { elapsedMs } = await closeCatalaseWithin(app, 30_000);
      quitTimes.push(elapsedMs);
    }

    let landed = false;
    for (let waited = 0; waited < 30_000; waited += 500) {
      if (snapshotFiles().length > 0) {
        landed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    written.push(landed);
  }

  testInfo.annotations.push({
    type: 'measured',
    description: `snapshot written ${written.filter(Boolean).length} of 3 rounds; quit took ${quitTimes.join('ms, ')}ms`,
  });

  expect(
    written,
    `the on-close snapshot must land every time, not intermittently - got ${JSON.stringify(written)}`
  ).toEqual([true, true, true]);
});
