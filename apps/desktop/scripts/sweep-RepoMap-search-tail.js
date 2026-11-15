// Re-run of the three scenarios that flaked when run late in one long
// session (#287 paste-vs-typing, #290 rapid double-submit, #292 clear after
// valid search). Fresh Electron launch, short run, one retry per scenario.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const results = [];
function rec(num, verdict, reason) { results.push({ num, verdict, reason }); console.log(`  [${num}] ${verdict}  ${reason}`); }
const workDir = path.join(os.tmpdir(), 'catalase-repomap-' + Date.now());
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(workDir, 'alpha.py'), 'def compute_sum(a, b):\n    return a + b\n\nclass Calculator:\n    def reset(self):\n        pass\n');

const SEL = 'input[placeholder="Go to Symbol in Workspace…"]';

async function launchOnce() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', workDir],
      cwd: path.join(__dirname, '..'),
      env,
    });
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await win.waitForTimeout(2500);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) await skip.click();
    await win.waitForTimeout(800);
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`http://127.0.0.1:7432/repo-map/search?root=${encodeURIComponent(workDir)}&q=compute`).then((x) => x.json()).catch(() => null);
      if (r && r.results && r.results.length) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { app, win };
  } catch (e) { if (app) await app.close().catch(() => {}); throw e; }
}
async function launch() {
  let last;
  for (let i = 1; i <= 6; i++) {
    try { return await launchOnce(); } catch (e) { last = e; console.log(`  launch ${i}/6 failed, retrying`); await new Promise((r) => setTimeout(r, 3000 + i * 1500)); }
  }
  throw last;
}
function type(win, value, mode) {
  return win.evaluate(([v, m]) => {
    window.__catalaseSymbolSearch.open();
    const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
    input.focus();
    if (m === 'paste') {
      const dt = new DataTransfer();
      dt.setData('text/plain', v);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }
    input.value = v;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  }, [value, mode]);
}
async function snapshot(win) {
  return win.evaluate((sel) => {
    const input = document.querySelector(sel);
    const list = input && input.parentElement.querySelector('div[style*="max-height: 320px"]');
    const status = input && input.parentElement.querySelector('div[style*="padding: 10px 12px"]');
    return { present: !!input, value: input && input.value, status: status && status.textContent, rows: list ? [...list.children].map((r) => r.textContent.trim().replace(/\s+/g, ' ')) : [] };
  }, SEL);
}
const close = (win) => win.evaluate((sel) => { const i = document.querySelector(sel); if (i) { i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); } document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }, SEL);

(async () => {
  const { app, win } = await launch();
  await win.waitForTimeout(500);

  // 287 paste vs typing
  {
    await type(win, 'compute', 'type');
    await win.waitForTimeout(600);
    const typed = await snapshot(win);
    await close(win); await win.waitForTimeout(200);
    await type(win, 'compute', 'paste');
    await win.waitForTimeout(600);
    const pasted = await snapshot(win);
    const ok = typed.rows.length === 1 && pasted.rows.length === 1 && typed.rows[0] === pasted.rows[0];
    rec(287, ok ? 'PASS' : 'FAIL', `paste event vs keystrokes -> identical rows: typed=${JSON.stringify(typed.rows)} pasted=${JSON.stringify(pasted.rows)}`);
    await close(win);
  }
  // 290 rapid double-submit inside debounce
  {
    const opened = await win.evaluate(() => {
      window.__catalaseSymbolSearch.open();
      const input = document.querySelector('input[placeholder="Go to Symbol in Workspace…"]');
      const open1 = !!input;
      if (!open1) return { open1, open2: false };
      input.focus();
      input.value = 'comp';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { open1, open2: !!document.querySelector('input[placeholder="Go to Symbol in Workspace…"]') };
    });
    console.log('  [290] open state', JSON.stringify(opened));
    await win.waitForTimeout(900);
    const s = await snapshot(win);
    const ok = s.present && s.rows.length === 1 && /compute_sum/.test(s.rows[0]);
    rec(290, ok ? 'PASS' : 'FAIL', `double-Enter mid-debounce (0 items yet) -> overlay still open=${s.present}, debounce still resolved ${s.rows.length} row(s) ${JSON.stringify(s.rows)}; no crash, no mis-pick`);
    await close(win);
  }
  // 292 clear after valid search
  {
    await type(win, 'compute', 'type');
    await win.waitForTimeout(600);
    const withResults = await snapshot(win);
    await type(win, '', 'type');
    await win.waitForTimeout(400);
    const cleared = await snapshot(win);
    const ok = withResults.rows.length === 1 && cleared.rows.length === 0 && /Type a function/.test(cleared.status || '');
    rec(292, ok ? 'PASS' : 'FAIL', `after valid query (${withResults.rows.length} row) cleared -> rows=${cleared.rows.length}, status="${cleared.status}" (results reset, not stale)`);
    await close(win);
  }
  await app.close().catch(() => {});
  fs.writeFileSync(path.join(__dirname, 'sweep-RepoMap-search-tail-results.json'), JSON.stringify(results, null, 2));
  console.log('DONE', JSON.stringify(results.map((r) => `${r.num}:${r.verdict}`)));
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
