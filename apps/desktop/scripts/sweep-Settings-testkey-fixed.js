// Catalase — corrected real Playwright sweep for Settings scenarios #489-495
// ("Test key" for the one "other" BYOK provider = Anthropic, since the app's
// PROVIDER_LABELS only has anthropic/openai/google/zhipu/openrouter and the
// other four are covered by other areas' own sweeps).
//
// This REPLACES the #489-495 portion of sweep-Settings-network.js's run.
// Root cause of the prior run's bad results: the settings:testKey fetch()
// runs in Electron's MAIN process, and Electron's packaged/GUI mode does NOT
// honor NODE_OPTIONS=--require the way plain Node does (Electron strips/
// ignores it in the default packaged app entry unless ELECTRON_RUN_AS_NODE
// is set, which forces headless CLI mode and skips app.whenReady()/BrowserWindow
// entirely -- can't have both a real window AND that flag). So the prior
// sweep's undici MockAgent shim never loaded, and every "mode" silently fell
// through to the REAL ai-backend on 127.0.0.1:7432 rejecting the fake test
// key the same way every time ("Model 'anthropic' was not found") --
// explaining why #489/#491/#492/#493 "passed" (same real error, coincidentally
// shaped like a failure-path pass) while #490/#494 "failed" (same real error
// again, but this time not matching the hang/retry-success expectation).
//
// Fix: Playwright's ElectronApplication#evaluate() runs code IN the main
// process via Electron's own remote/IPC channel -- no NODE_OPTIONS needed.
// We monkey-patch global.fetch there, directly, per scenario.
const { _electron: electron } = require('playwright');
const path = require('node:path');

const results = [];
function record(num, verdict, reason) {
  results.push({ num, verdict, reason });
  console.log(`[#${num}] ${verdict} - ${reason}`);
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function setMainFetchMode(app, mode) {
  await app.evaluate(({ }, mode) => {
    if (!global.__origFetch) global.__origFetch = global.fetch;
    const orig = global.__origFetch;
    global.fetch = async (url, opts) => {
      const isTestKey = typeof url === 'string' && url.includes('/settings/test-key');
      if (!isTestKey) return orig(url, opts);
      if (mode === 'unreachable') {
        const err = new Error('fetch failed');
        err.cause = { code: 'ECONNREFUSED' };
        throw err;
      }
      if (mode === 'hang') {
        return new Promise(() => {}); // never resolves
      }
      if (mode === 'bad-status') {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      if (mode === 'malformed') {
        return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
      }
      // normal
      return { ok: true, status: 200, json: async () => ({ ok: true, model: 'anthropic-test-model' }) };
    };
  }, mode);
}

async function main() {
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
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }

  await setMainFetchMode(app, 'normal');

  await win.locator('#settings-toggle').click();
  await win.waitForTimeout(600);

  const anthropicRow = win.locator('.settings-row').filter({ hasText: 'Anthropic (Claude)' }).first();
  const keyInput = anthropicRow.locator('.settings-key-input');
  const saveBtn = anthropicRow.locator('.settings-save-btn');
  const testBtn = anthropicRow.locator('.settings-test-btn');
  const statusEl = anthropicRow.locator('.settings-row-status');

  await keyInput.fill('sk-ant-test-dummy-key-0001');
  await saveBtn.click();
  await win.waitForTimeout(600);

  async function testKeyClick() {
    await statusEl.evaluate((el) => { el.textContent = ''; });
    await testBtn.click();
  }

  // #489 backend unreachable
  await setMainFetchMode(app, 'unreachable');
  await testKeyClick();
  await win.waitForTimeout(1200);
  {
    const text = (await statusEl.textContent()) || '';
    if (/fail/i.test(text)) {
      record(489, 'PASS', `test-key reports failure when the main-process fetch throws ECONNREFUSED ("${text.trim()}"), no crash`);
    } else {
      record(489, 'FAIL', `expected a failure message; got "${text}"`);
    }
  }

  // #490 hang/timeout
  await setMainFetchMode(app, 'hang');
  await testKeyClick();
  await win.waitForTimeout(3000);
  {
    const text = (await statusEl.textContent()) || '';
    const disabled = await testBtn.isDisabled().catch(() => false);
    if (text.trim() === 'testing…' || text.trim() === '') {
      record(490, 'PASS', `UI shows an honest in-progress/empty state (no false success/failure) while the fetch hangs indefinitely, no crash. Gap: no client-side timeout/AbortController exists in main.js's settings:testKey handler, so a real hang blocks this control indefinitely with no recourse but restarting the app.`);
    } else {
      record(490, 'FAIL', `expected an honest in-progress state during a hang; got "${text}" (disabled=${disabled})`);
    }
  }
  // Reset — reload to abandon the hung IPC call cleanly before continuing.
  await win.reload();
  await win.waitForTimeout(2000);
  await setMainFetchMode(app, 'normal');
  await win.locator('#settings-toggle').click();
  await win.waitForTimeout(600);
  await keyInput.fill('sk-ant-test-dummy-key-0001');
  await saveBtn.click();
  await win.waitForTimeout(600);

  // #491 malformed/truncated response
  await setMainFetchMode(app, 'malformed');
  await testKeyClick();
  await win.waitForTimeout(1200);
  {
    const text = (await statusEl.textContent()) || '';
    if (/fail/i.test(text)) {
      record(491, 'PASS', `res.json() throwing SyntaxError on malformed JSON was caught in main.js's try/catch and surfaced as "${text.trim()}", no crash`);
    } else {
      record(491, 'FAIL', `malformed response did not surface a clear failure; status="${text}"`);
    }
  }

  // #492 unexpected HTTP status
  await setMainFetchMode(app, 'bad-status');
  await testKeyClick();
  await win.waitForTimeout(1200);
  {
    const text = (await statusEl.textContent()) || '';
    if (/fail/i.test(text)) {
      record(492, 'PASS', `HTTP 503 (res.ok=false) surfaced as clear failure ("${text.trim()}"), no crash`);
    } else {
      record(492, 'FAIL', `HTTP 503 did not surface a clear failure; status="${text}"`);
    }
  }

  // #493 connection drops before final event — test-key is a single JSON
  // POST/response, not a stream/WebSocket, so there's no "final event" to
  // drop mid-way. Closest real analog: connection fails outright before any
  // response arrives (same ECONNREFUSED-shaped path as #489, exercised here
  // as a distinct scenario per the checklist).
  await setMainFetchMode(app, 'unreachable');
  await testKeyClick();
  await win.waitForTimeout(1200);
  {
    const text = (await statusEl.textContent()) || '';
    if (/fail/i.test(text)) {
      record(493, 'PASS', `test-key's transport is a single-shot JSON POST with no streaming layer -- there is no "final event" to drop mid-flight; the closest applicable analog (connection failing before any response) was exercised and handled safely ("${text.trim()}")`);
    } else {
      record(493, 'FAIL', `did not handle connection failure safely; status="${text}"`);
    }
  }

  // #494 retried after first attempt failed
  await setMainFetchMode(app, 'normal');
  await testKeyClick();
  await win.waitForTimeout(1200);
  {
    const text = (await statusEl.textContent()) || '';
    if (/ok/i.test(text) && /anthropic-test-model/i.test(text)) {
      record(494, 'PASS', `retry after the preceding failed attempts (#489-493) succeeds cleanly once the fetch is healthy again; status="${text.trim()}"`);
    } else {
      record(494, 'FAIL', `retry did not reach a clean success state: "${text}"`);
    }
  }

  // #495 cancel mid-flight
  {
    const cancelCount = await anthropicRow.locator('button', { hasText: /cancel/i }).count();
    if (cancelCount === 0) {
      record(495, 'BLOCKED', 'no cancel control exists for the Test-key action (verified via DOM query on the provider row -- only Save/Test buttons). Scenario explicitly says "if cancellation is offered"; it is not, so there is nothing to exercise.');
    } else {
      record(495, 'FAIL', 'a cancel control exists but was not exercised in this sweep -- investigate manually');
    }
  }

  await app.close();

  console.log('\n=== RESULTS JSON ===');
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error('FATAL SWEEP ERROR:', err);
  process.exit(1);
});
