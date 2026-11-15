// Regression sweep: "Repo Map" #303-309 — "Repo-map build ... list" scenarios.
// The only repo-map-backed list in the renderer is the symbol-search result
// list (symbolSearch.js: max-height 320px scroll container, ranked rows) fed
// by /repo-map/search; the repo itself is the backing data ("Repo-map build
// on an extremely large repo"). Each phase launches the REAL app + REAL
// ai-backend on a freshly generated workspace of the required size.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const BASE = 'http://127.0.0.1:7432';
const results = [];
function rec(num, verdict, reason) { results.push({ num, verdict, reason }); console.log(`  [${num}] ${verdict}  ${reason}`); }
const SEL = 'input[placeholder="Go to Symbol in Workspace…"]';

async function launch(workDir) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  let app;
  for (let i = 1; i <= 5; i++) {
    try {
      app = await electron.launch({
        executablePath: require('electron'),
        args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', workDir],
        cwd: path.join(__dirname, '..'), env,
      });
      const win = await app.firstWindow();
      await win.waitForLoadState('domcontentloaded');
      await win.waitForTimeout(2500);
      const skip = win.locator('#onboarding-skip');
      if (await skip.isVisible().catch(() => false)) await skip.click();
      await win.waitForTimeout(500);
      return { app, win };
    } catch (e) { if (app) await app.close().catch(() => {}); console.log(`  launch ${i}/5 failed, retrying`); await new Promise((r) => setTimeout(r, 3000 + i * 1500)); }
  }
  throw new Error('could not launch');
}
async function getRootFromApp(win) {
  return win.evaluate(() => (window.__catalaseFileTree && window.__catalaseFileTree.getWorkspaceRoot && window.__catalaseFileTree.getWorkspaceRoot()) || null);
}
async function searchHTTP(root, q) {
  const res = await fetch(`${BASE}/repo-map/search?root=${encodeURIComponent(root)}&q=${encodeURIComponent(q)}`);
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body };
}
async function waitIndexed(root, q, min) {
  for (let i = 0; i < 60; i++) {
    const r = await searchHTTP(root, q);
    if (r.status === 200 && r.body.results && r.body.results.length >= min) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
async function openAndSearch(win, q) {
  return win.evaluate(async (query) => {
    window.__catalaseSymbolSearch.open();
    const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
    input.focus(); input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 800));
    const list = input.parentElement.querySelector('div[style*="max-height: 320px"]');
    const status = input.parentElement.querySelector('div[style*="padding: 10px 12px"]');
    return {
      rows: list ? [...list.children].map((r) => r.textContent.trim().replace(/\s+/g, ' ')) : [],
      status: status ? status.textContent : null,
      scroll: list ? { sh: list.scrollHeight, ch: list.clientHeight } : null,
    };
  }, q);
}
const closeSearch = (win) => win.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

(async () => {
  // ---- Phase 1: empty workspace (#303)
  {
    let ws = path.join(os.tmpdir(), 'catalase-repomap-empty-' + Date.now());
    fs.mkdirSync(ws, { recursive: true });
    wsReal = fs.realpathSync.native(ws);
    const { app, win } = await launch(wsReal);
    await searchHTTP(wsReal, 'zz').catch(() => {});
    const empty = await searchHTTP(wsReal, 'anything');
    const ui = await openAndSearch(win, 'anything');
    const ok = empty.status === 200 && empty.body.results.length === 0 && ui.rows.length === 0 && /No matching symbols/.test(ui.status || '');
    rec(303, ok ? 'PASS' : 'FAIL', `zero-file repo -> build/search return [], UI status "${ui.status}", rows=${ui.rows.length}`);
    await app.close().catch(() => {});
  }
  // ---- Phase 2: exactly one item (#304)
  {
    let ws = path.join(os.tmpdir(), 'catalase-repomap-one-' + Date.now());
    fs.mkdirSync(ws, { recursive: true });
    wsReal = fs.realpathSync.native(ws);
    fs.writeFileSync(path.join(ws, 'solo.py'), 'def solo_function():\n    pass\n');
    const { app, win } = await launch(wsReal);
    const okIdx = await waitIndexed(wsReal, 'solo_function', 1);
    const http = await searchHTTP(wsReal, 'solo_function');
    const ui = await openAndSearch(win, 'solo_function');
    // clicking the single row opens the file at the right line
    await win.evaluate(() => {
      const list = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]').parentElement.querySelector('div[style*="max-height: 320px"]');
      list.children[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    await win.waitForTimeout(900);
    const opened = await win.evaluate(() => {
      const tabs = [...document.querySelectorAll('*')].map((e) => e.textContent).find((t) => t && t.includes('solo.py'));
      return { hasTab: !!tabs, overlayGone: !document.querySelector('input[placeholder="Go to Symbol in Workspace…"]') };
    });
    const ok = okIdx && http.body.results.length === 1 && ui.rows.length === 1 && opened.overlayGone && opened.hasTab;
    rec(304, ok ? 'PASS' : 'FAIL', `1-symbol repo -> 1 result (${ui.rows[0]}), click-through opened solo.py tab=${opened.hasTab}, overlay closed=${opened.overlayGone}`);
    await app.close().catch(() => {});
  }
  // ---- Phase 3: large repo (#305-309)
  {
    let ws = path.join(os.tmpdir(), 'catalase-repomap-big-' + Date.now()); let wsCanonical = wsReal;
    fs.mkdirSync(ws, { recursive: true });
    wsReal = fs.realpathSync.native(ws);
    const N = 1200;
    for (let i = 0; i < N; i++) {
      fs.writeFileSync(path.join(ws, `mod_${String(i).padStart(5, '0')}.py`),
        `def handler_${String(i).padStart(5, '0')}():\n    return ${i}\n\nclass Widget${i}:\n    pass\n`);
    }
    // collision pair: identical display name in two files (#307)
    fs.writeFileSync(path.join(ws, 'a_collision.py'), 'def duplicate_name():\n    pass\n');
    fs.writeFileSync(path.join(ws, 'b_collision.py'), 'def duplicate_name():\n    pass\n');
    const t0 = Date.now();
    const { app, win } = await launch(wsReal);
    wsCanonical = await getRootFromApp(win);
    console.log('  canonical root from app:', wsCanonical);
    const buildMs = Date.now() - t0;
    const okBig = await waitIndexed(wsReal, 'handler_', 1);
    const buildSummary = await fetch(`${BASE}/repo-map/build`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: wsReal }) }).then((r) => r.json());
    console.log(`  large repo: ${N} files, indexed=${JSON.stringify(buildSummary)} totalWaitMs=${buildMs}`);
    if (!okBig) { for (let n = 305; n <= 309; n++) rec(n, 'BLOCKED', 'large workspace never indexed'); await app.close(); }
    else {
      // 305 very large list, scroll/virtualization correctness
      {
        const ui = await openAndSearch(win, 'handler_');
        await win.waitForTimeout(300);
        const after = await win.evaluate(() => {
          const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
          const list = input && input.parentElement.querySelector('div[style*="max-height: 320px"]');
          if (!list) return { present: false };
          list.scrollTop = list.scrollHeight; // force a scroll pass
          return { present: true, children: list.children.length, scrollTop: list.scrollTop, sh: list.scrollHeight, ch: list.clientHeight };
        });
        console.log('  [305] list state', JSON.stringify(after));
        const total = buildSummary.files_indexed || 0;
        console.log('  [305] rows:', ui.rows.length);
        const ok = ui.rows.length === 20 && after.children === 20 && (after.sh > after.ch) && after.scrollTop > 0 && total >= N;
        rec(305, ok ? 'PASS' : 'FAIL', `${total}-file repo indexed; query matches cap at the limit-20 list, scroll container ${after.ch}px client vs ${after.sh}px content, scrolled to ${after.scrollTop}px, all rows intact`);
        await closeSearch(win);
      }
      // 306 item deleted externally while the list is displayed
      {
        const ui1 = await openAndSearch(win, 'handler_00500');
        fs.unlinkSync(path.join(wsCanonical, 'mod_00500.py')); // delete behind the app's back
        const ui2 = await openAndSearch(win, 'handler_00500');
        await closeSearch(win);
        // stale click-through on a deleted path must not crash the app
        await win.evaluate((p) => window.__catalaseOpenFileAtPath(p, 1), 'C:\\definitely\\gone\\mod_00500.py');
        await win.waitForTimeout(800);
        const alive = await win.evaluate(() => !!document.body);
        const ok = ui1.rows.length >= 1 && ui2.rows.length === 0 && alive;
        rec(306, ok ? 'PASS' : 'FAIL', `row visible (${ui1.rows.length}), file deleted externally, refreshed list shows ${ui2.rows.length} rows; stale path click-through left app alive=${alive}`);
      }
      // 307 colliding display names
      {
        const ui = await openAndSearch(win, 'duplicate_name');
        const coll = ui.rows.filter((r) => r.includes('duplicate_name'));
        const distinctFiles = new Set(ui.rows.map((r) => (r.match(/([A-Za-z_0-9]+\.py):\d+/) || [])[1]));
        console.log('  [307] coll', coll.length, 'files', JSON.stringify([...distinctFiles]));
        const ok = coll.length === 2 && distinctFiles.size === coll.length;
        rec(307, ok ? 'PASS' : 'FAIL', `two files define duplicate_name -> both listed and distinguishable: ${JSON.stringify(ui.rows)}`);
        await closeSearch(win);
      }
      // 308 sorting/filtering then underlying data changes
      {
        const before = await openAndSearch(win, 'widget'); // ranked ORDER BY name
        const names = before.rows.map((r) => r.replace(/^[^A-Za-z]+/, '').split(' Widget')[0]);
        const sorted = [...names].every((n, i) => i === 0 || names[i - 1] <= names[i]);
        await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: ws, file_path: path.join(wsCanonical, 'zz_new.py') }) });
        fs.writeFileSync(path.join(wsCanonical, 'zz_new.py'), 'def widget_zz_new_symbol():\n    pass\n');
        await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: ws, file_path: path.join(wsCanonical, 'zz_new.py') }) });
        await new Promise((r) => setTimeout(r, 400));
        const after = await openAndSearch(win, 'widget_zz_new');
        await closeSearch(win);
        const ok = before.rows.length > 0 && sorted && after.rows.length === 1;
        rec(308, ok ? 'PASS' : 'FAIL', `list stays name-sorted (${sorted}), then underlying data changed (new symbol added) -> refreshed query finds it: ${JSON.stringify(after.rows)}`);
      }
      // 309 selecting an item then the list refreshes and identity changes
      {
        await closeSearch(win);
        await new Promise((r) => setTimeout(r, 300));
        const pre = await openAndSearch(win, 'handler_00007');
        console.log('  [309] pre-click rows', JSON.stringify(pre.rows));
        await win.evaluate(() => {
          const list = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]').parentElement.querySelector('div[style*="max-height: 320px"]');
          list.children[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        });
        await win.waitForTimeout(800);
        const opened1 = await win.evaluate(() => !document.querySelector('input[placeholder="Go to Symbol in Workspace…"]'));
        // mutate the symbol's identity: rename + move lines, incremental refresh
        fs.writeFileSync(path.join(wsCanonical, 'mod_00007.py'), '# moved\n\n\ndef handler_00007_renamed():\n    return 7\n');
        const updResp = await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: ws, file_path: path.join(wsCanonical, 'mod_00007.py') }) }).then((r) => r.json());
        console.log('  [309] update-file ->', JSON.stringify(updResp));
        const probe = await searchHTTP(wsCanonical, 'handler_00007');
        console.log('  [309] direct HTTP probe ->', JSON.stringify(probe.body && probe.body.results));
        const ui = await openAndSearch(win, 'handler_00007');
        await closeSearch(win);
        const alive = await win.evaluate(() => !!document.body);
        const ok = opened1 && alive && ui.rows.length === 1 && /handler_00007_renamed/.test(ui.rows[0]);
        rec(309, ok ? 'PASS' : 'FAIL', `picked old row (overlay closed=${opened1}), symbol renamed/moved + incremental refresh -> refreshed list shows new identity "${ui.rows[0]}", app alive=${alive}`);
      }
    }
    await app.close().catch(() => {});
  }
  fs.writeFileSync(path.join(__dirname, 'sweep-RepoMap-list-results.json'), JSON.stringify(results, null, 2));
  console.log('DONE', JSON.stringify(results.map((r) => `${r.num}:${r.verdict}`)));
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
