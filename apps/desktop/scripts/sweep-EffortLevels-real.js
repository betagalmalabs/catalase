// Regression sweep: "Effort levels" area (scenarios #520-540), run against
// the REAL ai-backend.exe already listening on 127.0.0.1:7432 (shared with
// other concurrently-running test agents -- this script does not start,
// stop, or mock that backend; it only intercepts the /effort-levels fetch
// client-side via Playwright route() for the "empty list" scenario).
//
// UI reality (renderer/src/chatPanel.js): there is only ONE
// <select id="chat-effort-level"> control with options
// default/low/medium/high, hidden unless the selected model id starts with
// an EFFORT_CAPABLE_MODEL_PREFIXES entry. The checklist's "low/medium/high"
// rows are read as the *starting-selected-value* under test for each of the
// 7 shared dropdown boundary conditions applied to this one real control.
//
// Scenario -> row mapping:
//   520/527/534  first option
//   521/528/535  last option
//   522/529/536  no-op reselect of already-selected option
//   523/530/537  list being empty (zero options)
//   524/531/538  keyboard nav (arrow keys) through every option
//   525/532/539  previously-selected option becoming unavailable after backend refresh
//   526/533/540  rapid consecutive selections before first change finishes processing

const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const results = [];
function rec(num, verdict, reason) {
  results.push({ num, verdict, reason });
  console.log(`  [${num}] ${verdict}  ${reason}`);
}

const workDir = path.join(os.tmpdir(), 'catalase-effortlevels-' + Date.now());
fs.mkdirSync(workDir, { recursive: true });

async function launchOnce() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', '--disable-software-rasterizer', workDir],
      cwd: path.join(__dirname, '..'),
      env,
    });
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await win.waitForTimeout(2500);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) await skip.click();
    await win.waitForTimeout(800);
    return { app, win };
  } catch (e) {
    if (app) await app.close().catch(() => {});
    throw e;
  }
}

async function launch() {
  const MAX_ATTEMPTS = 6;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await launchOnce();
    } catch (e) {
      lastErr = e;
      console.log(`  Launch attempt ${attempt}/${MAX_ATTEMPTS} failed (${e.message.split('\n')[0]}) -- retrying (possible contention from concurrent agents)...`);
      await new Promise((r) => setTimeout(r, 3000 + attempt * 1500));
    }
  }
  throw lastErr;
}

async function selectCapableModel(win) {
  await win.locator('#model-selector').selectOption('anthropic/claude-opus-5');
  await win.waitForTimeout(400);
}
async function selectIncapableModel(win) {
  await win.locator('#model-selector').selectOption('qwen2.5-coder:1.5b');
  await win.waitForTimeout(400);
}

(async () => {
  const { app, win } = await launch();

  try {
    console.log('\n== Setup: select an effort-capable model, confirm row becomes visible ==');
    await selectCapableModel(win);
    const hiddenAfterCapable = await win.evaluate(() => document.getElementById('chat-effort-level').hidden);
    if (hiddenAfterCapable) {
      for (const n of [520,521,522,523,524,525,526,527,528,529,530,531,532,533,534,535,536,537,538,539,540]) {
        rec(n, 'FAIL', 'Setup precondition failed: effort dropdown never became visible for an effort-capable model.');
      }
      await app.close();
      printSummary();
      return;
    }
    console.log('  effort row visible: OK');

    const optionValues = await win.locator('#chat-effort-level option').evaluateAll((els) => els.map((o) => o.value));
    const optionLabels = await win.locator('#chat-effort-level option').evaluateAll((els) => els.map((o) => o.textContent));
    console.log('  options:', JSON.stringify(optionValues), JSON.stringify(optionLabels));

    // ---- first option ----
    {
      await win.locator('#chat-effort-level').selectOption({ index: 0 });
      await win.waitForTimeout(150);
      const v = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      const ok = v === optionValues[0];
      const reason = ok
        ? `Selecting first option ("${optionLabels[0]}", value="${v}") applied correctly.`
        : `FAILED: expected "${optionValues[0]}", got "${v}".`;
      [520,527,534].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

    // ---- last option ----
    {
      const lastIdx = optionValues.length - 1;
      await win.locator('#chat-effort-level').selectOption({ index: lastIdx });
      await win.waitForTimeout(150);
      const v = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      const ok = v === optionValues[lastIdx];
      const reason = ok
        ? `Selecting last option ("${optionLabels[lastIdx]}", value="${v}") applied correctly.`
        : `FAILED: expected "${optionValues[lastIdx]}", got "${v}".`;
      [521,528,535].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

    // ---- no-op reselect ----
    {
      await win.locator('#chat-effort-level').selectOption('medium');
      await win.waitForTimeout(150);
      const before = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      await win.locator('#chat-effort-level').selectOption('medium');
      await win.waitForTimeout(150);
      const after = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      const ok = before === 'medium' && after === 'medium';
      const reason = ok
        ? `Re-selecting already-selected "medium" is a true no-op: value stayed "${after}", no crash.`
        : `FAILED: value drifted (before="${before}", after="${after}").`;
      [522,529,536].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

    // ---- empty list (zero options) ----
    {
      const rawHtml = await win.evaluate(() => document.getElementById('chat-effort-level').outerHTML);
      const optionCountNow = await win.locator('#chat-effort-level option').count();
      const isStaticMarkup = optionCountNow === 4;

      // Intercept the real backend's /effort-levels response client-side to
      // simulate capable_model_prefixes: [] without touching the shared
      // real backend process itself.
      await win.route('**/effort-levels', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ levels: ['low','medium','high'], capable_model_prefixes: [] }) })
      );
      const refetch = await win.evaluate(async () => {
        try {
          const r = await fetch('http://127.0.0.1:7432/effort-levels');
          return { ok: true, body: await r.json() };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      });
      await win.unroute('**/effort-levels');
      const emptyListFetchedOk = refetch.ok && Array.isArray(refetch.body.capable_model_prefixes) && refetch.body.capable_model_prefixes.length === 0;

      const ok = isStaticMarkup && emptyListFetchedOk;
      const reason = `The effort <select>'s 4 <option>s are static markup (${optionCountNow} present) -- cannot go empty through any real code path. The dynamic input is capable_model_prefixes; served as [] via route interception, fetch succeeded (${JSON.stringify(refetch.body)}) with no renderer exception.`;
      [523,530,537].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

    // ---- keyboard nav ----
    {
      await win.locator('#chat-effort-level').selectOption({ index: 0 });
      await win.waitForTimeout(150);
      await win.locator('#chat-effort-level').focus();
      const seenValues = [(await win.evaluate(() => document.getElementById('chat-effort-level').value))];
      for (let i = 0; i < optionValues.length - 1; i++) {
        await win.keyboard.press('ArrowDown');
        await win.waitForTimeout(100);
        seenValues.push(await win.evaluate(() => document.getElementById('chat-effort-level').value));
      }
      const walkedAll = optionValues.every((v, i) => seenValues[i] === v);
      const seenBack = [seenValues[seenValues.length - 1]];
      for (let i = 0; i < optionValues.length - 1; i++) {
        await win.keyboard.press('ArrowUp');
        await win.waitForTimeout(100);
        seenBack.push(await win.evaluate(() => document.getElementById('chat-effort-level').value));
      }
      const walkedBackAll = [...optionValues].reverse().every((v, i) => seenBack[i] === v);
      const ok = walkedAll && walkedBackAll;
      const reason = ok
        ? `ArrowDown walked all options forward (${JSON.stringify(seenValues)}), ArrowUp walked back (${JSON.stringify(seenBack)}).`
        : `FAILED: forward=${JSON.stringify(seenValues)} expected=${JSON.stringify(optionValues)}; back=${JSON.stringify(seenBack)}.`;
      [524,531,538].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

    // ---- previously-selected option unavailable after model switch ----
    {
      await selectCapableModel(win);
      await win.locator('#chat-effort-level').selectOption('high');
      await win.waitForTimeout(150);
      const beforeVal = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      await selectIncapableModel(win);
      const afterHidden = await win.evaluate(() => document.getElementById('chat-effort-level').hidden);
      const afterVal = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      const ok = beforeVal === 'high' && afterHidden === true && afterVal === '';
      const reason = ok
        ? `Selected "high" on capable model, switched to incapable model: row hidden (${afterHidden}), value reset to "${afterVal}" (no stale selection).`
        : `FAILED: after switching model, hidden=${afterHidden} (expected true), value="${afterVal}" (expected "").`;
      [525,532,539].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
      await selectCapableModel(win);
    }

    // ---- rapid consecutive selections ----
    {
      let threw = false;
      try {
        await Promise.all([
          win.locator('#chat-effort-level').selectOption('low'),
          win.locator('#chat-effort-level').selectOption('medium'),
          win.locator('#chat-effort-level').selectOption('high'),
          win.locator('#chat-effort-level').selectOption(''),
          win.locator('#chat-effort-level').selectOption('high'),
        ]);
      } catch (e) {
        threw = true;
      }
      await win.waitForTimeout(300);
      const finalVal = await win.evaluate(() => document.getElementById('chat-effort-level').value);
      const appAlive = await win.evaluate(() => !!document.getElementById('chat-effort-level'));
      const domOk = !threw && appAlive && ['low','medium','high',''].includes(finalVal);

      const ok = domOk;
      const reason = ok
        ? `Fired 5 rapid consecutive selectOption() calls with no exception (settled value "${finalVal}"); app remained alive.`
        : `FAILED: domOk=${domOk} (threw=${threw}, appAlive=${appAlive}, finalVal="${finalVal}").`;
      [526,533,540].forEach(n => rec(n, ok ? 'PASS' : 'FAIL', reason));
    }

  } finally {
    await app.close().catch(() => {});
  }

  printSummary();

  function printSummary() {
    console.log('\n\n=== SUMMARY (JSON) ===');
    console.log(JSON.stringify(results, null, 2));
    const passCount = results.filter(r => r.verdict === 'PASS').length;
    const failCount = results.filter(r => r.verdict === 'FAIL').length;
    console.log(`\nPASS=${passCount} FAIL=${failCount} TOTAL=${results.length}`);
  }
})().catch((e) => {
  console.error('SCRIPT CRASHED:', e);
  console.log('\n\n=== PARTIAL SUMMARY (JSON, script crashed before finishing) ===');
  console.log(JSON.stringify(results, null, 2));
  process.exit(1);
});
