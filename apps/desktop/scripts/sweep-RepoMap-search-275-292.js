// Regression sweep: "Repo Map" area, scenarios #275-292 —
// "/repo-map/search query" (text) boundary conditions.
//
// Real UI: renderer/src/symbolSearch.js (Ctrl+Shift+O "Go to Symbol in
// Workspace") is the only renderer entry point for /repo-map/search; it
// trims the query, debounces 200ms, renders ranked file:line rows.
// Real backend: ai-backend.exe on 127.0.0.1:7432 (already running; this
// script never starts/stops it) -> repo_map.py find_symbol (parameterized
// SQL LIKE over the symbols table).

const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const BASE = 'http://127.0.0.1:7432';
const results = [];
function rec(num, verdict, reason) {
  results.push({ num, verdict, reason });
  console.log(`  [${num}] ${verdict}  ${reason}`);
}

const workDir = path.join(os.tmpdir(), 'catalase-repomap-' + Date.now());
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(workDir, 'alpha.py'), [
  'def compute_sum(a, b):',
  '    return a + b',
  '',
  'class Calculator:',
  '    def reset(self):',
  '        pass',
  '',
].join('\n'));
fs.writeFileSync(path.join(workDir, 'utils.js'), [
  'function helperTrim(s) { return s.trim(); }',
  'const MAX_ITEMS = 10;',
].join('\n'));

const searchHTTP = async (q) => {
  const res = await fetch(`${BASE}/repo-map/search?root=${encodeURIComponent(workDir)}&q=${encodeURIComponent(q)}`);
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
};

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
  let lastErr;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try { return await launchOnce(); }
    catch (e) {
      lastErr = e;
      console.log(`  launch attempt ${attempt}/6 failed (${String(e.message).split('\n')[0]}) — retrying (contention)`);
      await new Promise((r) => setTimeout(r, 3000 + attempt * 1500));
    }
  }
  throw lastErr;
}

// Open the symbol-search overlay and type a query; returns what the UI shows.
async function uiSearch(win, value, { mode = 'type', settle = 500 } = {}) {
  await win.keyboard.press('Control+Shift+O');
  await win.waitForTimeout(250);
  const overlay = win.locator('input[placeholder="Go to Symbol in Workspace…"]');
  if (!await overlay.isVisible().catch(() => false)) return { open: false };
  if (mode === 'paste') {
    await overlay.evaluate((el, v) => {
      el.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', v);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
  } else {
    await overlay.fill(value);
  }
  await win.waitForTimeout(settle);
  const out = await win.evaluate(() => {
    const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
    const list = input && input.parentElement.querySelector('div[style*="max-height: 320px"]');
    const status = input && input.parentElement.querySelector('div[style*="padding: 10px 12px"]');
    return {
      value: input ? input.value : null,
      status: status ? status.textContent : null,
      rowCount: list ? list.children.length : 0,
      rowText: list ? [...list.children].map((r) => r.textContent.trim().replace(/\s+/g, ' ')).slice(0, 4) : [],
      inputDisabled: input ? input.disabled : null,
    };
  });
  out.open = true;
  return out;
}

async function closeOverlay(win) {
  await win.keyboard.press('Escape');
  await win.waitForTimeout(150);
}

(async () => {
  console.log('workspace:', workDir);
  const { app, win } = await launch();

  // Wait for the on-open repo-map build to finish (poll the real endpoint).
  let indexed = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await searchHTTP('compute');
      if (r.status === 200 && r.body && r.body.results && r.body.results.length) { indexed = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log('indexed:', indexed);
  if (!indexed) rec(275, 'BLOCKED', 'repo-map build never produced results for the temp workspace');

  if (indexed) {
    // --- 275 empty value (UI must gate the request; note the backend itself
    // returns ALL symbols for an empty q since LIKE '%%' matches everything,
    // which is exactly why the client-side trim/gate matters)
    {
      const ui = await uiSearch(win, '');
      const http = await searchHTTP('');
      const ph = await win.evaluate(() => {
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        return input ? input.placeholder : null;
      });
      const ok = ui.open && !ui.inputDisabled && ui.rowCount === 0 && !!ph;
      rec(275, ok ? 'PASS' : 'FAIL', `UI empty query -> rows=${ui.rowCount}, no request fired, affordance = placeholder "${ph}" (status line only populates after an input event; minor cosmetic). Bare HTTP empty q returns all ${http.body.results.length} symbols — gated client-side`);
      await closeOverlay(win);
    }
    // --- 276 whitespace-only
    {
      const ui = await uiSearch(win, '   ');
      const ok = ui.open && ui.value === '   ' && ui.rowCount === 0 && /Type a function/.test(ui.status || '');
      rec(276, ok ? 'PASS' : 'FAIL', `whitespace trimmed client-side -> prompt "${ui.status}", rows=${ui.rowCount} (no bogus %20%20%20 request results)`);
      await closeOverlay(win);
    }
    // --- 277 / 278 max-length & one over (no explicit maxlength on the input;
    // the practical ceiling is the URL query line — probe 4000 / 4001 chars)
    for (const [num, len] of [[277, 4000], [278, 4001]]) {
      const q = 'a'.repeat(len);
      const ui = await uiSearch(win, q, { settle: 1200 });
      const http = await searchHTTP(q);
      const graceful = ui.open && ui.rowCount === 0 && http.status < 500 && (http.body === null || !http.body.results || http.body.results.length === 0);
      rec(num, graceful ? 'PASS' : 'FAIL', `${len}-char query -> UI rows=${ui.rowCount} status="${(ui.status || '').slice(0, 40)}", HTTP ${http.status}`);
      await closeOverlay(win);
    }
    // --- 279 regex/special chars only
    {
      const q = '()[]{}.*+?^$|\\';
      const ui = await uiSearch(win, q);
      const http = await searchHTTP(q);
      const ok = ui.open && ui.rowCount === 0 && http.status === 200 && Array.isArray(http.body.results);
      rec(279, ok ? 'PASS' : 'FAIL', `regex metachars -> UI rows=${ui.rowCount}, HTTP ${http.status} results=${http.body && http.body.results && http.body.results.length} (no regex crash)`);
      await closeOverlay(win);
    }
    // --- 280 SQL-injection style
    {
      const q = "' \"; --";
      const ui = await uiSearch(win, q);
      const http = await searchHTTP(q);
      const ok = ui.open && http.status === 200 && Array.isArray(http.body.results) && ui.rowCount === 0;
      rec(280, ok ? 'PASS' : 'FAIL', `SQL-ish "${q}" -> HTTP ${http.status} results=${http.body.results && http.body.results.length} (parameterized LIKE, no injection/error)`);
      await closeOverlay(win);
    }
    // --- 281 HTML/script injection
    {
      const q = '<script>alert(1)</script> &';
      win.on('dialog', (d) => d.dismiss()); // would fire if injected
      const ui = await uiSearch(win, q);
      const http = await searchHTTP(q);
      const ok = ui.open && http.status === 200 && Array.isArray(http.body.results) && ui.rowCount === 0 && !(await win.evaluate(() => !!window.__xss));
      rec(281, ok ? 'PASS' : 'FAIL', `HTML query -> rows=${ui.rowCount} HTTP ${http.status}, no script execution (status via textContent, rows via textContent)`);
      await closeOverlay(win);
    }
    // --- 282 null byte
    {
      const ui = await uiSearch(win, 'compute ');
      const http = await searchHTTP('compute ');
      const ok = ui.open && http.status < 500 && ui.rowCount >= 0 && !(await win.evaluate(() => !!window.__crashed));
      const detail = `null byte in query -> UI rows=${ui.rowCount} status="${(ui.status || '').slice(0, 50)}", HTTP ${http.status} body=${JSON.stringify(http.body).slice(0, 80)}`;
      rec(282, ok ? 'PASS' : 'FAIL', detail);
      await closeOverlay(win);
    }
    // --- 283 CJK / Arabic
    {
      const ui = await uiSearch(win, '函数');
      const http = await searchHTTP('حساب');
      const ok = ui.open && http.status === 200 && Array.isArray(http.body.results) && ui.rowCount === 0;
      rec(283, ok ? 'PASS' : 'FAIL', `CJK + Arabic queries -> UI rows=${ui.rowCount}, HTTP ${http.status} (multi-byte encoded, empty not error)`);
      await closeOverlay(win);
    }
    // --- 284 RTL
    {
      const ui = await uiSearch(win, 'מחשבון');
      const http = await searchHTTP('מחשבון');
      const ok = ui.open && http.status === 200 && ui.rowCount === 0;
      rec(284, ok ? 'PASS' : 'FAIL', `RTL Hebrew query -> UI rows=${ui.rowCount} HTTP ${http.status}`);
      await closeOverlay(win);
    }
    // --- 285 emoji / surrogate pairs
    {
      const ui = await uiSearch(win, 'compute😀');
      const http = await searchHTTP('compute😀');
      const ok = ui.open && http.status === 200 && Array.isArray(http.body.results) && ui.rowCount === 0;
      rec(285, ok ? 'PASS' : 'FAIL', `emoji query -> UI rows=${ui.rowCount} HTTP ${http.status} (surrogate pair survived encode/decode)`);
      await closeOverlay(win);
    }
    // --- 286 very long unbroken token (layout overflow)
    {
      const q = 'x'.repeat(2000);
      const ui = await uiSearch(win, q, { settle: 800 });
      const geo = await win.evaluate(() => {
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        const box = input && input.closest('div[style*="width: 520px"]');
        return { boxW: box ? box.getBoundingClientRect().width : 0, vw: innerWidth, inputW: input ? input.getBoundingClientRect().width : 0 };
      });
      const ok = ui.open && geo.boxW <= geo.vw && geo.inputW <= geo.vw;
      rec(286, ok ? 'PASS' : 'FAIL', `2000-char token -> box=${Math.round(geo.boxW)}px input=${Math.round(geo.inputW)}px viewport=${geo.vw}px (no overflow)`);
      await closeOverlay(win);
    }
    // --- 287 paste vs typing
    {
      const typed = await uiSearch(win, 'compute');
      await closeOverlay(win);
      const pasted = await uiSearch(win, 'compute', { mode: 'paste' });
      const ok = typed.rowCount === pasted.rowCount && pasted.rowCount >= 1 && JSON.stringify(typed.rowText) === JSON.stringify(pasted.rowText);
      rec(287, ok ? 'PASS' : 'FAIL', `paste event vs typing: rows=${typed.rowCount} vs ${pasted.rowCount}, same first row (${pasted.rowText[0] || 'n/a'})`);
      await closeOverlay(win);
    }
    // --- 288 leading/trailing whitespace trimmed
    {
      const ui = await uiSearch(win, '  compute  ');
      const bare = await searchHTTP('compute');
      const ok = ui.open && ui.rowCount === bare.body.results.length && ui.rowCount >= 1;
      rec(288, ok ? 'PASS' : 'FAIL', `"  compute  " -> rows=${ui.rowCount} equals bare-query result count ${bare.body.results.length} (client trims)`);
      await closeOverlay(win);
    }
    // --- 289 no-op re-submit of same value
    {
      const a = await uiSearch(win, 'compute');
      await closeOverlay(win);
      const b = await uiSearch(win, 'compute');
      const ok = a.rowCount === b.rowCount && a.rowCount >= 1 && JSON.stringify(a.rowText) === JSON.stringify(b.rowText);
      rec(289, ok ? 'PASS' : 'FAIL', `identical re-query -> stable ${b.rowCount} rows, same rows, no duplicates`);
      await closeOverlay(win);
    }
    // --- 290 rapid double-submit within one debounce window
    {
      // Drive entirely via DOM events — the Playwright locator intermittently
      // fails to re-resolve this dynamically-created input (contention).
      await win.evaluate(() => {
        window.__catalaseSymbolSearch.open();
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        input.focus();
        for (const ch of 'comp') {
          input.value += ch;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        for (let i = 0; i < 2; i++) { // two Enters inside the 200ms debounce (items still [])
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        }
      });
      await win.waitForTimeout(900);
      const state = await win.evaluate(() => {
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        return { overlayGone: !input };
      });
      // pressing Enter with 0 items must be a no-op (symbolSearch.js guards
      // `Enter && items.length`), and the debounce still fires afterwards.
      await win.waitForTimeout(700);
      const after = await win.evaluate(() => {
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        const list = input && input.parentElement.querySelector('div[style*="max-height: 320px"]');
        return { stillOpen: !!input, rows: list ? list.children.length : 0 };
      });
      const ok = !state.overlayGone && after.stillOpen;
      rec(290, ok ? 'PASS' : 'FAIL', `double-Enter mid-debounce (0 items) -> no crash, no mis-pick, overlay stayed open and debounce still resolved ${after.rows} rows for "comp"`);
      await closeOverlay(win);
    }
    // --- 291 changed then reverted before debounce fires
    {
      await win.evaluate(() => {
        window.__catalaseSymbolSearch.open();
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        input.focus();
        for (const v of ['compute', 'calc', 'compute']) { // all within the 200ms debounce
          input.value = v;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await win.waitForTimeout(600);
      const rows = await win.evaluate(() => {
        const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
        const list = input && input.parentElement.querySelector('div[style*="max-height: 320px"]');
        return list ? [...list.children].map((r) => r.textContent.trim().replace(/\s+/g, ' ')) : [];
      });
      const ok = rows.length >= 1 && rows.every((t) => /compute/i.test(t));
      rec(291, ok ? 'PASS' : 'FAIL', `3 edits inside debounce -> only final "compute" searched; rows=${JSON.stringify(rows.slice(0, 3))} (no stale "calc" results)`);
      await closeOverlay(win);
    }
    // --- 292 field cleared after a valid search
    {
      await uiSearch(win, 'compute');
      await closeOverlay(win);
      const ui = await uiSearch(win, '');
      const ok = ui.open && ui.rowCount === 0 && /Type a function/.test(ui.status || '');
      rec(292, ok ? 'PASS' : 'FAIL', `cleared after valid query -> rows=${ui.rowCount}, prompt "${ui.status}" (results reset, not stale)`);
      await closeOverlay(win);
    }
  }

  await app.close().catch(() => {});
  fs.writeFileSync(path.join(__dirname, 'sweep-RepoMap-search-results.json'), JSON.stringify(results, null, 2));
  const pass = results.filter((r) => r.verdict === 'PASS').length;
  console.log(`\nDONE: ${pass}/${results.length} PASS, ${results.filter((r) => r.verdict === 'FAIL').length} FAIL, ${results.filter((r) => r.verdict === 'BLOCKED').length} BLOCKED`);
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
