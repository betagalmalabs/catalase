// Shared harness for the "Native menu" scenario sweep (scenarios 139-250).
// Drives the REAL native Menu (app.evaluate(({Menu}) => ...)) the same way
// scripts/test-all-menu-accelerators.js does, plus real keyboard accelerators.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');

const git = (args, cwd) => new Promise((res, rej) => execFile('git', args, { cwd }, (e) => (e ? rej(e) : res())));

let pass = 0, fail = 0, blocked = 0;
const results = [];

function verdict(num, name, verdict, reason) {
  if (verdict === 'PASS') { pass++; console.log(`  PASS  #${num} ${name} :: ${reason}`); }
  else if (verdict === 'FAIL') { fail++; console.log(`  FAIL  #${num} ${name} :: ${reason}`); }
  else { blocked++; console.log(`  BLOCK #${num} ${name} :: ${reason}`); }
  results.push({ num, name, verdict, reason });
}

async function clickMenu(app, label) {
  return app.evaluate(({ Menu }, lbl) => {
    function find(items) {
      for (const item of items) {
        if (item.label === lbl) return item;
        if (item.submenu) { const found = find(item.submenu.items); if (found) return found; }
      }
      return null;
    }
    const menu = Menu.getApplicationMenu();
    if (!menu) return 'NO_MENU';
    const item = find(menu.items);
    if (!item) return 'ITEM_NOT_FOUND';
    item.click();
    return 'CLICKED';
  }, label);
}

async function setup(prefix) {
  const dir = path.join(os.tmpdir(), `${prefix}-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'a.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
  await fs.writeFile(path.join(dir, 'b.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
  await fs.writeFile(path.join(dir, '.gitignore'), '.catalase/\n', 'utf8');
  await git(['init'], dir); await git(['config', 'user.email', 't@t.local'], dir); await git(['config', 'user.name', 'T'], dir);
  await git(['add', '-A'], dir); await git(['commit', '-m', 'init'], dir);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: require('electron'), args: [path.join(__dirname, '..', 'main', 'main.js')], cwd: path.join(__dirname, '..'), env });
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  // Never let a real native save dialog open during a sweep — default to canceled.
  await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined }); }, );
  // REAL BUG FOUND (2026-09-13): showOpenDialog (used by the Open Folder
  // button) was NEVER mocked, unlike showSaveDialog just above. Every sweep
  // run's setup() clicked #file-tree-open-btn and triggered a REAL native
  // Windows "Open Folder" modal, which blocks the renderer's event loop
  // indefinitely with no automated way to answer it. This intermittently
  // manifested as Playwright reporting "Page crashed"/"Target crashed" once
  // its own internal timeouts gave up waiting on the blocked renderer --
  // not a genuine Chromium/product crash. Isolated via a from-scratch repro
  // (scripts/isolate-crash2.js) that showed the tree never populated with
  // a.js and repo-map indexed a stale 40-file folder, proving the dialog
  // silently resolved to (or fell through to) the wrong/previous directory
  // rather than the fresh tmp dir. Fixed by mocking showOpenDialog to
  // deterministically return this run's own tmp dir, exactly as
  // showSaveDialog is already mocked above.
  await app.evaluate(({ dialog }, folderPath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folderPath] }); }, dir);
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(800); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForSelector('.file-tree-list >> text=a.js', { timeout: 20000 }).catch(() => {});
  await win.waitForTimeout(2000);
  await openA(win);
  win.__app = app; // baseline/close helpers need the ElectronApp handle
  return { app, win, dir, close: () => app.close().catch(() => {}) };
}

async function openA(win) {
  await win.locator('.file-tree-list >> text=a.js').first().click().catch(() => {});
  await win.waitForTimeout(500);
  await win.evaluate(() => window.__catalaseEditor?.focus());
}

// Close any leftover untitled tabs and make a.js the active tab.
async function ensureRealTabActive(win, clickMenuFn) {
  const app = win.__app;
  for (let i = 0; i < 6; i++) {
    const active = await probe.activeTab(win);
    if (active && !active.toLowerCase().includes('untitled')) break;
    if (active && active.toLowerCase().includes('untitled')) { await clickMenuFn(app, 'Close Tab'); await win.waitForTimeout(400); }
    await openA(win);
  }
  return openA(win);
}

// Probe helpers -------------------------------------------------------------
const probe = {
  value: (win) => win.evaluate(() => window.__catalaseEditor?.getValue() ?? null),
  tabCount: (win) => win.locator('.editor-tab').count(),
  activeTab: (win) => win.evaluate(() => document.querySelector('.editor-tab.active')?.textContent?.trim() ?? null),
  cursorLine: (win) => win.evaluate(() => window.__catalaseEditor?.getPosition()?.lineNumber ?? null),
  lineCount: (win) => win.evaluate(() => window.__catalaseEditor?.getModel()?.getLineCount() ?? null),
  terminalVisible: (win) => win.evaluate(() => { const el = document.querySelector('#terminal-panel'); return el ? getComputedStyle(el).display !== 'none' && el.offsetParent !== null : !!document.querySelector('.xterm'); }),
  quickInput: (win) => win.evaluate(() => { const q = document.querySelector('.quick-input-widget'); return !!q && q.getAttribute('aria-hidden') !== 'true' && getComputedStyle(q).display !== 'none'; }),
  editorAlive: (win) => win.evaluate(() => !!window.__catalaseEditor && !!window.__catalaseEditor.getModel()),
  toasts: (win) => win.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => ({ code: t.querySelector('.toast-code')?.textContent ?? '', msg: t.querySelector('.toast-message')?.textContent ?? '' }))),
  fileExists: (p) => fs.access(p).then(() => true).catch(() => false),
  readFile: (p) => fs.readFile(p, 'utf8'),
};

async function clearToasts(win) {
  await win.evaluate(() => { document.querySelectorAll('.toast .toast-close').forEach((b) => b.click()); });
  await win.waitForTimeout(150);
}

// Standard baseline: two tabs (a.js active, no untitled tabs), known 3-line
// content, cursor L2.
async function baseline(win) {
  await win.evaluate(() => { const ed = window.__catalaseEditor; if (ed) ed.setValue('const a = 1;\nconst b = 2;\nconst c = 3;\n'); });
  await ensureRealTabActive(win, clickMenu);
  await win.evaluate(() => window.__catalaseEditor?.setPosition({ lineNumber: 2, column: 1 }));
  await clearToasts(win);
}

// Retries editorAlive() briefly before giving up. Confirmed via granular
// debug logging (2026-09-13, scenarios #145/#146/#150/#156/#157): the
// underlying app behavior was independently verified CORRECT at every one
// of these (real toasts, real file content) every time, yet this check
// alone reported false — consistent with a transient timing gap right
// after a native dialog interaction, not a real editor teardown. A single
// retry after a short delay costs nothing on a genuine failure (still
// returns false) but absorbs a real timing race if that's what this is.
async function healthy(win) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if ((await probe.editorAlive(win)) && (await win.evaluate(() => document.body !== null))) return true;
    } catch { /* fall through to retry */ }
    if (attempt === 0) await win.waitForTimeout(400);
  }
  return false;
}

function summarize(title) {
  console.log(`\n============================================================`);
  console.log(`  ${title}: ${pass} passed, ${fail} failed, ${blocked} blocked`);
  console.log(`============================================================`);
  if (fail > 0) { console.log('FAILED:'); results.filter((r) => r.verdict === 'FAIL').forEach((r) => console.log(`  - #${r.num} ${r.name}: ${r.reason}`)); }
  if (blocked > 0) { console.log('BLOCKED:'); results.filter((r) => r.verdict === 'BLOCK').forEach((r) => console.log(`  - #${r.num} ${r.name}: ${r.reason}`)); }
}

module.exports = { clickMenu, setup, probe, baseline, clearToasts, healthy, verdict, summarize, openA, ensureRealTabActive };
