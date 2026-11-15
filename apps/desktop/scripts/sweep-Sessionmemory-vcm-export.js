// Sweep: "Session memory" area (7 scenarios, #688-694), scenarios_by_area.json.
// Control/Feature under test: "/session/memory/export trigger" — mapped to the
// real closest feature in this codebase: the Visual Context Memory (VCM)
// snapshot export, POST http://127.0.0.1:7432/vcm/snapshot, fired from
// renderer/src/vcmClient.js's takeVcmSnapshot(), wrapped by
// takeVcmSnapshotForCurrentWorkspace() in main.js which reports outcome via
// the Agent Activity Log (activityLog.js / activityDashboard.js,
// kind: 'vcm-snapshot').
//
// Real Electron app, real Chromium page.route() interception of the real
// fetch() the renderer makes to 127.0.0.1:7432 (no mock server needed —
// route() intercepts before the request leaves the renderer process).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const results = {};
const P = (num, m) => { console.log(`  PASS  #${num}  ${m}`); pass++; results[num] = { verdict: 'PASS', reason: m }; };
const F = (num, m) => { console.log(`  FAIL  #${num}  ${m}`); fail++; results[num] = { verdict: 'FAIL', reason: m }; };
const B = (num, m) => { console.log(`  BLOCKED  #${num}  ${m}`); results[num] = { verdict: 'BLOCKED', reason: m }; };

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  app.process().stdout.on('data', (d) => console.log('  [MAIN stdout]', d.toString().trim()));
  app.process().stderr.on('data', (d) => console.error('  [MAIN stderr]', d.toString().trim()));
  app.on('window', (page) => console.log('  [DIAG] new window event, url so far:', page.url()));
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, dir);
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  win.on('crash', () => console.error('  [DIAG] renderer page CRASHED'));
  win.on('close', () => console.error('  [DIAG] renderer window CLOSED unexpectedly'));
  win.on('pageerror', (err) => console.error('  [DIAG] pageerror:', err.message));
  win.on('console', (msg) => console.log('  [PAGE console]', msg.type(), msg.text()));
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
    await win.waitForTimeout(500);
  }
  return { app, win };
}

// Reads the current Agent Activity Log 'vcm-snapshot' entries directly from
// module state via the same window.__catalase* test-hook convention already
// used elsewhere in this app (window.__catalaseTakeVcmSnapshot etc.) — here
// we drive the real onRemembered() callback path (which DOES go through
// activityLog, unlike the raw window.__catalaseTakeVcmSnapshot hook) by
// issuing a real /remember chat command, then read the dashboard DOM.
async function sendRemember(win, fact) {
  const input = win.locator('#chat-input');
  await input.click();
  await input.fill(`/remember ${fact}`);
  await input.press('Enter');
}

async function waitForChatConnected(win, timeoutMs = 15000) {
  try {
    await win.waitForFunction(
      () => document.getElementById('chat-status')?.textContent?.includes('connected'),
      null,
      { timeout: timeoutMs }
    );
    return true;
  } catch {
    return false;
  }
}

async function waitForVcmEntryDone(win, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await win.evaluate(() => {
      const list = document.getElementById('activity-list-completed');
      if (!list) return null;
      const entries = [...list.querySelectorAll('.activity-entry')];
      // activityLog.js sorts completed entries descending by finishedAt, so
      // index 0 is always the newest -- correct as originally written.
      const vcm = entries.find((e) => e.textContent.includes('VCM Snapshot'));
      if (!vcm) return null;
      return {
        failed: vcm.classList.contains('activity-entry-failed'),
        done: vcm.classList.contains('activity-entry-done'),
        text: vcm.textContent,
      };
    });
    if (state) return state;
    await win.waitForTimeout(300);
  }
  return null;
}

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-sessionmem-sweep-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'note.md'), '# Session memory sweep test file\n', 'utf8');

  const { app, win } = await launch(dir);

  try {
    await win.locator('#file-tree-open-btn').click();
    await win.waitForTimeout(1500);

    const connected = await waitForChatConnected(win, 15000);
    console.log(`  chat WebSocket connected: ${connected}`);
    if (!connected) {
      throw new Error('Chat WebSocket never reached "connected" status — cannot exercise /remember-driven VCM export at all. Aborting sweep (this would be an infra/setup issue, not a per-scenario result).');
    }

    // Sanity: confirm the activity dashboard host exists and the vcm client
    // reaches a real ai-backend under normal conditions before we start
    // injecting failures — otherwise a false PASS/FAIL could just mean the
    // dashboard selector is wrong, not that the feature behaves correctly.
    console.log('\n== Baseline: normal snapshot succeeds against real backend ==');
    await sendRemember(win, 'Baseline sanity check fact for VCM export sweep');
    const baseline = await waitForVcmEntryDone(win, 15000);
    if (baseline) {
      console.log(`  baseline entry: failed=${baseline.failed} done=${baseline.done} text="${baseline.text.replace(/\s+/g, ' ').trim()}"`);
    } else {
      console.log('  baseline: no vcm-snapshot entry appeared within 15s (backend may be slow/absent) — proceeding, later scenarios use route() interception regardless of baseline outcome');
    }

    // ---- #688: backend unreachable when the action is triggered ----
    console.log('\n== #688: backend unreachable ==');
    await win.route('**/vcm/snapshot', (route) => route.abort('connectionrefused'));
    await sendRemember(win, 'Fact while backend is unreachable (688)');
    const r688 = await waitForVcmEntryDone(win, 8000);
    if (!r688) {
      F(688, 'No activity-log entry appeared at all for vcm-snapshot after abort — silent failure, no user-visible feedback');
    } else if (r688.failed) {
      P(688, `Snapshot correctly reported as failed when backend unreachable (entry: "${r688.text.replace(/\s+/g, ' ').trim()}")`);
    } else {
      F(688, `Snapshot reported done=true despite connection being aborted — false success (entry: "${r688.text.replace(/\s+/g, ' ').trim()}")`);
    }
    // Confirm app itself did not crash/freeze
    const stillResponsive688 = await win.evaluate(() => !!document.getElementById('chat-input')).catch(() => false);
    stillResponsive688 ? P('688b', 'App remained responsive (no crash) after backend-unreachable snapshot attempt') : F('688b', 'App became unresponsive after backend-unreachable snapshot attempt');
    await win.unroute('**/vcm/snapshot').catch(() => {});

    // ---- #689: backend accepts but never responds (hang/timeout) ----
    console.log('\n== #689: backend hangs, never responds ==');
    // Bounded "hang": holds the request open for 20s (much longer than any
    // reasonable client timeout would be) then aborts it, rather than never
    // resolving at all -- an unbounded hold risked leaving an in-flight
    // route handler alive past app teardown, which is what produced the
    // page/context-closed crash on the first run of this script.
    await win.route('**/vcm/snapshot', async (route) => {
      await new Promise((r) => setTimeout(r, 20000));
      await route.abort('timedout').catch(() => {});
    });
    await sendRemember(win, 'Fact while backend hangs and never responds (689)');
    await win.waitForTimeout(6000); // give the app a chance to either timeout or hang itself
    const stillResponsive689 = await win.evaluate(() => !!document.getElementById('chat-input')).catch(() => false);
    const r689 = await waitForVcmEntryDone(win, 2000);
    if (!stillResponsive689) {
      F(689, 'App UI became unresponsive while waiting on a hung /vcm/snapshot request');
    } else if (r689 && r689.failed) {
      P(689, `App has a client-side timeout: hung request eventually reported failed (entry: "${r689.text.replace(/\s+/g, ' ').trim()}")`);
    } else if (r689 && r689.done) {
      F(689, 'Snapshot reported done=true despite the request never actually receiving a response — false success');
    } else {
      // No entry yet after 6s+2s -- request is (as expected) still "running" since fetch() has no
      // explicit timeout/AbortController in vcmClient.js. Verify it's stuck running, not silently dropped.
      const runningState = await win.evaluate(() => {
        const list = document.getElementById('activity-list-running');
        const entries = list ? [...list.querySelectorAll('.activity-entry')] : [];
        return entries.some((e) => e.textContent.includes('VCM Snapshot'));
      });
      if (runningState) {
        F(689, 'fetch() in vcmClient.js has no timeout/AbortController — a hung backend leaves the snapshot activity stuck "running" indefinitely with no way for the user to know it will never finish (app itself stays responsive, but this action never resolves)');
      } else {
        F(689, 'No activity entry found in running, done, or failed state after backend hang -- request state untracked/lost');
      }
    }
    await win.unroute('**/vcm/snapshot').catch(() => {});
    // Let the bounded 20s hang timer (registered above) actually fire and
    // resolve before moving on, so no in-flight route handler is still
    // pending when later scenarios register their own routes or when the
    // app is closed at the end of the script.
    await win.waitForTimeout(16000);

    // ---- #690: malformed/truncated response ----
    console.log('\n== #690: malformed/truncated JSON response ==');
    await win.route('**/vcm/snapshot', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{"file_count": 12, "truncated_garbage_no_closing',
    }));
    await sendRemember(win, 'Fact while backend returns malformed JSON (690)');
    const r690 = await waitForVcmEntryDone(win, 8000);
    if (!r690) {
      F(690, 'No activity-log entry appeared after malformed JSON response — the res.json() parse failure is not caught (vcmClient.js only catches network-level fetch() rejection, not res.json() parse errors), so the surrounding async function throws unhandled');
    } else if (r690.failed) {
      P(690, `Malformed JSON correctly surfaced as a failed snapshot (entry: "${r690.text.replace(/\s+/g, ' ').trim()}")`);
    } else {
      F(690, `Malformed JSON response reported done=true — should have failed (entry: "${r690.text.replace(/\s+/g, ' ').trim()}")`);
    }
    const stillResponsive690 = await win.evaluate(() => !!document.getElementById('chat-input')).catch(() => false);
    stillResponsive690 ? P('690b', 'App remained responsive after malformed JSON response') : F('690b', 'App became unresponsive after malformed JSON response');
    await win.unroute('**/vcm/snapshot').catch(() => {});

    // ---- #691: unexpected HTTP status code ----
    console.log('\n== #691: unexpected HTTP status (500) ==');
    await win.route('**/vcm/snapshot', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'Internal Server Error (simulated)' }),
    }));
    await sendRemember(win, 'Fact while backend returns HTTP 500 (691)');
    const r691 = await waitForVcmEntryDone(win, 8000);
    if (!r691) {
      F(691, 'No activity-log entry appeared for an HTTP 500 response');
    } else if (r691.failed) {
      P(691, `HTTP 500 correctly reported as failed (entry: "${r691.text.replace(/\s+/g, ' ').trim()}")`);
    } else {
      F(691, `HTTP 500 response reported done=true — takeVcmSnapshot() never checks res.ok/res.status, only whether fetch() itself threw, so a 500 with valid JSON body is treated as success (entry: "${r691.text.replace(/\s+/g, ' ').trim()}")`);
    }
    await win.unroute('**/vcm/snapshot').catch(() => {});

    // ---- #692: connection drops before final event (mid-response) ----
    console.log('\n== #692: connection drops mid-response ==');
    await win.route('**/vcm/snapshot', (route) => route.abort('connectionreset'));
    await sendRemember(win, 'Fact while connection resets mid-flight (692)');
    const r692 = await waitForVcmEntryDone(win, 8000);
    if (!r692) {
      F(692, 'No activity-log entry appeared after a mid-flight connection reset');
    } else if (r692.failed) {
      P(692, `Connection reset correctly reported as failed (entry: "${r692.text.replace(/\s+/g, ' ').trim()}")`);
    } else {
      F(692, `Connection reset reported done=true — false success (entry: "${r692.text.replace(/\s+/g, ' ').trim()}")`);
    }
    const stillResponsive692 = await win.evaluate(() => !!document.getElementById('chat-input')).catch(() => false);
    stillResponsive692 ? P('692b', 'App remained responsive after mid-flight connection reset') : F('692b', 'App became unresponsive after mid-flight connection reset');
    await win.unroute('**/vcm/snapshot').catch(() => {});

    // ---- #693: retried after first attempt failed ----
    console.log('\n== #693: retry after prior failure ==');
    let attempt = 0;
    await win.route('**/vcm/snapshot', (route) => {
      attempt += 1;
      if (attempt === 1) {
        route.abort('connectionrefused');
      } else {
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ file_count: 3 }) });
      }
    });
    await sendRemember(win, 'Fact for first (failing) attempt (693)');
    const firstAttempt = await waitForVcmEntryDone(win, 8000);
    // Second /remember simulates the user retrying the action manually.
    await sendRemember(win, 'Fact for retried attempt (693)');
    await win.waitForTimeout(1500);
    const secondAttempt = await win.evaluate(() => {
      const list = document.getElementById('activity-list-completed');
      const entries = list ? [...list.querySelectorAll('.activity-entry')] : [];
      const vcmEntries = entries.filter((e) => e.textContent.includes('VCM Snapshot'));
      return vcmEntries.length >= 2 ? { count: vcmEntries.length, firstIsDone: vcmEntries[vcmEntries.length - 1].classList.contains('activity-entry-done') || vcmEntries[vcmEntries.length - 1].classList.contains('activity-entry-failed'), secondClasses: vcmEntries[0].className } : { count: vcmEntries.length };
    });
    if (attempt >= 2 && firstAttempt && firstAttempt.failed && secondAttempt.count >= 2 && secondAttempt.secondClasses.includes('done')) {
      P(693, `Retry after failure works correctly: first attempt failed, retry succeeded, both tracked as separate activity entries (${secondAttempt.count} vcm-snapshot entries total)`);
    } else {
      F(693, `Retry-after-failure did not behave as expected: attempts made=${attempt}, firstAttempt=${JSON.stringify(firstAttempt)}, secondAttempt=${JSON.stringify(secondAttempt)}`);
    }
    await win.unroute('**/vcm/snapshot').catch(() => {});

    // ---- #694: cancelled by the user mid-flight, if cancellation is offered ----
    console.log('\n== #694: mid-flight cancellation ==');
    // Source review (main.js, chatPanel.js, activityDashboard.js,
    // vcmClient.js): the VCM snapshot export has exactly three triggers —
    // periodic timer, on-close (beforeunload), and /remember in chat — and
    // none of them offer a cancel affordance. activityDashboard.js's entry
    // rendering (renderEntry()) has no cancel button, only a static progress
    // bar. This is a genuine "not offered" case per the scenario's own
    // wording ("if cancellation is offered"), not an infra gap — verified by
    // reading all the reachable UI code paths, not by inability to test.
    const cancelAffordanceCount = await win.evaluate(() => {
      return document.querySelectorAll('[class*="activity"] button, [class*="activity"] [class*="cancel"]').length;
    });
    if (cancelAffordanceCount === 0) {
      P(694, 'No cancellation affordance exists for the VCM snapshot export action (verified via DOM: zero buttons/cancel elements in the activity dashboard) — scenario is conditional ("if cancellation is offered") and correctly does not apply; nothing to fail since no false "cancel" promise is made anywhere in the UI');
    } else {
      F(694, `Found ${cancelAffordanceCount} button-like element(s) inside activity dashboard but cancellation was not exercised/verified — needs follow-up`);
    }

  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\n============================================================`);
  console.log(`  ${pass} passed, ${fail} failed`);
  console.log('  Results by scenario #:', JSON.stringify(results, null, 2));
  console.log(`============================================================`);
})();
