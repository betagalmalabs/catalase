// Verifies the chat-status sprite (small 28px animated character icon next
// to the status text) was cleanly removed per user request ("no need for
// this character and animation here any more") -- the plain-text status
// line + emoji icon must still work correctly with no leftover DOM/CSS
// hooks for the deleted sprite system.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});

  const spritePanelExists = await win.locator('#chat-sprite-panel').count();
  if (spritePanelExists === 0) {
    P('#chat-sprite-panel no longer exists in the DOM');
  } else {
    F('#chat-sprite-panel still present in the DOM -- removal incomplete');
  }

  const statusText = await win.locator('#chat-status-text').textContent();
  if (/connected/i.test(statusText || '')) {
    P(`plain-text status line still works correctly: "${statusText}"`);
  } else {
    F(`status text did not show connected state: "${statusText}"`);
  }

  const statusIcon = await win.locator('#chat-status-icon').textContent();
  if (statusIcon && statusIcon.trim().length > 0) {
    P(`emoji status icon still renders: "${statusIcon}"`);
  } else {
    F('emoji status icon is empty/missing');
  }

  await app.close().catch(() => {});
  console.log(`\nNO-SPRITE SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
