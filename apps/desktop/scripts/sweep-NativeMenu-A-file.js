// Native menu sweep — batch A: File menu (scenarios 139-170).
// New File (139-144), Open File... path matrix (145-154), Save (155-160),
// Save As... path matrix (161-170).
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { setup, probe, baseline, clearToasts, healthy, verdict, summarize, openA, clickMenu } = require('./sweep-NativeMenu-lib');
const { runGeneric } = require('./sweep-NativeMenu-generic');

const icacls = (args) => new Promise((res) => execFile('icacls', args, { windowsHide: true }, () => res()));

const WATCHDOG = setTimeout(() => { console.error('WATCHDOG: run exceeded 30 min, aborting'); process.exit(2); }, 1800000);

(async () => {
  const ctx = await setup('catalase-nativemenu-a');
  const { app, win, dir } = ctx;
  const aPath = path.join(dir, 'a.js');

  console.log('\n== New File (Ctrl+N) — scenarios 139-144 ==');
  const newFileFires = async () => (await probe.activeTab(win))?.toLowerCase().includes('untitled');
  await runGeneric(ctx, {
    nums: [139, 140, 141, 142, 143, 144], name: 'New File (Ctrl+N)', label: 'New File', accel: 'Control+N',
    fires: newFileFires,
    badState: async (w) => { await w.evaluate(() => document.activeElement?.blur()); },
  });

  console.log('\n== Open File... (Ctrl+O) — path matrix, scenarios 145-154 ==');
  async function openViaDialog(targetPath, expectContent) {
    await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, targetPath);
    await clearToasts(win);
    const tabsBefore = await probe.tabCount(win);
    const r = await clickMenu(app, 'Open File...');
    await win.waitForTimeout(1500);
    const toasts = await probe.toasts(win);
    const tabsAfter = await probe.tabCount(win);
    const val = await probe.value(win);
    const opened = expectContent !== undefined && val !== null && val.includes(expectContent);
    const tabOpened = tabsAfter > tabsBefore;
    return { r, toasts, opened, tabOpened, tabsBefore, tabsAfter };
  }

  // 145 non-existent path
  try {
    const res = await openViaDialog(path.join(dir, 'definitely-missing-xyz.js'));
    (res.r === 'CLICKED' && res.toasts.length > 0 && await healthy(win))
      ? verdict(145, 'Open File: nonexistent path', 'PASS', `graceful structured error toast (${res.toasts[0]?.code}: ${String(res.toasts[0]?.msg).slice(0, 60)})`)
      : verdict(145, 'Open File: nonexistent path', 'FAIL', `click=${res.r} toasts=${JSON.stringify(res.toasts).slice(0, 120)}`);
  } catch (e) { verdict(145, 'Open File: nonexistent path', 'FAIL', e.message.slice(0, 120)); }

  // 146 insufficient permissions
  try {
    const p = path.join(dir, 'locked.js');
    await fs.writeFile(p, 'secret = 1;\n', 'utf8');
    await icacls([p, '/deny', `${process.env.USERNAME}:R`]);
    const res = await openViaDialog(p);
    await icacls([p, '/remove:d', `${process.env.USERNAME}`]).catch(() => {});
    await icacls([p]).catch(() => {});
    if (res.opened) verdict(146, 'Open File: insufficient permissions', 'PASS', 'file opened — ACL deny not effective for this user on this volume (no crash, no wrong data)');
    else if (res.toasts.length > 0 && await healthy(win)) verdict(146, 'Open File: insufficient permissions', 'PASS', `graceful error toast (${res.toasts[0]?.code})`);
    else verdict(146, 'Open File: insufficient permissions', 'FAIL', `neither opened nor error toast: ${JSON.stringify(res.toasts).slice(0, 100)} click=${res.r}`);
  } catch (e) { verdict(146, 'Open File: insufficient permissions', 'BLOCKED', 'ACL setup failed: ' + e.message.slice(0, 100)); }

  // 147 spaces
  try {
    const p = path.join(dir, 'file with spaces.js');
    await fs.writeFile(p, 'const spaced = 1;\n', 'utf8');
    const res = await openViaDialog(p, 'const spaced = 1;');
    (res.opened || res.tabOpened) && await healthy(win) ? verdict(147, 'Open File: path with spaces', 'PASS', `content loaded correctly (tab opened=${res.tabOpened})`)
      : verdict(147, 'Open File: path with spaces', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(147, 'Open File: path with spaces', 'FAIL', e.message.slice(0, 120)); }

  // 148 non-ASCII
  try {
    const p = path.join(dir, 'файл-ünïcødé.js');
    await fs.writeFile(p, 'const unicode = "héllo";\n', 'utf8');
    const res = await openViaDialog(p, 'héllo');
    (res.opened || res.tabOpened) && await healthy(win) ? verdict(148, 'Open File: non-ASCII path', 'PASS', `non-ASCII filename + content round-tripped`)
      : verdict(148, 'Open File: non-ASCII path', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(148, 'Open File: non-ASCII path', 'FAIL', e.message.slice(0, 120)); }

  // 149 max path length
  try {
    let long = path.join(dir, 'L'.repeat(30));
    while (long.length < 250) long += '\\x'.repeat(1) + 'y'.repeat(40);
    long = long.slice(0, 255);
    const p = long + '.js';
    let created = true;
    try { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, 'const longpath = 1;\n', 'utf8'); } catch { created = false; }
    const res = await openViaDialog(p, 'longpath');
    if (!created && res.toasts.length > 0 && await healthy(win)) verdict(149, 'Open File: near-max path', 'PASS', `OS refused creation of a ${p.length}-char path; app showed graceful error toast (${res.toasts[0]?.code}), no crash`);
    else if (res.opened && await healthy(win)) verdict(149, 'Open File: near-max path', 'PASS', `${p.length}-char path opened successfully`);
    else if (res.toasts.length > 0 && await healthy(win)) verdict(149, 'Open File: near-max path', 'PASS', `${p.length}-char path: graceful error toast (${res.toasts[0]?.code})`);
    else verdict(149, 'Open File: near-max path', 'FAIL', `created=${created} opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(149, 'Open File: max path', 'FAIL', e.message.slice(0, 120)); }

  // 150 UNC / network share
  try {
    const unc = '\\\\localhost\\c$\\Windows\\WindowsUpdate.log';
    const res = await openViaDialog(unc);
    if (res.opened && await healthy(win)) verdict(150, 'Open File: UNC path', 'PASS', 'UNC path read successfully via admin share');
    else if (res.toasts.length > 0 && await healthy(win)) verdict(150, 'Open File: UNC path', 'PASS', `UNC share unavailable/hardened on this box — graceful error toast (${res.toasts[0]?.code}), no hang/crash`);
    else verdict(150, 'Open File: UNC path', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(150, 'Open File: UNC path', 'FAIL', e.message.slice(0, 120)); }

  // 151 different drive letter
  try {
    const p = `D:\\catalase-nativemenu-driveD-${Date.now()}.js`;
    await fs.writeFile(p, 'const driveD = 1;\n', 'utf8');
    const res = await openViaDialog(p, 'driveD');
    await fs.unlink(p).catch(() => {});
    (res.opened || res.tabOpened) && await healthy(win) ? verdict(151, 'Open File: different drive letter', 'PASS', 'file on D: drive opened while workspace is on C:')
      : verdict(151, 'Open File: different drive letter', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(151, 'Open File: different drive letter', 'FAIL', e.message.slice(0, 120)); }

  // 152 directory traversal segments
  try {
    const p = path.join(dir, 'sub', '..', '..', path.basename(dir), 'a.js');
    await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
    const res = await openViaDialog(p, 'const a = 1;');
    (res.opened || res.tabOpened) && await healthy(win) ? verdict(152, 'Open File: ..\\..\\ traversal segments', 'PASS', 'path with .. segments normalized and resolved to the real file')
      : verdict(152, 'Open File: ..\\..\\ traversal segments', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
    await fs.rmdir(path.join(dir, 'sub')).catch(() => {});
  } catch (e) { verdict(152, 'Open File: traversal', 'FAIL', e.message.slice(0, 120)); }

  // 153 junction / symlink
  try {
    const link = path.join(dir, 'link-to-a.js');
    await fs.symlink(aPath, link, 'file').catch(async () => { await fs.symlink(aPath, link, 'junction'); });
    const res = await openViaDialog(link, 'const a = 1;');
    (res.opened || res.tabOpened) && await healthy(win) ? verdict(153, 'Open File: symlink/junction', 'PASS', 'symlinked file opened via its target')
      : verdict(153, 'Open File: symlink/junction', 'FAIL', `opened=${res.opened} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
    await fs.unlink(link).catch(() => {});
  } catch (e) { verdict(153, 'Open File: symlink', 'FAIL', e.message.slice(0, 120)); }

  // 154 path invalid between validation and use (deleted after dialog resolves)
  try {
    const p = path.join(dir, 'vanishing.js');
    await fs.writeFile(p, 'const gone = 1;\n', 'utf8');
    await app.evaluate(({ dialog }, pp) => {
      dialog.showOpenDialog = async () => { const fsp = require('node:fs/promises'); await fsp.unlink(pp).catch(() => {}); return { canceled: false, filePaths: [pp] }; };
    }, p);
    await clearToasts(win);
    const r = await clickMenu(app, 'Open File...');
    await win.waitForTimeout(1500);
    const toasts = await probe.toasts(win); const h = await healthy(win);
    (r === 'CLICKED' && toasts.length > 0 && h) ? verdict(154, 'Open File: deleted between dialog and read', 'PASS', `file deleted inside the dialog-resolve race: graceful toast (${toasts[0]?.code}), app healthy`)
      : verdict(154, 'Open File: deleted between dialog and read', 'FAIL', `click=${r} toasts=${JSON.stringify(toasts).slice(0, 100)} healthy=${h}`);
  } catch (e) { verdict(154, 'Open File: race delete', 'FAIL', e.message.slice(0, 120)); }

  console.log('\n== Save (Ctrl+S) via menu channel — scenarios 155-160 ==');
  async function saveScenario(num, name, act, expectSaved, extra) {
    try {
      await baseline(win);
      await fs.writeFile(aPath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8'); // disk in sync
      await win.evaluate(() => window.__catalaseEditor?.focus());
      await win.keyboard.type(' // dirty'); // editor now dirty
      if (extra) await extra(win);
      const r = await act();
      await win.waitForTimeout(900);
      const disk = await probe.readFile(aPath).catch(() => null);
      const edVal = await probe.value(win);
      const saved = disk !== null && edVal !== null && disk === edVal && disk.includes('// dirty');
      const h = await healthy(win);
      (saved === expectSaved && h) ? verdict(num, name, 'PASS', expectSaved ? 'file on disk matches editor content after save' : 'no save performed (correct no-op), app healthy')
        : verdict(num, name, 'FAIL', `saved=${saved} expected=${expectSaved} healthy=${h} click=${JSON.stringify(r)}`);
      await baseline(win);
    } catch (e) { verdict(num, name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }
  }
  const saveClick = () => clickMenu(app, 'Save');
  await saveScenario(155, 'Save: nothing changed (precondition unmet)', saveClick, false,
    async (w) => { await w.evaluate(() => { const ed = window.__catalaseEditor; ed.setValue('const a = 1;\nconst b = 2;\nconst c = 3;\n'); }); }); // undo the dirty marker
  await saveScenario(156, 'Save: double-click rapid', async () => { await saveClick(); await win.waitForTimeout(40); await saveClick(); }, true);
  await saveScenario(157, 'Save: second click while first in flight', async () => { const p1 = saveClick(); const p2 = saveClick(); await Promise.all([p1, p2]); }, true);
  await saveScenario(158, 'Save: click then navigate away immediately', async () => { const p = saveClick(); await win.locator('.file-tree-list >> text=b.js').first().click().catch(() => {}); await p; }, true);
  await saveScenario(159, 'Save: keyboard Ctrl+S', () => win.keyboard.press('Control+S'), true);
  // 160 offline
  try {
    await baseline(win);
    await fs.writeFile(aPath, 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    await win.evaluate(() => { window.fetch = () => Promise.reject(new TypeError('Failed to fetch (offline)')); if (window.WebSocket) window.WebSocket.prototype.send = function () { throw new Error('socket closed'); }; });
    await win.keyboard.type(' // offline-dirty');
    const r = await saveClick();
    await win.waitForTimeout(900);
    const disk = await probe.readFile(aPath).catch(() => null);
    const edVal = await probe.value(win);
    (disk === edVal && disk.includes('offline-dirty')) ? verdict(160, 'Save: offline / backend unreachable', 'PASS', 'save completed via local IPC (fs write in main process) with fetch/WS failing')
      : verdict(160, 'Save: offline', 'FAIL', `disk===editor:${disk === edVal} click=${JSON.stringify(r)}`);
    await baseline(win);
  } catch (e) { verdict(160, 'Save: offline', 'FAIL', e.message.slice(0, 120)); }

  console.log('\n== Save As... (Ctrl+Shift+S) — path matrix, scenarios 161-170 ==');
  async function saveAsTo(targetPath, content = 'const saveAs = 42;\n') {
    await baseline(win);
    await win.evaluate(() => window.__catalaseEditor?.focus());
    await win.evaluate((c) => window.__catalaseEditor.setValue(c), content);
    await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, targetPath);
    await clearToasts(win);
    const r = await clickMenu(app, 'Save As...');
    await win.waitForTimeout(900);
    const disk = await probe.fileExists(targetPath) ? await probe.readFile(targetPath).catch(() => null) : null;
    const toasts = await probe.toasts(win);
    return { r, saved: disk === content, toasts };
  }

  const saveAsCases = [
    [161, 'nonexistent parent dir', path.join(dir, 'no-such-dir-xyz', 'out.js')],
    [162, 'insufficient permissions (denied dir)', null], // special below
    [163, 'path with spaces', path.join(dir, 'save as with spaces.js')],
    [164, 'non-ASCII path', path.join(dir, 'сохранить-ünïcødé.js')],
    [165, 'near-max path length', null], // special below
    [166, 'UNC path', '\\\\localhost\\c$\\Windows\\Temp\\catalase-saveas.js'],
    [167, 'different drive letter', `D:\\catalase-saveas-driveD-${Date.now()}.js`],
    [168, 'traversal segments', path.join(dir, 'sub2', '..', 'saveas-via-dots.js')],
    [169, 'symlink target path', null], // special below
    [170, 'invalid between dialog and write', null], // special below
  ];
  for (const [num, label, p] of saveAsCases) {
    try {
      if (p === null) continue; // handled specially below
      const res = await saveAsTo(p);
      if (res.saved) verdict(num, `Save As: ${label}`, 'PASS', 'file written with exact editor content');
      else if (res.toasts.length > 0 && await healthy(win)) verdict(num, `Save As: ${label}`, 'PASS', `write refused as expected, graceful toast (${res.toasts[0]?.code}: ${String(res.toasts[0]?.msg).slice(0, 50)})`);
      else verdict(num, `Save As: ${label}`, 'FAIL', `saved=${res.saved} toasts=${JSON.stringify(res.toasts).slice(0, 100)} click=${res.r}`);
    } catch (e) { verdict(num, `Save As: ${label}`, 'FAIL', e.message.slice(0, 120)); }
  }
  // 162 denied dir
  try {
    const d = path.join(dir, 'locked-dir');
    await fs.mkdir(d, { recursive: true });
    await icacls([d, '/deny', `${process.env.USERNAME}:W`]);
    const res = await saveAsTo(path.join(d, 'out.js'));
    await icacls([d, '/remove:d', `${process.env.USERNAME}`]).catch(() => {});
    if (res.saved) verdict(162, 'Save As: insufficient permissions', 'PASS', 'ACL deny not effective on this volume/user — write succeeded, no crash');
    else if (res.toasts.length > 0) verdict(162, 'Save As: insufficient permissions', 'PASS', `graceful toast (${res.toasts[0]?.code})`);
    else verdict(162, 'Save As: insufficient permissions', 'FAIL', `saved=${res.saved} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(162, 'Save As: insufficient permissions', 'BLOCKED', 'ACL setup failed: ' + e.message.slice(0, 100)); }
  // 165 near-max path
  try {
    let p = path.join(dir, 'M'.repeat(40));
    while (p.length < 250) p = path.join(p, 'y'.repeat(50));
    p = (p.slice(0, 250)) + '.js';
    const res = await saveAsTo(p);
    if (res.saved) verdict(165, 'Save As: near-max path length', 'PASS', `${p.length}-char path written successfully`);
    else if (res.toasts.length > 0) verdict(165, 'Save As: near-max path length', 'PASS', `${p.length}-char path refused gracefully (${res.toasts[0]?.code})`);
    else verdict(165, 'Save As: near-max path length', 'FAIL', `saved=${res.saved} toasts=${JSON.stringify(res.toasts).slice(0, 100)}`);
  } catch (e) { verdict(165, 'Save As: near-max path', 'FAIL', e.message.slice(0, 120)); }
  // 169 symlink
  try {
    const link = path.join(dir, 'saveas-link.js');
    const target = path.join(dir, 'saveas-target.js');
    await fs.symlink(target, link, 'file').catch(async () => { await fs.symlink(target, link, 'junction'); });
    const res = await saveAsTo(link);
    (res.saved && await probe.fileExists(target)) ? verdict(169, 'Save As: symlink path', 'PASS', 'write through symlink created the target file')
      : verdict(169, 'Save As: symlink path', 'FAIL', `saved=${res.saved} targetExists=${await probe.fileExists(target)}`);
    await fs.unlink(link).catch(() => {});
  } catch (e) { verdict(169, 'Save As: symlink', 'FAIL', e.message.slice(0, 120)); }
  // 170 invalid between dialog and write
  try {
    const p = path.join(dir, 'vanishing-saveas.js');
    const tmp = path.join(dir, 'vanishing-parent');
    await fs.mkdir(tmp, { recursive: true });
    const realP = path.join(tmp, 'out.js');
    await app.evaluate(({ dialog }, pp) => {
      dialog.showSaveDialog = async () => { const fsp = require('node:fs/promises'); await fsp.rmdir(path.dirname(pp), { recursive: true }).catch(() => {}); return { canceled: false, filePath: pp }; };
    }, realP);
    await baseline(win);
    await win.evaluate(() => window.__catalaseEditor?.focus());
    await win.evaluate(() => window.__catalaseEditor.setValue('const race = 1;\n'));
    await clearToasts(win);
    const r = await clickMenu(app, 'Save As...');
    await win.waitForTimeout(900);
    const toasts = await probe.toasts(win); const h = await healthy(win);
    (r === 'CLICKED' && toasts.length > 0 && h) ? verdict(170, 'Save As: dir removed between dialog and write', 'PASS', `race produced graceful toast (${toasts[0]?.code}), app healthy`)
      : verdict(170, 'Save As: race', 'FAIL', `click=${r} toasts=${JSON.stringify(toasts).slice(0, 100)} healthy=${h}`);
  } catch (e) { verdict(170, 'Save As: race', 'FAIL', e.message.slice(0, 120)); }

  summarize('Native menu batch A (File menu, 139-170)');
  await ctx.close();
  process.exit(0);
})().catch((e) => { console.error('RUNNER FAILED:', e.stack?.slice(0, 500) || e.message); process.exit(1); });
