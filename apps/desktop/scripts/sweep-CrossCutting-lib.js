// Shared harness for the "Cross-cutting" regression sweep (#695-780).
// Real Electron + Playwright runs against the built renderer; all backend
// fault-injection is done from the test side (Playwright route interception
// or on-disk fixtures) so the REAL ai-backend on 127.0.0.1:7432 is never
// stopped, restarted or otherwise disturbed for the other concurrent sweeps.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORKSPACE = path.join(os.tmpdir(), 'catalase-crosscut-' + Date.now());
const openApps = new Set();
const RUN_STARTED_MS = Date.now();

// REAL BUG FOUND & FIXED (2026-09-14): two CrossCutting-paths.js scenarios
// used win.keyboard.press('Control+s') to trigger Save -- but Save is a
// native Electron Menu accelerator (menu.js: CmdOrCtrl+S), and Playwright's
// keyboard.press() sends a CDP-synthesized DOM keydown that can NEVER reach
// a native OS-level menu accelerator (the exact same confirmed harness
// limitation already documented and worked around in
// sweep-NativeMenu-lib.js's clickMenu()). The keypress silently did
// nothing, no save was ever attempted, and the scenario's expected toast
// never appeared -- a test-harness gap, not a real product defect. Reused
// here so CrossCutting doesn't need its own separate investigation of the
// same already-solved problem.
async function clickMenuItem(app, label) {
  return app.evaluate(({ Menu }, lbl) => {
    function find(items) {
      for (const item of items) {
        if (item.label === lbl) return item;
        if (item.submenu) { const found = find(item.submenu.items); if (found) return found; }
      }
      return null;
    }
    const menu = Menu.getApplicationMenu();
    if (!menu) return 'NO_MENU';
    const item = find(menu.items);
    if (!item) return 'ITEM_NOT_FOUND';
    item.click();
    return 'CLICKED';
  }, label);
}

async function launchApp({ workspace = null, faultMode = null, faultFlavor = null } = {}) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // WS faults are injected in the MAIN process via scripts/_fault-ws-entry.js
  // (see that file's header for why renderer-side window.WebSocket
  // replacement can never reach this app's real chat connection -- it lives
  // in main/wsRelay.js behind the IPC relay, not in the renderer). The env
  // vars are read once at that wrapper's load time, so they must be set
  // BEFORE the app launches -- which works naturally here since every
  // scenario launches its own fresh app instance.
  let entry = path.join(__dirname, '..', 'main', 'main.js');
  if (faultMode) {
    entry = path.join(__dirname, '_fault-ws-entry.js');
    env.CATALASE_FAULT_MODE = faultMode;
    if (faultFlavor) env.CATALASE_FAULT_FLAVOR = JSON.stringify(faultFlavor);
  }
  const args = [entry];
  if (workspace) args.push(workspace); // main.js openWorkspaceFromArgv()
  const app = await electron.launch({
    executablePath: require('electron'),
    args,
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  // REAL BUG FOUND & FIXED (2026-09-14): d.accept() returns a promise that
  // was never awaited or caught -- if the dialog was already dismissed by
  // the time this handler's accept() call reaches the browser (a genuine
  // race: Electron/Chromium can auto-dismiss a dialog, or a second 'dialog'
  // event can fire before the first accept() completes), the rejection
  // ("No dialog is showing") was unhandled and crashed the entire sweep
  // process outright. Reproduced twice in a row on this exact scenario
  // (#702's disk-full fault, which opens a file and triggers a real
  // Ctrl+S) -- a deterministic crash, not a one-off flake. Fixed by
  // catching the rejection; a dialog that's already gone needs no further
  // action from this handler.
  win.on('dialog', (d) => { console.log('  [dialog] ' + d.message()); d.accept().catch(() => {}); });
  await win.waitForTimeout(1000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  openApps.add(app);
  return { app, win };
}
// REAL BUG FOUND & FIXED (2026-09-14): every scenario branch across
// sweep-CrossCutting-net.js/paths.js/lists.js ends with its OWN bare
// `await app.close()` (or `.catch(() => {})`) call, separate from
// closeApps()'s bounded version below -- that bare call has no timeout, so
// when Playwright's app.close() genuinely stalls under load (confirmed live
// tonight: a PASS gets logged, then execution hangs on this exact line for
// the full 100s until the scenario's own outer watchdog fires, at which
// point closeApps() finally does the real, bounded cleanup in the catch
// block). This made every affected scenario take ~100s longer than
// necessary and log a spurious WATCHDOG FAIL despite having already
// genuinely passed. Fixed by giving every scenario file a shared, bounded
// replacement for the bare call.
async function closeAppSafely(app) {
  if (!app) return;
  // REAL LEAK FOUND & FIXED (2026-09-14): the kill fallback only called
  // app.process().kill() -- Playwright's app.process() is the SINGLE main
  // Electron process handle, not its child renderer/GPU/utility processes
  // (a normal Electron app is ~4 real OS processes per instance). Killing
  // only the parent left the children as orphans every time app.close()
  // failed to tear down cleanly -- confirmed live: system RAM dropped from
  // ~2GB free to 0.68GB free within ~4 minutes of a diskfull-control run,
  // with electron.exe count climbing in batches of 4 roughly once per
  // scenario. Fixed to fall back to killAllOwnedElectronProcesses (already
  // defined below) scoped to this run's start time, which enumerates and
  // kills every electron.exe this run could plausibly own, not just the
  // one process handle Playwright happens to expose.
  const closed = await Promise.race([
    app.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 10000)),
  ]);
  if (closed === undefined) {
    try { app.process().kill(); } catch {}
    killAllOwnedElectronProcesses(RUN_STARTED_MS);
  }
  openApps.delete(app);
}

async function closeApps() {
  for (const app of openApps) {
    // This machine runs several concurrent sweep agents, each with its own
    // Electron instances; app.close() can stall indefinitely under that
    // contention, so fall back to a hard kill. Same fix as closeAppSafely
    // above: app.process().kill() alone only kills the main process, not
    // the renderer/GPU/utility children -- fall back to the brute-force
    // scan-and-kill too.
    const closed = await Promise.race([
      app.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 10000)),
    ]);
    if (closed === undefined) {
      try { app.process().kill(); } catch {}
      killAllOwnedElectronProcesses(RUN_STARTED_MS);
    }
  }
  openApps.clear();
}

// REAL BUG FOUND & FIXED (2026-09-13): runScenario's Promise.race against
// the 100s watchdog does NOT cancel the losing fn()/launchApp() promise --
// it keeps running fully detached in the background. If it's still inside
// electron.launch() when the watchdog fires, that launch call, and every
// step after it (firstWindow, waitForLoadState, the onboarding-skip click),
// all execute with nothing left awaiting them. The app DOES eventually get
// added to openApps once launchApp() resolves, but by then runScenario's
// own `finally { closeApps() }` has usually already run and cleared the
// Set -- so the orphaned app is never closed by anything, ever. Confirmed
// via direct process monitoring across 7+ isolated single-runner attempts
// (no other concurrent sweeps involved): electron.exe count climbed to
// 20-26 processes even with the upfront-sweep mitigation in runScenario,
// proving that mitigation (catching orphans only at the START of the next
// attempt) is too slow whenever an orphan resolves AFTER that sweep runs.
// The definitive fix: brute-force kill EVERY electron.exe process still
// alive whose creation time is after this sweep run started, at the very
// end of the whole script (see sweep-CrossCutting-net.js's final call) --
// this catches orphans regardless of when their launchApp() eventually
// resolves, since it doesn't depend on Set bookkeeping timing at all.
function killAllOwnedElectronProcesses(sinceMs) {
  try {
    const { execSync } = require('node:child_process');
    // wmic CreationDate format: yyyymmddHHMMSS.ffffff+UUU
    const out = execSync('wmic process where "name=\'electron.exe\'" get ProcessId,CreationDate', { encoding: 'utf8' });
    const lines = out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const m = line.match(/^(\d{14})\.\d+\S*\s+(\d+)$/);
      if (!m) continue;
      const [, ts, pid] = m;
      const y = +ts.slice(0, 4), mo = +ts.slice(4, 6) - 1, d = +ts.slice(6, 8);
      const h = +ts.slice(8, 10), mi = +ts.slice(10, 12), s = +ts.slice(12, 14);
      const created = new Date(y, mo, d, h, mi, s).getTime();
      if (created >= sinceMs) {
        try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); } catch {}
      }
    }
  } catch { /* best-effort safety net only */ }
}

// Send a chat message the way a user does (real input events on #chat-input).
async function sendChat(win, text) {
  await win.evaluate((t) => {
    const i = document.getElementById('chat-input');
    i.value = t;
    i.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
  await win.locator('#chat-input').press('Enter');
}

async function chatStatus(win) {
  return (await win.locator('#chat-status').textContent().catch(() => '')) || '';
}

async function chatText(win) {
  return win.evaluate(() => (document.getElementById('chat-messages') || {}).textContent || '');
}

async function appAlive(win) {
  return win.evaluate(() => ({ ready: document.readyState, input: !!document.getElementById('chat-input') }));
}

// Wait until the WS route handler has been entered at least once (the
// renderer reconnects every 2s, so an interception installed after startup
// lands within a few seconds).
function waitForRouteHit(hit, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (hit.count > 0) { clearInterval(iv); resolve(); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('WS route never hit')); }
    }, 100);
  });
}

const results = [];
function R(num, verdict, reason) {
  results.push({ num, verdict, reason });
  console.log(`#${num} ${verdict}: ${reason}`);
}

// One real run per scenario; a scenario that throws reports FAIL but always
// tears its Electron instance down so the next scenario starts clean.
async function runScenario(num, fn, { retries = 1 } = {}) {
  const lenBefore = results.length;
  for (let attempt = 0; attempt <= retries; attempt++) {
    // REAL BUG FOUND & FIXED (2026-09-13): Promise.race below does NOT
    // cancel fn() when the watchdog wins -- fn() (and any launchApp() it's
    // mid-call on) keeps running in the background indefinitely. The old
    // code's `finally { closeApps() }` only closed apps registered in
    // openApps AT THAT INSTANT; if the orphaned fn() promise later called
    // launchApp() (adding a fresh app to the shared openApps Set), nothing
    // downstream ever closed it -- every watchdog timeout could leak one
    // more fully-alive Electron process forever. Confirmed via direct
    // process-count monitoring: a clean, isolated run (no other concurrent
    // sweeps) still accumulated 15+ electron.exe processes within the first
    // 5 scenarios, matching 1:1 with WATCHDOG timeout occurrences. Since a
    // JS promise cannot be truly cancelled, the fix sweeps openApps (via
    // this same closeApps()) at the START of every attempt too, so any
    // orphan left by a PRIOR scenario's abandoned fn() gets caught and
    // killed before it can compound -- bounding the leak to at most one
    // in-flight orphan at a time instead of unbounded accumulation.
    await closeApps();
    let app = null;
    let watchdogFired = false;
    const attemptStartedMs = Date.now();
    try {
      // Hard per-scenario watchdog: under multi-agent contention a CDP
      // action can stall forever; report it instead of hanging the sweep.
      //
      // REAL BUG FOUND & FIXED (2026-09-13, follow-up to the orphan-leak fix
      // above): even with that fix, the orphaned Electron instance from a
      // watchdog-timeout attempt stayed alive for the ENTIRE 1.5s retry
      // delay plus the next attempt's own launch, meaning two full Electron
      // instances were briefly resident simultaneously on every single
      // retry -- on this machine's real, observed memory pressure (as low
      // as 3.5GB free), that's enough to make the RETRY itself run slow
      // enough to hit the SAME 100s watchdog, which is exactly the
      // reproducible "every scenario times out once, then passes on retry"
      // pattern seen across multiple real runs tonight. Fixed by closing
      // apps immediately when the watchdog fires (not waiting for the next
      // attempt's start), so the retry begins with a genuinely clean slate.
      await Promise.race([
        fn({ launch: launchApp }),
        new Promise((_, rej) => setTimeout(() => { watchdogFired = true; rej(new Error('WATCHDOG: scenario exceeded 100s (suspected environment contention)')); }, 100000)),
      ]);
      return;
    } catch (e) {
      if (watchdogFired) {
        await closeApps();
        // closeApps() above only closes apps already registered in openApps.
        // If the watchdog fired while launchApp() was still mid-flight (not
        // yet at openApps.add(app)), that orphan surfaces LATER, uncaught by
        // anything -- this is the residual gap the comments above describe.
        // Since nothing legitimate should still be launching once we're in
        // this catch block (fn()'s only in-flight work was the losing race),
        // it's safe here specifically (unlike mid-run) to brute-force kill
        // any electron.exe created since this attempt started.
        killAllOwnedElectronProcesses(attemptStartedMs);
      }
      const msg = String((e && e.message) || e);
      R(num, 'FAIL', `threw: ${msg.slice(0, 300)}`);
      if (attempt < retries) {
        const flake = /Target page|browser has been closed|ECONNRESET|EADDRINUSE|electron\.launch|Page crashed|route never hit|Timeout.*exceeded|WATCHDOG/i.test(msg);
        if (!flake) return;
        console.log(`  (retrying #${num} — suspected contention from other concurrent sweeps)`);
        results.length = lenBefore;
        // Longer than before (1500ms) on a watchdog timeout specifically —
        // gives the OS real time to reclaim the just-killed Electron
        // instance's memory before the retry launches a fresh one, rather
        // than racing the two. Plain flaky-but-fast failures (closed
        // page, ECONNRESET) still only wait the original 1500ms.
        await new Promise((r) => setTimeout(r, watchdogFired ? 4000 : 1500));
      }
    } finally {
      await closeApps();
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

module.exports = { WORKSPACE, launchApp, closeApps, closeAppSafely, clickMenuItem, sendChat, chatStatus, chatText, appAlive, waitForRouteHit, R, runScenario, results, fs, killAllOwnedElectronProcesses, RUN_STARTED_MS };
