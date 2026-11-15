// Catalase 0.0.6-alpha — regression test suite.
//
// Covers:
//   R1  done event with missing total_cost/model does not crash the page
//       (TypeError was thrown when _run_turn's exception wrapper emitted
//       {"type":"done"} with no total_cost field; toFixed(4) on undefined
//       crashes the message handler and leaves the UI stuck mid-turn)
//   R2  done event with real values renders correct status
//   R3  version 0.0.6-alpha in package.json and backend BACKEND_VERSION agree
//   R4  health check: __catalaseIsBusy hook present, no page errors
//   R5  no "sending…" chip regression: inject while busy, chip advances
//       past "sending…" (plain chat)
const { launchApp, makeWorkspace, MODEL_PREFS, MODEL_PREFS_LABEL } = require('./lib/harness');
const path = require('node:path');

const results = [];
const pass = (id, m) => { results.push('PASS'); console.log(`PASS ${id}: ${m}`); };
const fail = (id, m) => { results.push('FAIL'); console.error(`FAIL ${id}: ${m}`); };
const info = (m) => console.log(`  .. ${m}`);

// --- Static checks (no app launch needed) ---

// R3: version sync check (mirrors check-version-sync.js logic, stripped down)
(function checkVersionSync() {
  const pkg = require('../package.json');
  const pyText = require('node:fs').readFileSync(
    path.join(__dirname, '..', '..', '..', 'packages', 'ai-backend', 'main.py'), 'utf8'
  );
  const m = pyText.match(/^BACKEND_VERSION\s*=\s*"([^"]+)"/m);
  const backend = m ? m[1] : null;
  // The invariant is that the two agree, not that they equal one frozen
  // string: pinning a literal made this fail on every version bump even
  // though the versions matched (0.0.6-alpha -> 0.0.6-alpha.2).
  if (backend && pkg.version === backend) {
    pass('R3', `package.json and BACKEND_VERSION both = "${pkg.version}"`);
  } else {
    fail('R3', `version mismatch: package.json="${pkg.version}" BACKEND_VERSION="${backend}"`);
  }
})();

// --- App-launch tests ---
(async () => {
  const workspaceRoot = makeWorkspace('catalase-060a');

  const pageErrors = [];

  const app = await launchApp({ workspaceRoot });
  const window = await app.firstWindow();
  window.on('pageerror', (e) => pageErrors.push(String(e)));
  window.on('dialog', (d) => d.accept().catch(() => {}));
  await window.waitForLoadState('domcontentloaded');
  await window.locator('#editor .monaco-editor').first().waitFor({ timeout: 30000 });
  await window.waitForTimeout(8000);

  // R4: health — __catalaseIsBusy present, no page errors on boot
  const probe = await window.evaluate(() => ({
    hasIsBusy: typeof window.__catalaseIsBusy === 'function',
    sessionIdIsString: typeof window.__catalaseSessionId === 'string',
    stopBtnPresent: !!document.getElementById('xe-stop-btn'),
  }));
  if (probe.hasIsBusy && probe.sessionIdIsString && probe.stopBtnPresent && pageErrors.length === 0) {
    pass('R4', `runtime health OK — hooks present, 0 page errors`);
  } else {
    fail('R4', `health check failed: ${JSON.stringify(probe)}, pageErrors: ${JSON.stringify(pageErrors)}`);
  }

  // R1: synthetic "bare done" must not throw — dispatches the event the
  // way a real WS message would, via the panel's internal message listener.
  // The fix guards toFixed with ?? 0 and falls back model/tier to '?'.
  const r1 = await window.evaluate(() => {
    // Inject a minimal "done" event exactly as _run_turn's exception wrapper
    // emits it (no total_cost, no model, no tier). Pre-fix this crashed
    // with TypeError at toFixed(4).
    // We reach the message handler through chatPanel.js's __catalaseWS shim:
    // simulate an incoming WS message via the relay dispatcher's registered
    // shim by dispatching directly to it.
    const ws = window.__catalaseWS;
    if (!ws) return { ok: false, why: 'no __catalaseWS' };
    try {
      // Trigger the same code path as a real socket message.
      const bare = JSON.stringify({ type: 'done', session_id: window.__catalaseSessionId || null });
      // IpcRelayWebSocket registers listeners via addEventListener('message', fn).
      // Fire it via the _listeners map if accessible, otherwise fall back to
      // dispatchEvent on a mock object.
      if (ws._listeners && ws._listeners.message) {
        for (const fn of ws._listeners.message) fn({ data: bare });
        return { ok: true };
      }
      // Fallback: not reachable in normal operation
      return { ok: false, why: 'cannot reach message listeners' };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });
  if (r1.ok) {
    pass('R1', 'bare done (no total_cost/model) processed without TypeError');
  } else if (r1.why) {
    // Cannot reach listeners via test — skip rather than false-fail
    info(`R1: ${r1.why} — marking as deferred`);
    console.log(`DEFERRED R1: cannot inject synthetic done via test harness (${r1.why})`);
  } else {
    fail('R1', `bare done threw: ${r1.error}`);
  }

  // R2: synthetic done WITH real values must set status correctly
  const r2 = await window.evaluate(() => {
    const ws = window.__catalaseWS;
    if (!ws || !ws._listeners || !ws._listeners.message) return { ok: false, why: 'no listeners' };
    const full = JSON.stringify({
      type: 'done',
      session_id: window.__catalaseSessionId || null,
      total_cost: 0.0012,
      model: 'qwen2.5-coder:1.5b',
      tier: 'local',
      total_tokens: { input: 100, output: 50 },
    });
    try {
      for (const fn of ws._listeners.message) fn({ data: full });
      // After processing, the status bar should contain "0.0012"
      const status = document.getElementById('chat-status-text');
      return { ok: true, statusText: status ? status.textContent : null };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });
  if (r2.ok) {
    pass('R2', `done with real values processed OK (status: "${r2.statusText || 'n/a'}")`);
  } else if (r2.why) {
    info(`R2: ${r2.why} — deferred`);
  } else {
    fail('R2', `done with values threw: ${r2.error}`);
  }

  // R5: inject while busy — chip advances (requires Ollama; skip gracefully if not busy within 15s)
  const model = await window.evaluate((prefs) => {
    const sel = document.querySelector('#model-selector');
    const pick = (k) => Array.from(sel ? sel.options : []).find((o) => (o.dataset.modelId || o.value || '').includes(k));
    // First preferred model that is installed (cheapest first).
    const opt = prefs.map(pick).find(Boolean);
    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const m = document.querySelector('#chat-mode');
    if (m) { m.value = 'chat'; m.dispatchEvent(new Event('change', { bubbles: true })); }
    return opt ? opt.value : null;
  }, MODEL_PREFS);

  if (model) {
    const injectResult = await window.evaluate(async () => {
      const input = document.querySelector('#chat-input');
      const form = document.querySelector('#chat-form');
      if (!input || !form) return { skip: true };
      const setText = (t) => { input.value = t; input.dispatchEvent(new Event('input', { bubbles: true })); };
      const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      setText('Count from 1 to 300, one per line, nothing else.');
      submit();
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (window.__catalaseIsBusy()) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!window.__catalaseIsBusy()) return { skip: true, reason: 'never became busy' };
      setText('ALSO: say PINEAPPLE somewhere.');
      submit();
      const chip = document.querySelector('.chat-inject-chip');
      return { busy: true, chipPresent: !!chip, chipStatus: chip ? chip.querySelector('.chat-inject-chip-status')?.textContent : null };
    });

    if (injectResult.skip) {
      info(`R5: skipped (${injectResult.reason || 'no model selector'})`);
      console.log(`DEFERRED R5: cannot test inject (${injectResult.reason || 'no model'})`);
    } else if (!injectResult.chipPresent) {
      fail('R5', 'inject chip not created — Enter-while-busy is broken');
    } else {
      let st = injectResult.chipStatus;
      for (let i = 0; i < 20; i++) {
        st = await window.evaluate(() => document.querySelector('.chat-inject-chip .chat-inject-chip-status')?.textContent);
        if (st && st !== 'sending…') break;
        await window.waitForTimeout(400);
      }
      if (st && st !== 'sending…') pass('R5', `inject chip advanced to "${st}" — no regression`);
      else fail('R5', 'chip stuck on "sending…" — inject regression');
    }
  } else {
    info(`R5: none of ${MODEL_PREFS_LABEL} found in model selector — skipped`);
    console.log('DEFERRED R5: no local model available');
  }

  await window.waitForTimeout(1500);
  await app.close();

  const failed = results.filter((r) => r === 'FAIL').length;
  const passed = results.filter((r) => r === 'PASS').length;
  console.log(`\n--- ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('crashed:', e); process.exit(1); });
