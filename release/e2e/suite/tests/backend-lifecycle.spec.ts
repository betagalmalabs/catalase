import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import {
  backendPids,
  killAllBackends,
  startOrphanBackend,
  waitForBackendHealthy,
  meiDirs,
  shutdownStatus,
  stopBackendGracefully,
  ensureSharedBackend,
} from '../fixtures/backend';
import { ChatPanel } from '../page-objects/ChatPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { CONNECTED_TEXT, DISCONNECTED_TEXT, RESTART_ADVICE_TEXT } from '../fixtures/status';

/**
 * ai-backend process lifecycle — almost entirely new behaviour in 0.0.4
 * (main/aiBackend.js, wired from main/main.js).
 *
 * In 0.0.1 `ai-backend.exe` was a standalone process: it ran independently of the UI, was
 * already running before the app started, and outlived it indefinitely (which is what
 * caused the "holds file locks on closed workspaces forever" finding). 0.0.4 makes the app
 * own it:
 *
 *   app.whenReady()  -> reclaimStalePort() then spawn the bundled exe, wait for /health
 *   before-quit      -> stopBundledBackend()
 *
 * `reclaimStalePort()` first probes /health: a healthy leftover is REUSED as-is, and an
 * unhealthy one is located via `netstat -ano` and killed by PID before a replacement is
 * spawned. Which of those two branches runs turns out to matter a great deal — see the
 * quit test below.
 *
 * 0.1.0 REWROTE THIS TEARDOWN, AND ALL THE TAGGING HERE IS GONE WITH IT.
 *
 * Every test in this file used to be tagged `@quit-hang`/`@known-bug` and excluded from
 * `test:ci`, because forcing the backend-spawn path forced the quit hang, which forced a
 * force-killed app, which left Playwright with an `app.close()` that never settled and
 * turned into a run-level `Worker teardown timeout` failing the whole run.
 *
 * 0.1.0's `stopBundledBackend()` asks the server to exit over HTTP (POST /shutdown), waits
 * briefly, and only then escalates to `taskkill /F /T` on the whole tree; `before-quit`
 * cancels the first quit, awaits that teardown, and re-quits. Measured against 0.1.0: the
 * full suite ran with NO backend pre-started, every app closed on its own, nothing was
 * force-killed, and the run produced zero worker-teardown errors. So these are ordinary
 * tests again and they run in `test:ci`.
 *
 * The one exception is the mid-session recovery test at the bottom, which is still red and
 * still tagged.
 *
 * NOTE ON PROCESS COUNTING: the bundled backend is a PyInstaller one-file build, so each
 * "backend" is TWO processes named ai-backend.exe — the bootloader parent and the real
 * server child it unpacks and launches. Tests here compare PID sets rather than counting,
 * because "how many ai-backend.exe processes exist" is not the same question as "how many
 * backends are running".
 */

test.afterEach(async () => {
  await stopBackendGracefully();
});

// Every test here ends with no backend. Put the shared one back so the specs that run after
// this file don't all fall onto the cold path (see ensureSharedBackend).
test.afterAll(async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await ensureSharedBackend();
});

test('launching with no backend running spawns one that answers /health', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await stopBackendGracefully();
  expect(backendPids(), 'precondition: no backend before launch').toEqual([]);

  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new ChatPanel(window).connectedStatus).toBeVisible({ timeout: 60_000 });

    expect(backendPids().length, 'the app should have spawned its bundled backend').toBeGreaterThan(0);

    const health = await window.evaluate(async () => {
      const res = await fetch('http://127.0.0.1:7432/health');
      return { status: res.status, body: await res.json() };
    });
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: 'ok' });
  } finally {
    // This app spawned its own backend, so quitting hits the hang documented below.
    await closeCatalaseWithin(app);
  }
});

/**
 * 0.0.4-alpha, E5. A healthy backend the app did not start (a crashed previous session
 * leaves one, with a per-run token this launch cannot know) used to be REUSED. It is now
 * replaced, which is a sound outcome, but replacing it does not reliably finish: in 3 of 5
 * observed launches the status line cycled "Connection dropped" / "Backend's gone quiet" /
 * "Starting the AI backend..." for 90 s and never reached Connected, and the next launch
 * then recovered. Asserted on what the user needs: Connected within 90 s, however it gets
 * there. The old assertion (same PIDs, i.e. reuse) is gone because replacement is intended.
 */
test('@known-bug a healthy backend left over from a previous run still lets the app reach Connected', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  startOrphanBackend();
  expect(await waitForBackendHealthy(), 'precondition: orphan backend should become healthy').toBe(true);

  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(
      new ChatPanel(window).connectedStatus,
      "a leftover backend must not leave the app stuck on 'Backend has gone quiet'"
    ).toBeVisible({ timeout: 90_000 });
  } finally {
    await closeCatalase(app);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — quitting hangs whenever the app has its
 * own backend to stop, AND the backend is not actually stopped.
 *
 * This root-causes the intermittent `app.close()` teardown hang that the 0.0.1
 * investigation chased and explicitly gave up on as "genuinely non-deterministic"
 * (documents/Findings.md). It is not non-deterministic — it is perfectly conditional, and
 * the condition is which branch `reclaimStalePort()` took at launch:
 *
 *   app SPAWNED its own backend  -> before-quit runs stopBundledBackend() -> close() HANGS
 *   app REUSED a healthy orphan  -> backendProcess is null, nothing to kill -> close() is instant
 *
 * Controlled A/B run, 4 cycles, no exceptions (2026-09-09):
 *
 *   A-spawned-1  close() -> HUNG (40s cap)     pids after close: child survived
 *   B-reused-1   close() -> closed in   681ms
 *   A-spawned-2  close() -> HUNG (40s cap)     pids after close: child survived
 *   B-reused-2   close() -> closed in   592ms
 *
 * That is a ~60x difference decided entirely by whether `stopBundledBackend()` has a
 * process to kill. It looked random across earlier test runs only because whether a
 * healthy orphan happened to be lying around varies run to run — which is exactly the
 * shape of the 0.0.1 mystery.
 *
 * The second half of the bug is visible in the same runs: `backendProcess.kill()` kills
 * the PyInstaller BOOTLOADER parent, and the real server child it launched survives and
 * keeps holding port 7432. So the 0.0.4 "backend stops on quit" improvement does not
 * actually stop the backend, and 0.0.1's "ai-backend keeps workspace files locked after
 * the app closes" consequence still applies.
 *
 * FIXED IN 0.1.0 on both counts, and this is now the primary regression guard for it.
 * Measured against 0.1.0: close() returns in well under the 30s bound and the backend PID
 * set drains to empty, because the tree kill reaps the real uvicorn child instead of only
 * the PyInstaller bootloader that used to be the sole target.
 */
test('quitting an app that started its own backend is prompt and leaves no backend behind', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  expect(backendPids(), 'precondition: no backend before launch').toEqual([]);

  const { app, window } = await launchCatalase();
  await new OnboardingModal(window).dismissIfPresent();
  await expect(new ChatPanel(window).connectedStatus).toBeVisible({ timeout: 60_000 });
  expect(backendPids().length, 'precondition: the app spawned its own backend').toBeGreaterThan(0);

  const { outcome, elapsedMs } = await closeCatalaseWithin(app, 30_000);
  console.log(`close() outcome=${outcome} elapsedMs=${elapsedMs}`);
  await testInfo.attach('close-outcome', { body: `${outcome} after ${elapsedMs}ms` });

  expect(outcome, `app.close() did not return within 30s (took ${elapsedMs}ms)`).toBe('closed');

  await expect
    .poll(() => backendPids(), {
      message: 'quitting should stop the whole backend process tree, not just its bootloader',
      timeout: 30_000,
    })
    .toEqual([]);
});

/**
 * REGRESSION GUARD for the disk-filling temp leak (0.0.4 bug #1b): an ordinary quit, once
 * the backend is up.
 *
 * The bundled backend is a PyInstaller ONE-FILE build: on start it unpacks itself into
 * %TEMP%\_MEI<random>\ (~150-280MB), and the bootloader deletes that directory only when
 * it exits ON ITS OWN. 0.0.4 force-killed it, so every quit stranded one; that filled this
 * machine's disk twice (27.4GB, then another 26.4GB) and killed test runs with ENOSPC.
 *
 * 0.1.0's fix: POST /shutdown, wait up to 3000ms for the process to exit, and only then
 * `taskkill /F /T`. That code is byte-identical in 1.0.0, but the backend exits more
 * slowly, so the margin is much thinner. Measured 2026-09-17, idle, from the /shutdown
 * response to exit: 0.1.0 2.03-2.29s, 1.0.0 2.51-2.94s. One quit in 11 leaked this way
 * across the 1.0.0 assessment.
 *
 * So this CAN fail intermittently on 1.0.0, and that would be a real signal rather than
 * noise. It stays a single quit in test:ci because a guard that fails most runs for a
 * rare race would train people to ignore it. The deterministic leak -- quitting while the
 * backend is still STARTING -- has its own test below.
 *
 * Asserted as a SET DIFFERENCE, not a count: other PyInstaller apps on the machine use the
 * same naming, so only what this test's own quit adds is the app's fault.
 */
test('quitting cleanly does not strand the backend PyInstaller temp directory', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  const before = new Set(meiDirs());

  const { app, window } = await launchCatalase();
  await new OnboardingModal(window).dismissIfPresent();
  // 60s: this forces the COLD path. The app waits only 15s for the backend before opening
  // its window, and a 1.0.0 cold start takes 26-31s idle.
  await expect(new ChatPanel(window).connectedStatus).toBeVisible({ timeout: 60_000 });
  expect(backendPids().length, 'precondition: the app spawned its own backend').toBeGreaterThan(0);

  const { outcome } = await closeCatalaseWithin(app, 30_000);
  expect(outcome, 'precondition: the app must close on its own, or cleanup never runs').toBe('closed');

  // The bootloader unlinks its directory as it exits, which races app teardown slightly.
  await expect
    .poll(() => meiDirs().filter((d) => !before.has(d)), {
      message:
        'a clean quit must leave no new %TEMP%/_MEI* directory behind (each is ~150-280MB; ' +
        'this leak filled the disk twice on 0.0.4)',
      timeout: 30_000,
      intervals: [1000],
    })
    .toEqual([]);
});

/**
 * FIXED IN 1.0.2, kept as a regression test -- quitting while the backend is still starting
 * used to strand its ~265MB temp directory every time.
 *
 * 1.0.2 added cleanupOrphanedMeiDirs() to aiBackend.js: after the force-kill path it deletes
 * %TEMP%\_MEI* directories created at or after this run's backend spawn time, which is the
 * case the bootloader can never clean up itself. Scoping by spawn time is what makes it safe
 * -- another PyInstaller app's directory is never touched.
 *
 * WAS: quitting
 *
 * During startup /shutdown is not listening yet, so stopBundledBackend() skips straight to
 * `taskkill /F /T`, and a force-killed bootloader never removes what it unpacked. Measured
 * 2026-09-17: 3 of 3 quits during "connecting..." leaked, 0 of 3 after "connected".
 *
 * Why 1.0.0 makes this likely rather than a corner case: the app waits only 15s for the
 * backend before creating its window, and the 1.0.0 backend takes 26-31s to become healthy
 * (0.1.0: 15-26s, same machine, alternating runs). So EVERY cold launch -- the first after
 * a reboot -- shows a usable window reading "connecting..." for 11-16 seconds. Quitting
 * then, e.g. after opening the wrong folder, silently costs disk.
 *
 * The 0.1.0 assessment called the leak fixed on the strength of a guard that only ever quit
 * after "connected". This is the case it never looked at.
 *
 * ---------------------------------------------------------------------------------------
 * REGRESSED and then FIXED within 0.0.1-alpha, between the 09:16 and 15:51 builds of
 * 2026-10-24. The @known-bug tag has been removed and this is a live regression test again.
 *
 * THE FIX (aiBackend.js) is better than the two this suite's report suggested. Rather than
 * making the heuristic smarter, it removes the need for one: the backend is spawned with
 * TEMP/TMP pointing at a private directory, so every extraction directory in there is
 * provably the app's own.
 *
 *     function privateTempDir() {
 *       if (process.platform !== 'win32') return null;
 *       try { return path.join(app.getPath('userData'), 'backend-tmp'); } catch { return null; }
 *     }
 *     const tempEnv = tempDir && fs.existsSync(tempDir) ? { TEMP: tempDir, TMP: tempDir } : {};
 *     // ...env: { ...tempEnv, ... }
 *     // before the first spawn, and after a kill:
 *     await removeMeiDirsIn(privateTempDir());
 *
 * No marker file and no time window are needed to know a directory is ours, and no other
 * PyInstaller program's live extraction can be mistaken for it. A sweep of the shared TEMP
 * is retained for directories earlier builds left behind. VERIFIED: the private directory
 * exists at %APPDATA%/catalase-desktop/backend-tmp and the backend extracts into it.
 *
 * WHAT HAD REGRESSED, kept because it explains why the fix is shaped this way. The 09:16
 * build added a second condition to cleanupOrphanedMeiDirs():
 *
 *     const MEI_BUNDLE_MARKERS = ['llamacpp_worker.py', 'tiktoken_cache'];
 *     ...
 *     if (stat.birthtimeMs < spawnedAt && stat.mtimeMs < spawnedAt) continue;
 *     if (!MEI_BUNDLE_MARKERS.some((name) => fs.existsSync(path.join(dirPath, name)))) continue;
 *     await fs.promises.rm(dirPath, { recursive: true, force: true });
 *
 * 1.0.27 had only the time-window check. The marker requirement was a REAL improvement --
 * every PyInstaller onefile app uses the same _MEI<rand> naming, so the time window alone
 * could delete the live extraction directory of an unrelated program that happened to start
 * inside the window, which would crash it.
 *
 * But the markers are files PyInstaller writes DURING extraction, and this test kills the
 * backend mid-extraction. The 09:16 build's own comment stated the consequence and accepted
 * it:
 *
 *     "A dir killed before either was extracted is left in place -- leaking one is the
 *      safe direction."
 *
 * That was precisely the case the 1.0.2 fix was written for, so the leak was back for it.
 * MEASURED against the 09:16 build, across %TEMP%:
 *     47 _MEI dirs total
 *     35 WITH a marker   (2151 MB) -- the cleanup would remove these
 *     12 WITHOUT a marker ( 256 MB) -- the cleanup skips these forever
 * The markerless ones include 106.8 MB created 08:36 and 76.8 MB created 09:19 by ordinary
 * user launches, not by this suite. They accumulate without bound: the oldest here is from
 * 2026-09-19.
 *
 * The window is wide, which is what makes it more than theoretical: the app shows a usable
 * window after 15 s and the backend needs ~27 s to become healthy, so every cold launch has
 * roughly a 12-second span in which quitting leaks a partial extraction.
 *
 */
test('quitting while the backend is still starting does not strand its temp directory', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  await stopBackendGracefully();
  const before = new Set(meiDirs());

  const { app, window } = await launchCatalase();
  const status = (await window.locator('#chat-status').textContent({ timeout: 30_000 })) ?? '';
  await testInfo.attach('status-at-quit', { body: status });
  // Precondition, so this can't pass by quitting too late: the backend is not ready yet.
  test.skip(CONNECTED_TEXT.test(status), 'the backend was already up at window creation; the startup window was missed');

  const { outcome } = await closeCatalaseWithin(app, 30_000);
  expect(outcome).toBe('closed');

  await expect
    .poll(() => meiDirs().filter((d) => !before.has(d)), {
      message: 'quitting during backend startup must not leave a %TEMP%/_MEI* directory behind',
      timeout: 30_000,
      intervals: [1000],
    })
    .toEqual([]);
});

/**
 * PARTLY FIXED IN 1.0.2, kept as a live test of the part that works.
 *
 * The backend still does NOT respawn after a crash -- aiBackend.js is explicit that it is
 * started once per app launch. What 1.0.2 (via 1.0.1) added is the missing half: a `stalled`
 * status state reading "Backend's gone quiet -- try restarting Catalase". That is what this
 * test has always accepted as a pass, because an actionable dead end beats a silent one.
 *
 * So this now passes on the messaging, and the underlying "no auto-restart" limitation is
 * documented by the app itself rather than guarded as a bug here.
 *
 * ORIGINAL FINDING (0.0.1 through 1.0.0):
 *
 * Killing ai-backend.exe mid-session still does not respawn it. main/aiBackend.js says so
 * explicitly: the backend is "started once at app launch ... never restarted mid-session;
 * if it crashes, the renderer's existing WebSocket auto-reconnect + status indicator
 * already surfaces 'disconnected' to the user". The renderer does exactly that — it
 * reconnects the SOCKET every 2s forever, against a process that no longer exists.
 *
 * What 0.0.4 did add is recovery on the NEXT launch (reclaimStalePort), so a user is no
 * longer permanently stuck — but only if they know to restart the whole app. Within a
 * session, AI features stay dead with no prompt to restart and no way to recover from the
 * UI.
 *
 * Kept red deliberately, but the bar is now lower than "supervise and respawn": surfacing
 * an actionable "the AI backend stopped — restart Catalase" state would also pass. Today's
 * "disconnected — retrying in 2s…" is a silent dead end, because nothing will ever retry
 * the thing that actually needs retrying.
 */
test('after the backend is killed the app recovers, or tells the user how to', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new ChatPanel(window).connectedStatus).toBeVisible({ timeout: 60_000 });
    expect(backendPids().length).toBeGreaterThan(0);

    // Deliberately a HARD kill: this test simulates the backend crashing, so a graceful
    // shutdown would be the wrong stimulus. It is the one place in this suite that still
    // strands an _MEI temp directory on purpose; global-teardown.ts sweeps it.
    killAllBackends();
    expect(backendPids()).toEqual([]);

    // Detecting the disconnect has always worked — that part is not the bug.
    await expect(window.locator('#chat-status')).toContainText(DISCONNECTED_TEXT, { timeout: 20_000 });
    await testInfo.attach('after-kill', { body: await window.screenshot(), contentType: 'image/png' });

    await expect
      .poll(
        async () => {
          if (backendPids().length > 0) return 'recovered';
          const status = (await window.locator('#chat-status').textContent()) ?? '';
          return RESTART_ADVICE_TEXT.test(status) ? 'actionable' : 'stuck';
        },
        {
          message:
            'after the backend dies the app should either respawn it or tell the user to restart',
          timeout: 45_000,
        }
      )
      .not.toBe('stuck');
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * POST /shutdown — the endpoint 0.1.0's graceful shutdown depends on.
 *
 * This is tested directly, and not only through app quit, because the whole leak fix rests
 * on it: if the endpoint stops existing or stops exiting the process, `stopBundledBackend`
 * silently falls through to the force-kill path and the ~150-216MB temp directory starts
 * leaking again on every quit — with no error anywhere, and only a slowly filling disk as
 * the symptom. That is precisely the failure mode that went unnoticed through 0.0.4.
 *
 * Driven with no app running at all, so nothing else can be stopping the process.
 */
test('POST /shutdown exits the backend cleanly and removes its temp directory', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  await stopBackendGracefully();
  const before = new Set(meiDirs());

  startOrphanBackend();
  expect(await waitForBackendHealthy(), 'precondition: backend should come up healthy').toBe(true);
  expect(backendPids().length, 'precondition: backend processes should exist').toBeGreaterThan(0);

  const unpacked = meiDirs().filter((d) => !before.has(d));
  await testInfo.attach('temp-dirs-while-running', { body: JSON.stringify(unpacked) });
  expect(unpacked.length, 'a running one-file backend should have unpacked itself into %TEMP%')
    .toBeGreaterThan(0);

  const status = shutdownStatus();
  await testInfo.attach('shutdown-status', { body: String(status) });
  expect(status, 'POST /shutdown should be accepted').toBe(200);

  await expect
    .poll(() => backendPids(), { message: 'the backend should exit on its own after /shutdown', timeout: 30_000 })
    .toEqual([]);

  await expect
    .poll(() => meiDirs().filter((d) => !before.has(d)), {
      message: 'a cleanly-exiting bootloader must delete its own unpacked temp directory',
      timeout: 30_000,
      intervals: [1000],
    })
    .toEqual([]);
});
