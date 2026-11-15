// Focused diagnostic: (1) real write -> approve -> Undo, capture undo_result;
// (2) retry real plan-mode turn (#386) with longer window + transcript dump.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);
  return { app, win };
}
const chatText = (win) => win.evaluate(() => (document.querySelector('.chat-messages')?.innerText || '').slice(-1500));

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentmode-diag-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  console.log('workspace:', dir);
  const { app, win } = await launch(dir);
  try {
    // --- 1) real write + undo ---
    await win.evaluate(() => { const mode = document.getElementById('chat-mode'); mode.value = 'agent'; mode.dispatchEvent(new Event('change', { bubbles: true })); const sel = document.getElementById('chat-agent-permission-mode'); sel.value = 'manual'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    await win.locator('#chat-input').fill('Use the write_file tool to create a file named undo-diag.txt containing exactly: BEFORE_UNDO');
    await win.locator('#chat-input').press('Enter');
    const btn = win.locator('.tool-call-decision-btn[data-decision="approve"]:not([disabled])').first();
    await btn.waitFor({ timeout: 120000 });
    await btn.click();
    await win.waitForFunction(() => !!document.querySelector('.tool-call-undo-btn:not([disabled])'), null, { timeout: 30000 }).catch(() => {});
    console.log('file after write:', await fs.readFile(path.join(dir, 'undo-diag.txt'), 'utf8').catch(() => 'MISSING'));
    const ub = win.locator('.tool-call-undo-btn:not([disabled])').first();
    console.log('undo btn count:', await ub.count());
    if (await ub.count()) {
      await ub.click();
      await win.waitForTimeout(12000);
      console.log('file after undo:', await fs.readFile(path.join(dir, 'undo-diag.txt'), 'utf8').catch(() => 'MISSING'));
      console.log('undo btn label:', await win.evaluate(() => document.querySelector('.tool-call-undo-btn')?.textContent));
      console.log('--- chat tail ---'); console.log(await chatText(win));
    }
    // --- 2) plan mode retry ---
    await win.evaluate(() => { const mode = document.getElementById('chat-mode'); mode.value = 'plan'; mode.dispatchEvent(new Event('change', { bubbles: true })); });
    await win.locator('#chat-input').fill('Plan: how to add a README to this project. Give a short numbered plan only.');
    await win.locator('#chat-input').press('Enter');
    for (let i = 0; i < 60; i++) {
      await win.waitForTimeout(2000);
      if (await win.locator('.plan-execute-btn').count()) break;
    }
    console.log('plan cards:', await win.locator('.plan-card').count());
    const st = await win.evaluate(() => document.getElementById('chat-status')?.textContent);
    console.log('status:', st);
    if (await win.locator('.plan-execute-btn').count()) {
      const n0 = await win.evaluate(() => performance.now());
      await win.locator('.plan-execute-btn').last().click();
      await win.waitForTimeout(5000);
      console.log('after execute status:', await win.evaluate(() => document.getElementById('chat-status')?.textContent));
      console.log('planTabUrls:', await win.evaluate(() => [...document.querySelectorAll('.tab')].map((t) => t.textContent).join('|')));
      void n0;
    } else {
      console.log('--- chat tail (plan fail) ---'); console.log(await chatText(win));
    }
  } catch (e) {
    console.error('DIAG ERROR', e);
  } finally {
    await app.close().catch(() => {});
  }
})();
