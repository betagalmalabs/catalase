const { _electron: electron } = require('playwright');
const path = require('node:path'); const fs = require('node:fs/promises'); const os = require('node:os');
(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentmode-362-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: require('electron'), args: [path.join(__dirname, '..', 'main', 'main.js')], cwd: path.join(__dirname, '..'), env });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);
  const rejBtns = await win.locator('.tool-call-decision-btn[data-decision="reject"]').count();
  let errs = 0; win.on('pageerror', () => errs++);
  await win.evaluate(() => { const m = document.querySelector('.chat-messages'); if (m) m.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await win.waitForTimeout(400);
  console.log(`#362 reject precondition-not-met: reject buttons on screen=${rejBtns}, pageerrors=${errs}`);
  await app.close().catch(() => {});
})();
