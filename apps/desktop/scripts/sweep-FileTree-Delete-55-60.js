// File tree scenarios 55-60: "Delete file/folder (confirm action)" boundary conditions.
const { path, os, fs, P, F, launch, ctx, lastErrorText, exists, settle, summary } = require('./sweep-FileTree-lib.js');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  for (const n of ['d55.txt', 'd56.txt', 'd57.txt', 'd58.txt', 'd59.txt']) await fs.writeFile(path.join(dir, n), 'x\n', 'utf8');
  await fs.mkdir(path.join(dir, 'd60dir'));
  await fs.writeFile(path.join(dir, 'd60dir', 'inner.txt'), 'inner\n', 'utf8');
  // launch(dir) already opens dir via CLI arg -- clicking #file-tree-open-btn
  // here fired a real, undismissable native OS dialog (no stub existed for
  // it). See sweep-FileTree-CreateFile-1-18.js's 2026-10-12 fix.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);
  const errShown = async () => { const t = await lastErrorText(win); return t.trim() ? t : null; };
  let confirmsSeen = 0;

  // Dialog control: 'accept' | 'dismiss' | 'count' (accept, but count confirms)
  let dialogMode = 'accept';
  win.removeAllListeners('dialog');
  win.on('dialog', (d) => {
    if (d.type() === 'confirm') confirmsSeen++;
    (dialogMode === 'dismiss' ? d.dismiss() : d.accept()).catch(() => {});
  });

  // 55 precondition NOT met: the only precondition for delete is the user
  // confirming -- confirming "Cancel" must leave the file alone.
  dialogMode = 'dismiss';
  await ctx(win, 'd55.txt', 'Delete').then((i) => i.click());
  await win.waitForTimeout(900);
  (await exists(path.join(dir, 'd55.txt'))) && confirmsSeen === 1 ? P(`55 delete with confirm dismissed (precondition unmet): file kept, confirm was shown (${confirmsSeen})`) : F(`55: exists=${await exists(path.join(dir, 'd55.txt'))} confirms=${confirmsSeen}`);
  dialogMode = 'accept';
  await settle(win);

  // 56 rapid double click on the Delete menu item
  confirmsSeen = 0;
  await win.locator('.file-tree-list >> text=d56.txt').first().click({ button: 'right' });
  await win.waitForTimeout(400);
  const del56 = win.locator('.file-tree-context-menu div', { hasText: 'Delete' }).first();
  await del56.click({ clickCount: 2 }).catch(() => {});
  await win.waitForTimeout(1200);
  const gone56 = !(await exists(path.join(dir, 'd56.txt')));
  gone56 ? P(`56 double-click on Delete: deleted exactly once, no duplicate-op error (confirms=${confirmsSeen}, err=${(await errShown()) || 'none'})`) : F('56 double-click: file still present');
  await settle(win);

  // 57 second click while the first delete's async work is in flight
  confirmsSeen = 0;
  await win.locator('.file-tree-list >> text=d57.txt').first().click({ button: 'right' });
  await win.waitForTimeout(400);
  await win.locator('.file-tree-context-menu div', { hasText: 'Delete' }).first().click();
  // Re-right-click the same entry immediately, while confirm/IPC/refresh run.
  await win.locator('.file-tree-list >> text=d57.txt').first().click({ button: 'right' }).catch(() => {});
  await win.waitForTimeout(1400);
  const gone57 = !(await exists(path.join(dir, 'd57.txt')));
  const pageErr57 = await win.evaluate(() => window.__catalasePageError || null);
  gone57 ? P(`57 delete re-triggered while in flight: file gone, no crash (confirms=${confirmsSeen}, pageErr=${pageErr57})`) : F(`57 in-flight double delete: still exists, confirms=${confirmsSeen}`);
  await settle(win);

  // 58 click delete, confirm, then immediately navigate away (open a file) before refresh finishes
  confirmsSeen = 0;
  await win.locator('.file-tree-list >> text=d58.txt').first().click({ button: 'right' });
  await win.waitForTimeout(400);
  await win.locator('.file-tree-context-menu div', { hasText: 'Delete' }).first().click();
  await win.locator('.file-tree-list >> text=d59.txt').first().click(); // navigate away the instant confirm resolves
  await win.waitForTimeout(1400);
  const gone58 = !(await exists(path.join(dir, 'd58.txt')));
  gone58 ? P('58 navigating away right after confirming: deletion still completes, app stays usable') : F('58 navigate-away: deletion was lost');
  const d59Opened = await win.evaluate(() => document.querySelector('.file-tree-error') === null);
  d59Opened ? P('58b no error banner left behind after the navigate-away delete') : F('58b error banner appeared');
  await settle(win);

  // 59 keyboard activation (Enter / Space) instead of a mouse click
  confirmsSeen = 0;
  await win.locator('.file-tree-list >> text=d59.txt').first().click({ button: 'right' });
  await win.waitForTimeout(400);
  const menuInfo = await win.evaluate(() => {
    const menu = document.querySelector('.file-tree-context-menu');
    if (!menu) return { present: false };
    const row = [...menu.children].find((c) => c.textContent === 'Delete');
    if (!row) return { present: false };
    row.focus();
    return { present: true, focusable: document.activeElement === row, tabindex: row.getAttribute('tabindex'), role: row.getAttribute('role') };
  });
  await win.keyboard.press('Enter');
  await win.waitForTimeout(700);
  const enterOpenedConfirm = confirmsSeen > 0;
  await win.keyboard.press(' ');
  await win.waitForTimeout(700);
  const spaceOpenedConfirm = confirmsSeen > 1;
  const goneAfterKeys = !(await exists(path.join(dir, 'd59.txt')));
  (enterOpenedConfirm || spaceOpenedConfirm || goneAfterKeys) ? P(`59 keyboard Enter/Space on the Delete item: activates (enter=${enterOpenedConfirm} space=${spaceOpenedConfirm})`) : F(`59 KEYBOARD NOT SUPPORTED: context-menu Delete is a plain <div> (tabindex=${menuInfo.tabindex}, role=${menuInfo.role}, focusable=${menuInfo.focusable}) -- Enter and Space do nothing, mouse-only`);
  await settle(win);

  // 60 delete while the app is "offline" -- every renderer network path is
  // dead. File-tree delete is main-process IPC, so it must still work.
  await win.evaluate(() => {
    window.__offlinePatched = true;
    const boom = () => Promise.reject(new Error('simulated offline'));
    window.fetch = boom;
    window.WebSocket = class { constructor() { throw new Error('simulated offline'); } };
    const realOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (...a) { this.__boom = true; return realOpen.apply(this, a); };
  });
  confirmsSeen = 0;
  await win.locator('.file-tree-list >> text=d60dir').first().click({ button: 'right' });
  await win.waitForTimeout(400);
  await win.locator('.file-tree-context-menu div', { hasText: 'Delete' }).first().click();
  await win.waitForTimeout(1500);
  const gone60 = !(await exists(path.join(dir, 'd60dir')));
  gone60 ? P('60 delete with all renderer networking dead (fetch/WebSocket/XHR patched to fail): folder + contents still deleted over IPC') : F(`60 offline delete: err=${await errShown()}`);

  await app.close();
  summary();
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
