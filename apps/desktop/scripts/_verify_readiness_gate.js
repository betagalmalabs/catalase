// Verifies the backend-readiness fix against a REAL slow backend start.
//
// Reproduces the reported failure: models don't load, folder switching does
// nothing, "Indexing workspace — failed", and chat telling the user to
// restart while the backend is merely still booting.
//
// Dev-mode launch (app.isPackaged === false), so the app does NOT spawn a
// backend -- this script controls backend availability itself, which is what
// makes the slow-start window reproducible on demand.
const { _electron: electron } = require('playwright');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const APP_DIR = path.join(__dirname, '..');
const BACKEND_EXE = path.join(process.env.LOCALAPPDATA || os.homedir(), 'Programs', 'Catalase', 'resources', 'ai-backend', 'ai-backend.exe');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function health() {
  try {
    const res = await fetch('http://127.0.0.1:7432/health');
    return res.ok;
  } catch { return false; }
}

(async () => {
  // Fixture workspaces for the folder-switch check.
  const wsA = path.join(os.tmpdir(), 'catalase-gate-A-' + Date.now());
  const wsB = path.join(os.tmpdir(), 'catalase-gate-B-' + Date.now());
  for (const [dir, name] of [[wsA, 'alpha.js'], [wsB, 'beta.js']]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), 'console.log("x");\n', 'utf8');
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(APP_DIR, 'main', 'main.js')],
    cwd: APP_DIR,
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);

  let stalledWhileStarting = null;
  const posePoll = setInterval(async () => {
    const t = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '').catch(() => '');
    if (!t.includes('gone quiet') || stalledWhileStarting !== null) return;
    // Only a lie if main still reported 'starting' at that exact moment.
    // After the dev soft-fail (app t+8s) readiness is 'failed' and
    // escalating is honest -- there genuinely is no backend.
    const st = await win.evaluate(() => window.catalase.backend.getState?.()).catch(() => null);
    if (st && st.state === 'starting') stalledWhileStarting = Date.now();
  }, 400);

  try {
    // ---- 1. The app stays visible & usable while the backend is absent --
    // (Contract changed 2026-10-12: the gate overlay is NEVER shown for a
    // normal slow start -- only for genuine failure -- because an opaque
    // overlay waiting on the backend turned any missed signal into a blank
    // screen over a working app. Startup progress is reported by chat's own
    // status line instead.)
    const gateHidden = await win.locator('#startup-gate').isHidden().catch(() => false);
    if (gateHidden) P('startup gate stays hidden during a normal slow start (no blank screen)');
    else F('startup gate was visible during startup -- blank-screen regression is back');

    const chatStatus = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '').catch(() => '');
    if (/starting the ai backend/i.test(chatStatus) || /plugging in/i.test(chatStatus) || /retrying/i.test(chatStatus)) {
      P(`chat status reports boot progress honestly ("${chatStatus.trim().slice(0, 50)}")`);
    } else {
      F(`chat status should report starting/retrying during boot, got "${chatStatus.trim()}"`);
    }

    // ---- 2. Folder switch while the backend is DOWN ------------------
    // The original bug: restoreHistory() hung forever on a bare fetch and
    // wedged this callback, so indexing never ran and the folder appeared
    // not to switch. With the relay + de-sequencing, this must not hang.
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, wsA);
    await win.evaluate(() => { const b = document.getElementById('startup-gate'); if (b) b.style.pointerEvents = 'none'; });
    await win.locator('#file-tree-open-btn').click({ timeout: 10000 }).catch(() => {});
    await win.waitForTimeout(2500);
    const rootA = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    if (rootA.includes(path.basename(wsA))) P('folder A opens with the backend down (no hang)');
    else F(`folder A did not open: "${rootA}"`);

    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, wsB);
    await win.locator('#file-tree-open-btn').click({ timeout: 10000 }).catch(() => {});
    await win.waitForTimeout(2500);
    const rootB = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    if (rootB.includes(path.basename(wsB))) P('SWITCHING folders works with the backend down (the reported bug)');
    else F(`folder switch to B failed: "${rootB}"`);

    // ---- 3. Start the real backend; everything must converge ---------
    console.log('  ... starting the real bundled backend (cold start ~37s)');
    const backend = spawn(BACKEND_EXE, [], { stdio: 'ignore', detached: false });
    const t0 = Date.now();
    let readyAt = null;
    for (let i = 0; i < 120; i++) {
      if (await health()) { readyAt = Math.round((Date.now() - t0) / 1000); break; }
      await sleep(1000);
    }
    if (readyAt === null) { F('backend never became healthy; cannot verify convergence'); throw new Error('no backend'); }
    console.log(`  ... backend healthy at t+${readyAt}s`);

    // Every renderer call from here on is raced against a timeout: this
    // environment has a documented one-off Electron page-crash flake on
    // long-running launches, and a crashed page makes evaluate() queue
    // forever -- the sweep must report a bounded failure, not hang.
    const safeEval = async (fn, timeoutMs = 15000) => Promise.race([
      win.evaluate(fn).catch(() => null),
      sleep(timeoutMs).then(() => null),
    ]);

    // Readiness must reach the renderer, driven by the real backend, well
    // past the old 15s give-up point.
    //
    // This check's own health() loop above polls /health on its OWN 1s
    // timer, started independently of main's beginReadyPolling() 1s timer
    // (backendReadiness.js) -- the two timers are not phase-locked, so this
    // script can observe readyAt up to ~1s before main's own poll tick has
    // caught up and transitioned to 'ready' yet. Found live (2026-10-13):
    // a single immediate getState() call here caught the renderer still
    // mid-'failed' from the dev-mode soft-fail, then a plain 2s-later poll
    // showed 'ready' with no other change -- a test-harness race, not a
    // product bug. Retry briefly instead of asserting on one sample.
    let st = null;
    for (let i = 0; i < 6; i++) {
      st = await safeEval(() => window.catalase.backend.getState());
      if (st && st.state === 'ready') break;
      await sleep(500);
    }
    if (st && st.state === 'ready') P(`renderer reached ready (reason: ${st.reason}) at t+${readyAt}s, past the old 15s give-up`);
    else F(`renderer backend state after readiness: ${JSON.stringify(st)} (null = renderer crashed/wedged, a known environment flake)`);
    if (!st) { console.log('  (renderer gone -- skipping remaining renderer checks)'); }
    else {

    // ---- 4. Models load --------------------------------------------
    // The real list lives in the hidden native <select class="model-picker-
    // select-native"> (button-driven popover is the visible control). The
    // LOCAL (Ollama) options only exist if GET /ollama/models genuinely
    // succeeded -- cloud seeds render regardless.
    await win.waitForTimeout(4000);
    const localModels = await safeEval(() =>
      [...document.querySelectorAll('.model-picker-select-native option')]
        .map((o) => o.value)
        .filter((v) => !v.includes('/') && !v.startsWith('claude-code-cli:'))
    ) || [];
    if (localModels.length > 0) P(`real Ollama models loaded from the backend: ${localModels.join(', ')}`);
    else F('no backend-sourced models present after readiness');

    // ---- 5. Indexing runs for the CURRENTLY open folder -------------
    const activityText = (await safeEval(() =>
      [...document.querySelectorAll('#activity-dashboard-host *')].map((e) => e.textContent).join(' | ')
    )) || '';
    if (/indexing workspace/i.test(activityText) && !/failed/i.test(activityText)) {
      P('repo-map indexing ran after readiness and did not report "failed"');
    } else if (/failed/i.test(activityText)) {
      F('repo-map indexing still reports failed after the backend came up');
    } else {
      F('no repo-map indexing activity found at all');
    }
    } // end of renderer-alive guard

    // ---- 6. The lie is gone ----------------------------------------
    // "Gone quiet" is only a lie if main still reported 'starting' at the
    // moment it appeared. Once readiness is 'failed' (dev soft-fail at
    // app t+8s in this run, since no backend exists yet), escalating is the
    // honest message. See chatPanel.js's reconnect handler.
    if (stalledWhileStarting === null) {
      P('chat NEVER showed "gone quiet" while the backend was merely STARTING (the lie is gone)');
    } else {
      F('chat showed "gone quiet" while readiness still reported starting');
    }

    backend.kill();
  } catch (e) {
    F('exception: ' + e.message);
  } finally {
    clearInterval(posePoll);
    await app.close().catch(() => {});
    // backend.kill() above is async -- the process can still hold its exe's
    // own cwd/file handles for a moment after kill() returns, which turned
    // a plain rmSync into a flaky EPERM that crashed the script AFTER
    // results were already printed. A brief grace wait + swallowed cleanup
    // error means a stray leftover temp dir never masks the real pass/fail.
    await sleep(500);
    try { fs.rmSync(wsA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(wsB, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n=== readiness gate: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})();
