// Isolated retry of scenario #419 (non-ASCII workspace path) split out from
// sweep-MCPServers-e2e.js after the combined run's Electron instance crashed
// partway through (suspected cross-agent resource contention -- multiple
// concurrent test agents were hitting the same ai-backend.exe and spawning
// their own Electron instances at the same time). Retrying once in isolation
// per the contention-retry guidance before concluding this is a real bug.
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
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.waitForTimeout(3000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(400);
  }
  return { app, win };
}

(async () => {
  const unicodeDir = path.join(os.tmpdir(), `catalase_日本語_тест_${Date.now()}`);
  await fs.mkdir(path.join(unicodeDir, '.catalase'), { recursive: true });
  await fs.writeFile(
    path.join(unicodeDir, '.catalase', 'mcp_servers.json'),
    JSON.stringify({ servers: [{ name: 'unicodeserver', command: 'node', args: [] }] }, null, 2),
    'utf8'
  );

  const { app, win } = await launch(unicodeDir);
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(1000);

  const input = win.locator('#chat-input, textarea.chat-input, [contenteditable="true"]').first();
  await input.click();
  await input.fill('/mcp').catch(async () => { await win.keyboard.type('/mcp'); });
  await win.keyboard.press('Enter');
  await win.waitForTimeout(1800);
  const text = await win.evaluate(() => {
    const bubbles = document.querySelectorAll('.chat-message, .assistant-message, .chat-bubble');
    return bubbles.length ? bubbles[bubbles.length - 1].textContent : document.body.textContent.slice(-2000);
  });
  console.log('RESULT TEXT:', text);
  if (/unicodeserver/i.test(text)) {
    console.log('PASS #419');
  } else {
    console.log('FAIL #419', text);
  }
  await app.close().catch(() => {});
})().catch((e) => {
  console.error('FATAL ERROR', e.message);
  process.exit(1);
});
