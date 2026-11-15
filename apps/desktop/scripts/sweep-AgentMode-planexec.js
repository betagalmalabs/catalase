const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentmode-planexec-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  console.log('workspace:', dir);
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
  await win.evaluate(() => { const sel = document.getElementById('chat-mode'); sel.value = 'plan'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
  await win.locator('#chat-input').fill('Plan only: create a file named plan-exec.txt containing DONE. Short numbered plan.');
  await win.locator('#chat-input').press('Enter');
  for (let i = 0; i < 90; i++) { await win.waitForTimeout(2000); if (await win.locator('.plan-execute-btn').count()) break; }
  console.log('plan card:', await win.locator('.plan-card').count());
  if (!(await win.locator('.plan-execute-btn').count())) { console.log('NO PLAN CARD'); await app.close(); return; }
  await win.locator('.plan-execute-btn').last().click();
  let approved = null, file = null;
  for (let i = 0; i < 90; i++) {
    await win.waitForTimeout(2000);
    const b = win.locator('.tool-call-decision-btn[data-decision="approve"]:not([disabled])').first();
    if (!approved && await b.count()) { approved = true; console.log('execution paused for tool approval (manual gating inside plan execution) — approving'); await b.click().catch(()=>{}); }
    try { file = await fs.readFile(path.join(dir, 'plan-exec.txt'), 'utf8'); break; } catch {}
    const st = await win.evaluate(() => document.getElementById('chat-status')?.textContent);
    if (st && st.includes('connected') && i > 20 && !approved) { }
  }
  console.log('plan-exec.txt:', JSON.stringify(file));
  console.log('final status:', await win.evaluate(() => document.getElementById('chat-status')?.textContent));
  await app.close().catch(() => {});
})();
