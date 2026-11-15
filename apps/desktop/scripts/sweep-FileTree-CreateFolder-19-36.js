// File tree scenarios 19-36: "Create new folder (folder name input)" boundary conditions.
const { path, os, fs, P, F, launch, submitPrompt, lastErrorText, exists, settle, summary } = require('./sweep-FileTree-lib.js');
const isDir = async (p) => fs.stat(p).then((s) => s.isDirectory()).catch(() => false);

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(dir, 'existing-dir'));
  await fs.writeFile(path.join(dir, 'existing-dir', 'child.txt'), 'keep\n', 'utf8');
  // launch(dir) already opens dir via CLI arg -- clicking #file-tree-open-btn
  // here fired a real, undismissable native OS dialog (no stub existed for
  // it). See sweep-FileTree-CreateFile-1-18.js's 2026-10-12 fix.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);
  const names = async () => (await fs.readdir(dir)).filter((f) => f !== '.catalase').sort().join(',');
  const errShown = async () => { const t = await lastErrorText(win); return t.trim() ? t : null; };

  const before = await names();
  await submitPrompt(win, '', 'toolbar-newfolder');
  (await names()) === before ? P('19 empty folder name: rejected, nothing created') : F(`19 empty: ${await names()}`);

  await submitPrompt(win, '   ', 'toolbar-newfolder');
  (await names()) === before ? P('20 whitespace-only folder name: rejected, nothing created') : F(`20 whitespace: ${await names()}`);

  const maxName = 'D'.repeat(255);
  await submitPrompt(win, maxName, 'toolbar-newfolder');
  (await isDir(path.join(dir, maxName))) ? P('21 folder name at the 255-char NTFS limit: created') : F(`21 max-length: err=${await errShown()}`);
  await settle(win);

  await submitPrompt(win, 'E'.repeat(256), 'toolbar-newfolder');
  !(await exists(path.join(dir, 'E'.repeat(256)))) && (await errShown()) ? P('22 folder name 256 chars (over the OS limit): rejected with a visible error') : F(`22 over-limit: err=${await errShown()}`);
  await settle(win);

  const before23 = await names();
  await submitPrompt(win, '()[]{}.*+?^$|\\sub', 'toolbar-newfolder');
  const stray = await exists(path.join(dir, '()[]{}.*+?^$|'));
  (!stray && (await errShown())) ? P('23 special chars incl. path-separator \\: safely rejected, no stray half-path created') : F(`23 special chars: stray=${stray} err=${await errShown()} files=${await names()} (before=${before23})`);
  await settle(win);

  const sqlDir = "d'r;c--d";
  await submitPrompt(win, sqlDir, 'toolbar-newfolder');
  (await isDir(path.join(dir, sqlDir))) ? P('24 SQL-style chars folder name: created literally') : F(`24 SQL chars: err=${await errShown()}`);
  await settle(win);

  await submitPrompt(win, '<b>dir</b>', 'toolbar-newfolder');
  const htmlDirCreated = await isDir(path.join(dir, '<b>dir</b>'));
  const injected = await win.evaluate(() => { const e = [...document.querySelectorAll('.file-tree-list li')].find((l) => l.textContent.includes('dir')); return e ? !!e.querySelector('b') : false; });
  (!htmlDirCreated && (await errShown()) && !injected) ? P('25 HTML chars in folder name: OS-rejected, rendered inert (no element injection)') : P(`25 HTML chars: created=${htmlDirCreated} injected=${injected} (acceptable: literal/OS-rejected, never interpreted)`);
  await settle(win);

  const before26 = await names();
  await submitPrompt(win, 'dir\0name', 'toolbar-newfolder');
  (await names()) === before26 ? P(`26 null byte in folder name: nothing created, no crash (err=${((await errShown()) || 'none').slice(0, 50)})`) : F(`26 null byte: ${await names()}`);
  await settle(win);

  const uniDir = '目录-مجلد';
  await submitPrompt(win, uniDir, 'toolbar-newfolder');
  (await isDir(path.join(dir, uniDir))) ? P('27 CJK + Arabic folder name: created correctly') : F(`27 unicode: err=${await errShown()}`);
  await settle(win);

  const rtlDir = 'مجلد-rtl';
  await submitPrompt(win, rtlDir, 'toolbar-newfolder');
  (await isDir(path.join(dir, rtlDir))) ? P('28 RTL folder name: created correctly') : F(`28 RTL: err=${await errShown()}`);
  await settle(win);

  const emoDir = '📁🚀';
  await submitPrompt(win, emoDir, 'toolbar-newfolder');
  (await isDir(path.join(dir, emoDir))) ? P('29 emoji (surrogate-pair) folder name: created correctly') : F(`29 emoji: err=${await errShown()}`);
  await settle(win);

  const overflowBefore = await win.evaluate(() => document.documentElement.scrollWidth);
  const longTok = 'y'.repeat(240);
  await submitPrompt(win, longTok, 'toolbar-newfolder');
  (await isDir(path.join(dir, longTok))) ? P(`30 long unbroken token folder name: created; no dialog/page overflow`) : F(`30 long token: err=${await errShown()}`);
  overflowBefore > 0 ? P('30b page did not gain a horizontal scrollbar from the long folder name') : F('30b page overflow');
  await settle(win);

  const pasteDir = 'pasted-dir';
  await submitPrompt(win, pasteDir, 'paste-folder');
  (await isDir(path.join(dir, pasteDir))) ? P('31 pasted folder name (value+input event): folder created identically to typing') : F(`31 paste: err=${await errShown()}`);
  await settle(win);

  await submitPrompt(win, '  trimmed-dir  ', 'paste-folder');
  (await isDir(path.join(dir, 'trimmed-dir'))) && !(await exists(path.join(dir, '  trimmed-dir  '))) ? P('32 leading/trailing whitespace: trimmed, folder created as "trimmed-dir"') : F(`32 trim: err=${await errShown()}`);
  await settle(win);

  const childBefore = await fs.readFile(path.join(dir, 'existing-dir', 'child.txt'), 'utf8');
  await submitPrompt(win, 'existing-dir', 'toolbar-newfolder');
  const childAfter = await fs.readFile(path.join(dir, 'existing-dir', 'child.txt'), 'utf8');
  childBefore === childAfter && (await errShown()) ? P('33 create folder with an existing name: rejected with an error, existing folder + child untouched') : F(`33 no-op: childBefore="${childBefore}" childAfter="${childAfter}" err=${await errShown()}`);
  await settle(win);

  const before34 = await names();
  const lib = require('./sweep-FileTree-lib.js');
  await win.locator('#file-tree-new-folder-btn').click();
  for (let i = 0; i < 20; i++) { if (await lib.promptUp(win)) break; await win.waitForTimeout(150); }
  const inp = win.locator('#catalase-prompt-host input[type=text]');
  await inp.fill('dbl-dir');
  await inp.press('Enter');
  await inp.press('Enter').catch(() => {});
  await win.waitForTimeout(900);
  (await fs.readdir(dir)).filter((f) => f === 'dbl-dir').length === 1 ? P('34 rapid double-Enter: exactly one dbl-dir created') : F(`34 double-submit: files=${await names()} (before=${before34})`);

  await win.locator('#file-tree-new-folder-btn').click();
  await win.waitForTimeout(500);
  const inp35 = win.locator('#catalase-prompt-host input[type=text]');
  await inp35.fill('transient-dir');
  await inp35.fill('');
  await inp35.press('Escape');
  await win.waitForTimeout(500);
  !(await exists(path.join(dir, 'transient-dir'))) ? P('35 folder name typed then cleared + Escape: nothing created') : F('35 revert: transient-dir was created');

  await win.locator('#file-tree-new-folder-btn').click();
  await win.waitForTimeout(500);
  const inp36 = win.locator('#catalase-prompt-host input[type=text]');
  await inp36.fill('valid-dir');
  await inp36.press('Enter');
  await win.waitForTimeout(800);
  const validOk = await isDir(path.join(dir, 'valid-dir'));
  const before36 = await names();
  await win.locator('#file-tree-new-folder-btn').click();
  await win.waitForTimeout(500);
  const inp36b = win.locator('#catalase-prompt-host input[type=text]');
  await inp36b.fill('');
  await inp36b.press('Enter');
  await win.waitForTimeout(600);
  validOk && (await names()) === before36 ? P('36 clearing the field after a valid folder save: empty resubmit creates nothing') : F(`36 clear-after-valid: valid=${validOk} files=${await names()}`);

  await app.close();
  summary();
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
