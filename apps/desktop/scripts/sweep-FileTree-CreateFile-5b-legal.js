// Confirming #5: legal-only special chars in a filename must create literally.
const { path, os, fs, P, F, launch, submitPrompt, lastErrorText, exists, settle, summary } = require('./sweep-FileTree-lib.js');
(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  // launch(dir) already opens dir via CLI arg -- clicking #file-tree-open-btn
  // here fired a real, undismissable native OS dialog (no stub existed for
  // it). See sweep-FileTree-CreateFile-1-18.js's 2026-10-12 fix for the
  // full story; same bug, same fix, across every file in this family.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);
  const legal = '()[]{}.+^$!#%~ -a.txt';
  await submitPrompt(win, legal);
  (await exists(path.join(dir, legal))) ? P(`5c legal-only special chars "${legal}": created literally`) : F(`5c legal special chars: err=${await lastErrorText(win)}`);
  await app.close();
  summary();
})().catch((e) => { console.error('ERR', e); process.exit(1); });
