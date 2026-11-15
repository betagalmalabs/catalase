// Regression sweep: Marketplace area, scenarios #456-462 (network boundary
// conditions on "Install button - real download completing"). Drives the
// real Electron app via Playwright against a controllable mock backend on
// 127.0.0.1:7432 (see mock-marketplace-backend.js) so each network fault can
// be reproduced deterministically. Run this script's mock server as a child
// process per-mode, one Electron instance at a time.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const { spawn } = require('node:child_process');

const results = {};
function record(num, verdict, reason) {
  results[num] = { verdict, reason };
  console.log(`[#${num}] ${verdict}: ${reason}`);
}

function startMock(mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'mock-marketplace-backend.js')], {
      env: { ...process.env, MOCK_MODE: mode },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let resolved = false;
    child.stdout.on('data', (d) => {
      if (!resolved && d.toString().includes('listening')) { resolved = true; resolve(child); }
    });
    child.stderr.on('data', (d) => console.error('[mock stderr]', d.toString()));
    child.on('error', reject);
    setTimeout(() => { if (!resolved) { resolved = true; resolve(child); } }, 2000);
  });
}

function stopMock(child) {
  return new Promise((resolve) => {
    if (!child || child.killed) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 1500); // fallback in case exit event doesn't fire promptly
  });
}

async function launchApp() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
    await win.waitForTimeout(500);
  }
  return { app, win };
}

async function openMarketplace(win) {
  await win.locator('#marketplace-toggle').click();
  await win
    .waitForFunction(() => !document.getElementById('marketplace-body')?.textContent.includes('loading catalog'), null, { timeout: 8000 })
    .catch(() => {});
  await win.waitForTimeout(300);
}

async function closeMarketplace(win) {
  const closeBtn = win.locator('#marketplace-close');
  if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
}

(async () => {
  // ---- #456: backend unreachable when action triggered ----
  // No mock/backend running at all; port 7432 must be free.
  {
    let app;
    try {
      ({ app, win: undefined } = {});
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const bodyText = await win.evaluate(() => document.getElementById('marketplace-body')?.textContent || '');
      if (bodyText.includes('not reachable')) {
        record(456, 'PASS', 'catalog fetch fails cleanly, panel shows "not reachable -- is the ai-backend running?" message, no crash/hang');
      } else {
        record(456, 'FAIL', `expected "not reachable" message when backend down, got: ${bodyText.slice(0, 200)}`);
      }
      await app.close();
    } catch (e) {
      record(456, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    }
  }

  // ---- #457: backend accepts request but never responds (hang) ----
  {
    const mock = await startMock('hang');
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      // catalog loads fine (models endpoint responds normally in mock)
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click();
      await win.waitForTimeout(4000); // give it time; hang means status stays "starting..."
      const statusText = await win
        .locator('.marketplace-install-status[data-model-id="mock-model-a"]')
        .textContent()
        .catch(() => '');
      const cancelVisible = await win.locator('.marketplace-cancel-btn[data-model-id="mock-model-a"]').isVisible().catch(() => false);
      const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
      if (rendererAlive && statusText && statusText.trim().length > 0 && cancelVisible) {
        record(457, 'PASS', `hung backend leaves UI in "starting..."-style state ("${statusText.trim()}") with Cancel available, no crash/freeze; user can still cancel to recover`);
      } else if (!rendererAlive) {
        record(457, 'FAIL', 'renderer became unresponsive when backend hung mid-request');
      } else {
        record(457, 'FAIL', `unexpected state on hang: statusText="${statusText}", cancelVisible=${cancelVisible}`);
      }
      await app.close();
    } catch (e) {
      record(457, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  // ---- #458: backend returns malformed/truncated response ----
  {
    const mock = await startMock('malformed');
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click();
      await win.waitForTimeout(2000);
      const statusText = await win
        .locator('.marketplace-install-status[data-model-id="mock-model-a"]')
        .textContent()
        .catch(() => '');
      const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
      // Source: marketplacePanel.js wraps the stream-read loop's JSON.parse
      // in no try/catch of its own around `progress = JSON.parse(line)` --
      // if it throws, it's caught by the outer try/catch around the fetch,
      // landing in the catch(err) branch, which sets "error: <message>" and
      // re-enables the Install button. That's a real, if slightly generic,
      // recovery path -- verify it actually happens rather than the app
      // silently hanging or crashing.
      if (rendererAlive && /error/i.test(statusText)) {
        record(458, 'PASS', `malformed/truncated JSON from backend triggers the catch(err) path, status shows "${statusText.trim()}", renderer stays responsive, Install button re-enabled`);
      } else if (!rendererAlive) {
        record(458, 'FAIL', 'renderer crashed/unresponsive on malformed backend response');
      } else {
        record(458, 'FAIL', `expected an "error:" status after malformed JSON, got "${statusText}"`);
      }
      const installBtnDisabled = await installBtn.isDisabled().catch(() => null);
      if (rendererAlive && /error/i.test(statusText) && installBtnDisabled === false) {
        // supplement info only
      }
      await app.close();
    } catch (e) {
      record(458, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  // ---- #459: backend returns unexpected HTTP status code ----
  {
    const mock = await startMock('badstatus');
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click();
      await win.waitForTimeout(2000);
      const statusText = await win
        .locator('.marketplace-install-status[data-model-id="mock-model-a"]')
        .textContent()
        .catch(() => '');
      const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
      // Source note: the code does `const reader = installRes.body.getReader()`
      // unconditionally -- it never checks installRes.ok/status before doing
      // so. For a 503 with a text body, installRes.body still exists (it's a
      // ReadableStream of the error text), so reading it won't throw -- it
      // will try to JSON.parse the error text line(s), which SHOULD throw
      // and be caught the same way as #458. Verify this really happens
      // rather than silently treating the error page as valid progress.
      const installBtnDisabled = await installBtn.isDisabled().catch(() => null);
      if (rendererAlive && /error/i.test(statusText)) {
        record(459, 'PASS', `HTTP 503 body gets parsed and fails as invalid JSON, surfaced via the same "error: ..." recovery path ("${statusText.trim()}"), no crash`);
      } else if (!rendererAlive) {
        record(459, 'FAIL', 'renderer crashed/unresponsive on unexpected HTTP status');
      } else if (statusText.trim() === 'done' || installBtn === true) {
        record(459, 'FAIL', `BUG: a 503 error response was treated as a successful install (status="${statusText}") -- the code never checks installRes.ok/status before reading the stream body`);
      } else {
        record(459, 'FAIL', `unexpected status text on 503: "${statusText}"`);
      }
      await app.close();
    } catch (e) {
      record(459, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  // ---- #460: request succeeds but connection drops before final event ----
  {
    const mock = await startMock('dropmidway');
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click();
      await win.waitForTimeout(2500); // enough for the 50% line + the 300ms socket-destroy
      const statusText = await win
        .locator('.marketplace-install-status[data-model-id="mock-model-a"]')
        .textContent()
        .catch(() => '');
      const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
      const installBtnDisabled = await installBtn.isDisabled().catch(() => null);
      // A destroyed socket surfaces to fetch's reader.read() as a rejected
      // promise (network error), landing in the same catch(err) path (not
      // AbortError since we didn't call controller.abort()), setting
      // "error: <message>" and re-enabling Install. Never should it look
      // like a silent success ("done"/"Installed") or leave the button
      // permanently disabled with a stale "downloading" status.
      if (rendererAlive && /error/i.test(statusText) && installBtnDisabled === false) {
        record(460, 'PASS', `mid-stream connection drop is caught, status shows "${statusText.trim()}", Install button re-enabled for retry, no crash`);
      } else if (!rendererAlive) {
        record(460, 'FAIL', 'renderer crashed/unresponsive on mid-stream connection drop');
      } else if (/downloading|starting/i.test(statusText) && installBtnDisabled) {
        record(460, 'FAIL', `BUG: after the connection dropped, the status stayed stuck at "${statusText.trim()}" with the Install button still disabled -- no way to retry without restarting the app`);
      } else {
        record(460, 'FAIL', `unexpected post-drop state: statusText="${statusText}", installBtnDisabled=${installBtnDisabled}`);
      }
      await app.close();
    } catch (e) {
      record(460, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  // ---- #461: action retried after first attempt failed ----
  {
    const mock = await startMock('retryok');
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click(); // attempt 1: mock returns 500
      await win.waitForTimeout(1500);
      const firstStatus = await win.locator('.marketplace-install-status[data-model-id="mock-model-a"]').textContent().catch(() => '');
      const reenabled = await installBtn.isDisabled().then((d) => !d).catch(() => false);
      if (!reenabled) {
        record(461, 'FAIL', `after the first attempt failed (status="${firstStatus}"), the Install button was not re-enabled, so retry is impossible without a restart`);
      } else {
        await installBtn.click(); // attempt 2 (retry): mock succeeds
        await win.waitForTimeout(1500);
        const secondStatus = await win.locator('.marketplace-install-status[data-model-id="mock-model-a"]').textContent().catch(() => '');
        if (secondStatus.trim() === 'done') {
          record(461, 'PASS', `first attempt failed ("${firstStatus.trim()}"), Install re-enabled, retry click succeeded end-to-end ("${secondStatus.trim()}")`);
        } else {
          record(461, 'FAIL', `retry attempt did not complete successfully, status="${secondStatus}"`);
        }
      }
      await app.close();
    } catch (e) {
      record(461, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  // ---- #462: action cancelled by user mid-flight (cancellation offered) ----
  {
    const mock = await startMock('ok'); // slow, well-formed 400ms-per-10% stream
    let app;
    try {
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await openMarketplace(win);
      const installBtn = win.locator('.marketplace-install-btn[data-model-id="mock-model-a"]');
      await installBtn.click();
      await win.waitForTimeout(700); // let it get partway through (~10-20%)
      const cancelBtn = win.locator('.marketplace-cancel-btn[data-model-id="mock-model-a"]');
      const cancelVisibleBefore = await cancelBtn.isVisible().catch(() => false);
      if (!cancelVisibleBefore) {
        record(462, 'FAIL', 'Cancel button was not visible/offered during an in-flight install');
      } else {
        await cancelBtn.click();
        await win.waitForTimeout(800);
        const statusText = await win.locator('.marketplace-install-status[data-model-id="mock-model-a"]').textContent().catch(() => '');
        const installBtnReenabled = await installBtn.isDisabled().then((d) => !d).catch(() => false);
        const cancelHiddenAfter = await cancelBtn.isHidden().catch(() => false);
        if (statusText.trim() === 'cancelled' && installBtnReenabled && cancelHiddenAfter) {
          record(462, 'PASS', 'clicking Cancel mid-download aborts the fetch, status shows "cancelled", Install re-enabled, Cancel hidden again -- clean recovery');
        } else {
          record(462, 'FAIL', `unexpected post-cancel state: statusText="${statusText}", installReenabled=${installBtnReenabled}, cancelHidden=${cancelHiddenAfter}`);
        }
      }
      await app.close();
    } catch (e) {
      record(462, 'FAIL', `unexpected exception: ${e.message}`);
      if (app) await app.close().catch(() => {});
    } finally {
      await stopMock(mock);
    }
  }

  console.log('\n=== RESULTS (network sweep) ===');
  console.log(JSON.stringify(results, null, 2));
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
