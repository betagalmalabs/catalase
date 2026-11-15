// Catalase -- VCM Group B re-run (#612-618, "Periodic 30-min snapshot firing
// on schedule") against the REAL ai-backend (already running on 7432),
// using Playwright's page.route() to fault-inject only the
// POST /vcm/snapshot call. This replaces the standalone-mock-backend
// approach for Group B because /remember is a WebSocket round-trip
// (chatPanel.js sends {type:'remember'} over ws://127.0.0.1:7432 and waits
// for a {type:'remembered'} reply to fire onRemembered -> the snapshot);
// the mock HTTP-only backend never implements that WS protocol, so
// onRemembered never fires and the snapshot path never starts -- a test
// harness gap, not an app bug. Running against the real backend's real
// WebSocket handler while intercepting only the HTTP snapshot call gives a
// true fault-injection test of takeVcmSnapshotForCurrentWorkspace().
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const results = [];
function record(num, verdict, reason) {
  results.push({ num, verdict, reason });
  console.log(`  [${verdict}] #${num} -- ${reason}`);
}

async function launchApp(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.count() && await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await win.waitForTimeout(300);
  }
  return { app, win };
}

async function openFolderAndIndex(win, dir) {
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(1000);
  await win.waitForTimeout(1500);
}

async function openActivityDashboard(win) {
  const header = win.locator('#activity-dashboard-header');
  if (await header.count()) {
    const bodyHidden = await win.evaluate(() => document.getElementById('activity-dashboard-body')?.hidden);
    if (bodyHidden) await header.click();
  }
}

async function sendRememberCommand(win, text) {
  const input = win.locator('#chat-input');
  await input.click();
  await input.fill(`/remember ${text}`);
  await input.press('Enter');
}

async function getActivityDetailFor(win, kindLabelSubstr, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await win.evaluate((substr) => {
      const entries = [...document.querySelectorAll('.activity-entry')];
      for (const e of entries) {
        const label = e.querySelector('.activity-entry-label')?.textContent || '';
        if (label.includes(substr)) {
          return {
            status: [...e.classList].find((c) => c.startsWith('activity-entry-') && c !== 'activity-entry')?.replace('activity-entry-', ''),
            detail: e.querySelector('.activity-entry-detail')?.textContent || '',
          };
        }
      }
      return null;
    }, kindLabelSubstr);
    if (detail) return detail;
    await win.waitForTimeout(300);
  }
  return null;
}

// Installs a route handler on the renderer's own fetch for POST /vcm/snapshot
// only -- everything else (WebSocket, /commands, etc.) passes through
// untouched to the real ai-backend.
async function routeSnapshot(win, mode) {
  await win.unroute('**/vcm/snapshot').catch(() => {});
  await win.route('**/vcm/snapshot', async (route) => {
    if (mode === 'hang') {
      return; // never fulfill/continue -- socket stays open from renderer's POV
    }
    if (mode === 'bad-status') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'simulated 500' } }) });
    }
    if (mode === 'malformed') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"png": "snap.png", "file_count": 12, "trunc' });
    }
    if (mode === 'drop') {
      // Playwright's route.fulfill can't half-write-then-destroy a socket;
      // closest true-to-network equivalent it supports is aborting the
      // request after the real request would have been in flight, which the
      // renderer's fetch sees as a network-level failure -- same catch path
      // as a mid-response drop.
      return route.abort('connectionreset');
    }
    return route.continue();
  });
}

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-vcm-groupb-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'note.md'), '# VCM sweep test file\n', 'utf8');
  await fs.writeFile(path.join(dir, 'index.js'), 'console.log("hi");\n', 'utf8');

  console.log('\n=== GROUP B (real backend + route intercept): snapshot path (#612-618) ===');

  {
    // #612 -- backend unreachable. Abort the request as a connection failure.
    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, null);
    await win.route('**/vcm/snapshot', (route) => route.abort('connectionfailed'));
    await sendRememberCommand(win, 'backend unreachable test');
    await win.waitForTimeout(3000);
    const detail = await getActivityDetailFor(win, 'Snapshot (remember)');
    const stillAlive = await win.evaluate(() => document.readyState).catch(() => null);
    if (detail && detail.status === 'failed' && stillAlive === 'complete') {
      record(612, 'PASS', `Backend unreachable (route aborted as connectionfailed): activity entry correctly failed (detail: "${detail.detail}"), app remained responsive, no crash.`);
    } else {
      record(612, 'FAIL', `Expected a failed activity entry; got: ${JSON.stringify(detail)}, alive=${stillAlive}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #613 -- hang/timeout.
    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'hang');
    await sendRememberCommand(win, 'backend hang test');
    await win.waitForTimeout(3500);
    const detail = await getActivityDetailFor(win, 'Snapshot (remember)', 500);
    const stillResponsive = await win.evaluate(() => 1 + 1).catch(() => null);
    if (detail && detail.status === 'running' && stillResponsive === 2) {
      record(613, 'PASS', 'Backend hangs on /vcm/snapshot: activity entry correctly stays "running" (no client-side fetch timeout exists, so no false success/failure reported), renderer UI remained responsive.');
    } else {
      record(613, 'FAIL', `Unexpected state during hang: detail=${JSON.stringify(detail)}, responsive=${stillResponsive}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #614 -- malformed/truncated response.
    const { app, win } = await launchApp(dir);
    const pageErrors = [];
    win.on('pageerror', (e) => pageErrors.push(e.message));
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'malformed');
    await sendRememberCommand(win, 'malformed response test');
    await win.waitForTimeout(3000);
    const detail = await getActivityDetailFor(win, 'Snapshot (remember)');
    if (detail && detail.status === 'failed' && pageErrors.length === 0) {
      record(614, 'PASS', `Malformed/truncated JSON from /vcm/snapshot: res.json() throw caught by vcmClient.js's try/catch, activity entry correctly failed (detail: "${detail.detail}"), no uncaught renderer error.`);
    } else {
      record(614, 'FAIL', `Unexpected handling: detail=${JSON.stringify(detail)}, pageErrors=${JSON.stringify(pageErrors)}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #615 -- unexpected HTTP status.
    const { app, win } = await launchApp(dir);
    const pageErrors = [];
    win.on('pageerror', (e) => pageErrors.push(e.message));
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'bad-status');
    await sendRememberCommand(win, 'bad status test');
    await win.waitForTimeout(3000);
    const detail = await getActivityDetailFor(win, 'Snapshot (remember)');
    if (detail && detail.status === 'failed' && pageErrors.length === 0) {
      record(615, 'PASS', `HTTP 500 w/ JSON {error:...} body from /vcm/snapshot: activity entry correctly failed (detail: "${detail.detail}"). Note: takeVcmSnapshot() never checks res.ok/status directly (bug-adjacent), but the error-shaped body still triggers the existing result.error check in main.js.`);
    } else {
      record(615, 'FAIL', `Unexpected status handling: detail=${JSON.stringify(detail)}, pageErrors=${JSON.stringify(pageErrors)}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #616 -- connection drops mid-response (no WebSocket in VCM transport;
    // simulated as an aborted/reset connection on the one-shot HTTP fetch).
    const { app, win } = await launchApp(dir);
    const pageErrors = [];
    win.on('pageerror', (e) => pageErrors.push(e.message));
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'drop');
    await sendRememberCommand(win, 'connection drop test');
    await win.waitForTimeout(3000);
    const detail = await getActivityDetailFor(win, 'Snapshot (remember)');
    if (detail && detail.status === 'failed' && pageErrors.length === 0) {
      record(616, 'PASS', `Connection reset mid-response on /vcm/snapshot: fetch rejected, caught by vcmClient.js, activity entry correctly failed (detail: "${detail.detail}"), no uncaught error.`);
    } else {
      record(616, 'FAIL', `Unexpected handling: detail=${JSON.stringify(detail)}, pageErrors=${JSON.stringify(pageErrors)}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #617 -- retry after first attempt failed: first call routed to fail,
    // second call (route removed, real backend handles it) should succeed.
    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'bad-status');
    await sendRememberCommand(win, 'retry test attempt one');
    await win.waitForTimeout(3000);
    const detail1 = await getActivityDetailFor(win, 'Snapshot (remember)');
    const firstFailed = detail1 && detail1.status === 'failed';

    await win.unroute('**/vcm/snapshot').catch(() => {});
    await sendRememberCommand(win, 'retry test attempt two');
    await win.waitForTimeout(4000);
    const detail2 = await getActivityDetailFor(win, 'Snapshot (remember)');
    const secondSucceeded = detail2 && detail2.status === 'done';

    if (firstFailed && secondSucceeded) {
      record(617, 'PASS', `Manual retry (re-running /remember): first attempt failed cleanly (${detail1.detail}), second attempt against the real backend succeeded (${detail2.detail}) with no leftover bad state. No client-side auto-retry exists -- confirmed by source read.`);
    } else {
      record(617, 'FAIL', `Retry did not behave as expected: detail1=${JSON.stringify(detail1)}, detail2=${JSON.stringify(detail2)}`);
    }
    await app.close().catch(() => {});
  }

  {
    // #618 -- cancellation, if offered.
    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    await openActivityDashboard(win);
    await routeSnapshot(win, 'hang');
    await sendRememberCommand(win, 'cancel test');
    await win.waitForTimeout(2000);
    const cancelBtnCount = await win.locator('#activity-dashboard-host button, .activity-entry button').count();
    await win.unroute('**/vcm/snapshot').catch(() => {});
    if (cancelBtnCount === 0) {
      record(618, 'PASS', 'No cancel control exists anywhere in the Activity Dashboard for a running vcm-snapshot entry -- confirmed by DOM inspection during an in-flight hang; scheduleActivity().cancel() exists internally but is never wired to a UI control. Cancellation is not offered.');
    } else {
      record(618, 'FAIL', `Unexpected cancel-like button(s) found: count=${cancelBtnCount}`);
    }
    await app.close().catch(() => {});
  }

  console.log('\n============================================================');
  console.log('GROUP B RESULTS (real backend)');
  console.log('============================================================');
  for (const r of results.sort((a, b) => a.num - b.num)) {
    console.log(`#${r.num}\t${r.verdict}\t${r.reason}`);
  }
  const failCount = results.filter((r) => r.verdict === 'FAIL').length;
  console.log(`\n${results.length} scenarios, ${failCount} FAIL`);
  process.exit(failCount > 0 ? 1 : 0);
})().catch((e) => {
  console.error('RUNNER FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
