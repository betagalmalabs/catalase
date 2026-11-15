// Shared launcher/assert helpers for the sweep-FileTree-* scenario sweeps
// (File tree area, scenarios 1-70). Extracted from test-filetree-crud.js's
// launch pattern so every script drives the REAL app the same way.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };
const SK = (m) => console.log('  SKIP  ' + m);

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), dir],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  win.on('crash', () => console.error('  [renderer crashed]'));
  win.on('close', () => console.error('  [window closed]'));
  win.on('console', (msg) => { if (msg.type() === 'error') console.error('  [console error]', msg.text()); });
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  return { app, win };
}

// True when the in-app prompt dialog (catalase-prompt-host) is up.
async function promptUp(win) {
  return win.evaluate(() => {
    const h = document.getElementById('catalase-prompt-host');
    return !!(h && h.firstElementChild && h.querySelector('input[type=text]'));
  });
}

// Opens New File / New Folder / Rename via the toolbar buttons or the
// context menu, fills the prompt input, presses Enter.
async function submitPrompt(win, value, how = 'toolbar-newfile') {
  // `how` selects which button opens the dialog ('toolbar-newfile' |
  // 'toolbar-newfolder') and separately whether the value is typed (fill)
  // or inserted wholesale ('paste' = set value + input event).
  const open = (how === 'toolbar-newfolder' || how === 'paste-folder') ? 'newfolder' : 'newfile';
  const pasteMode = how === 'paste' || how === 'paste-folder';
  const btnSel = open === 'newfolder' ? '#file-tree-new-folder-btn' : '#file-tree-new-file-btn';
  {
    for (let attempt = 0; attempt < 3; attempt++) {
      await win.locator(btnSel).click();
      let up = false;
      for (let i = 0; i < 13; i++) { if ((up = await promptUp(win))) break; await win.waitForTimeout(200); }
      if (up) break;
      console.log(`  ...retry ${attempt + 1}: dialog not up after ${btnSel} click (possible agent contention)`);
      await win.waitForTimeout(1500);
    }
  }
  for (let i = 0; i < 20; i++) { if (await promptUp(win)) break; await win.waitForTimeout(150); }
  if (!(await promptUp(win))) throw new Error('prompt dialog never appeared');
  const input = win.locator('#catalase-prompt-host input[type=text]');
  if (pasteMode) await input.evaluate((el, v) => {
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  else await input.fill(value);
  await input.press('Enter');
  await win.waitForTimeout(700);
}

// Right-clicks a tree entry and picks a context-menu label.
async function ctx(win, entryName, label) {
  await win.locator(`.file-tree-list >> text=${entryName}`).first().click({ button: 'right' });
  await win.waitForTimeout(400);
  const item = win.locator('.file-tree-context-menu div', { hasText: label }).first();
  if (!(await item.isVisible().catch(() => false))) throw new Error(`ctx item "${label}" not visible for ${entryName}`);
  return item;
}

// Visible inline error the tree shows for failed operations.
const lastErrorText = (win) => win.evaluate(() => {
  const els = document.querySelectorAll('.file-tree-error');
  return els.length ? els[els.length - 1].textContent : '';
});
const exists = (p) => fs.access(p).then(() => true).catch(() => false);

// Waits out the 6s showOpError auto-remove so error banners don't bleed
// between scenarios in the same window.
async function settle(win) { await win.waitForTimeout(6600); }

module.exports = { electron, path, os, fs, P, F, SK, launch, promptUp, submitPrompt, ctx, lastErrorText, exists, settle, summary: () => console.log(`\nRESULT pass=${pass} fail=${fail}`) };
