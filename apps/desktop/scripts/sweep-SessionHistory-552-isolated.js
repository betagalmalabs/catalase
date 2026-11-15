// Isolated retry of scenario #552 (keyboard-activate Unarchive via Enter).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const WORKSPACE = path.join(os.tmpdir(), 'catalase-sh552-' + Date.now());
fs.mkdirSync(WORKSPACE, { recursive: true });

async function seedAndArchive(win, cb) {
  await cb('#session-history-new-btn').click();
  await win.waitForTimeout(700);
  await cb('#session-history-toggle').click();
  await win.waitForTimeout(500);
  await cb('#session-history-show-archived').check().catch(() => {});
  await win.waitForTimeout(300);
  const a = cb('.session-history-archive-btn[data-archived="false"]').first();
  if (await a.count()) { await a.click({ timeout: 5000 }); await win.waitForTimeout(500); }
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', '--disable-software-rasterizer', WORKSPACE],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await win.waitForTimeout(500);
  const cb = (sel) => win.locator(sel);
  await cb('#session-history-toggle').click();
  await win.waitForTimeout(500);
  await seedAndArchive(win, cb);
  const kbBtn = cb('.session-history-archive-btn[data-archived="true"]').first();
  console.log('archived targets available:', await kbBtn.count());
  if (await kbBtn.count()) {
    await kbBtn.focus();
    await win.keyboard.press('Enter');
    await win.waitForTimeout(600);
    const after = await cb('.session-history-archive-btn[data-archived="true"]').count();
    const body = await cb('#session-history-body').innerText();
    console.log('archived targets after Enter:', after);
    console.log('BODY:', body.replace(/\n/g, ' | '));
    console.log(after === 0 ? '#552 PASS: Enter activated Unarchive (target flipped to unarchived)' : '#552 FAIL: Enter did not activate the button');
  } else {
    console.log('#552 BLOCKED: could not seed an archived target even in isolation');
  }
  await app.close();
})().catch((e) => { console.error('ERR', e.message.split('\n')[0]); process.exit(1); });
