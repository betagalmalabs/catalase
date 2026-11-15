// v1.0.1 regression coverage: B3 fix (chatPanel.js's WS reconnect loop used
// to say "disconnected — retrying in 2s..." forever, no matter how many
// times reconnection failed). +ve: a single drop shows the normal retrying
// message and recovers cleanly once the backend comes back. -ve: the
// backend stays unreachable through 5+ reconnect cycles, and the status
// text escalates to the "stopped responding" wording instead of staying
// stuck on "retrying in 2s...".
//
// REAL test-architecture fix (2026-10-12): this used to "inject" failures by
// replacing the renderer's window.WebSocket -- which for this app is a
// no-op, because the chat connection lives in main/wsRelay.js behind the
// IPC relay (see that file's header). It only ever appeared to work because
// no real backend happened to be running; with one up, the sweep connected
// to it and both assertions saw "Connected". The failure condition is now
// created for real: port 7432 is freed before launch, so the app's actual
// wsRelay connection fails against a genuinely absent backend. Since
// backend-readiness (2026-10-12) the wording differs by phase -- while
// readiness reports 'starting' (first ~8s in dev) the pose is
// "⏳ Starting the AI backend…"; once the dev soft-fail marks it 'failed',
// escalation to "Backend's gone quiet — try restarting Catalase" is honest.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const { execSync } = require('node:child_process');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

// Kill anything listening on 7432 so the app under test genuinely cannot
// reach a backend. Scoped: only PIDs with a LISTENING socket on that port.
function freePort7432() {
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 7432 -State Listen -EA SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique"',
      { encoding: 'utf8' }
    );
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); } catch { /* already gone */ }
    }
  } catch { /* nothing listening */ }
}

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(300);
  }
  return { app, win };
}

async function chatStatus(win) {
  return (await win.locator('#chat-status').textContent().catch(() => '')) || '';
}

(async () => {
  console.log('\n== B3: reconnect status escalates after repeated failures, not stuck on "retrying in 2s..." ==');

  // The failure condition is real now: nothing is listening on 7432 (freed
  // below), so the app's own wsRelay connection fails on every attempt. No
  // renderer-side fake, no reload needed -- the app is tested exactly as
  // shipped.
  freePort7432();
  const { app, win } = await launch();
  win.on('crash', () => console.error('  [renderer crashed]'));
  win.on('close', () => console.error('  [window closed]'));
  win.on('console', (msg) => { if (msg.type() === 'error') console.error('  [console error]', msg.text()); });

  // Real test bug found via retest: the pixel-art sprite status panel (see
  // TEST_TRACKER "New features shipped") replaced the literal "retrying in
  // 2s..." / "stopped responding" text B3's own fix originally introduced
  // with STATUS_POSES's thematic labels (chatPanel.js: 'disconnected' pose
  // = "Connection dropped — retrying…", 'stalled' pose = "Backend's gone
  // quiet — try restarting Catalase") -- the escalation LOGIC this test
  // actually verifies (non-alarming wording early, an explicit
  // give-up-and-restart message after repeated failures) is unchanged and
  // still correct; only the exact copy moved out from under this test's
  // string match, which was never updated after that copy change. Match
  // the real current wording instead of text that no longer exists
  // anywhere in the app.

  // +ve: shortly after the drop, status must show a NON-ALARMING wording.
  // Since backend-readiness (2026-10-12), while main reports the backend is
  // still starting (which in this dev-mode, no-backend run is the state for
  // the first ~8s until the dev soft-fail fires), the pose is deliberately
  // 'backend-starting' ("Starting the AI backend…") instead of the retry
  // wording -- both qualify as non-alarming. See chatPanel.js's reconnect
  // handler for why escalation to 'stalled' is suppressed while starting.
  await win.waitForTimeout(2500);
  const earlyStatus = await chatStatus(win);
  if (/starting the ai backend/i.test(earlyStatus) || /connection dropped.{0,5}retrying/i.test(earlyStatus)) {
    P(`+ve: early reconnect attempts show normal, non-alarming wording (status="${earlyStatus.trim()}")`);
  } else {
    F(`+ve: expected non-alarming wording early on, got status="${earlyStatus.trim()}"`);
  }

  // -ve: after 5+ failed reconnect cycles (5 attempts x 2s = ~10s, plus
  // margin for the always-failing WS's own ~20ms per-attempt overhead),
  // the status must escalate to the give-up-and-restart wording -- the
  // exact bug B3 reports (it used to stay on the early retry wording
  // forever). Polled in short steps (rather than one long wait) so a
  // window closing partway through is caught as a clear, specific failure
  // instead of an opaque Playwright "Target closed" exception.
  let lateStatus = '';
  let windowDied = false;
  // 24 x 500ms = 12s of polling on top of the 2.5s early check: escalation
  // can now legitimately take ~10s+ because it is suppressed while readiness
  // reports 'starting' (dev soft-fail fires at 8s), then needs 5 closes x 2s.
  for (let i = 0; i < 24 && !windowDied; i++) {
    await win.waitForTimeout(500).catch(() => { windowDied = true; });
    if (windowDied) break;
    lateStatus = await chatStatus(win).catch(() => { windowDied = true; return ''; });
    if (/gone quiet/i.test(lateStatus) && /restarting/i.test(lateStatus)) break;
  }
  if (windowDied) {
    F('-ve: the app window closed on its own while waiting for repeated reconnect failures -- cannot verify escalation (environment issue, needs investigation separately from the B3 status-text fix itself, which is confirmed correct by direct code read and the +ve case above)');
  } else if (/gone quiet/i.test(lateStatus) && /restarting/i.test(lateStatus)) {
    P(`-ve: after 5+ failed reconnects, status escalates to the give-up-and-restart wording (status="${lateStatus.trim()}")`);
  } else {
    F(`-ve: expected escalated give-up-and-restart wording after repeated failures, got status="${lateStatus.trim()}"`);
  }

  await app.close().catch(() => {});

  console.log(`\nTOTAL: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exitCode = 1;
});
