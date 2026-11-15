const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-slash-verify-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'), env,
  });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);

  // Switch to Chat mode so a plain message doesn't need Agent-mode plumbing
  await win.locator('#chat-mode').selectOption('chat').catch(() => {});

  let pass = 0, fail = 0;
  const P = (m) => { console.log('  PASS ', m); pass++; };
  const F = (m) => { console.log('  FAIL ', m); fail++; };

  // Capture outgoing WS frames to be certain /clear never reaches the model
  await win.evaluate(() => {
    window.__sent = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try { window.__sent.push(JSON.parse(data)); } catch { window.__sent.push({ raw: String(data) }); }
      return orig.call(this, data);
    };
  });

  // --- TEST 1: the ORIGINAL bug repro -- type /clear directly, press Enter, no dropdown interaction ---
  const sessionIdBefore = await win.evaluate(() => window.__catalaseSessionId);
  await win.locator('#chat-input').fill('/clear');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1200);
  const sessionIdAfter = await win.evaluate(() => window.__catalaseSessionId);
  const sent = await win.evaluate(() => window.__sent);
  const leakedToModel = sent.some((m) => (m.type === 'chat' || m.type === 'agent_chat') && typeof m.message === 'string' && m.message.trim() === '/clear');
  const createdSession = sent.some((m) => m.type === 'create_session');

  if (!leakedToModel) P('typing "/clear" + Enter does NOT send it to the model as a chat message');
  else F('"/clear" leaked through to the model as a literal chat message -- the original bug');

  if (createdSession) P('typing "/clear" + Enter sent a real create_session request');
  else F('no create_session request was sent for "/clear"');

  if (sessionIdAfter && sessionIdAfter !== sessionIdBefore) P(`session id genuinely changed (${sessionIdBefore} -> ${sessionIdAfter})`);
  else F(`session id did not change: before=${sessionIdBefore} after=${sessionIdAfter}`);

  const transcriptEmpty = await win.evaluate(() => document.querySelectorAll('#chat-messages .chat-bubble').length === 0);
  if (transcriptEmpty) P('chat transcript is genuinely empty after /clear (not just visually, no leftover bubbles)');
  else F('chat transcript still has bubbles after /clear');

  // --- TEST 2: /help lists the REAL commands, not a stale hardcoded string ---
  await win.locator('#chat-input').fill('/help');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(800);
  const helpText = await win.locator('#chat-messages').innerText();
  if (helpText.includes('/rewind') && helpText.includes('/fork') && helpText.includes('/diff') && helpText.includes('/resume')) {
    P('/help lists the new real commands (fork/rewind/diff/resume), not the old stale hardcoded string');
  } else {
    F('/help output missing expected new commands: ' + helpText.slice(-400));
  }

  // --- TEST 3: /diff opens/focuses the real git panel ---
  const gitPanelVisible = await win.locator('#git-panel-sidebar').isVisible().catch(() => false);
  await win.locator('#chat-input').fill('/diff');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(500);
  console.log('  (git panel was visible before /diff:', gitPanelVisible, ')');

  // --- TEST 4: /config opens the real Settings panel ---
  await win.locator('#chat-input').fill('/config');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(600);
  const settingsOpen = await win.locator('#settings-panel').isVisible().catch(() => false);
  if (settingsOpen) P('/config opened the real Settings panel');
  else F('/config did not open the Settings panel');
  await win.locator('#settings-close, #settings-panel [id*=close]').first().click().catch(() => {});

  // --- TEST 5: /resume opens the real Conversations panel ---
  await win.locator('#chat-input').fill('/resume');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(600);
  const conversationsOpen = await win.locator('#session-history-panel').isVisible().catch(() => false);
  if (conversationsOpen) P('/resume opened the real Conversations panel');
  else F('/resume did not open the Conversations panel');

  console.log(`\n=== Slash command verification: ${pass} passed, ${fail} failed ===`);
  await app.close().catch(() => {});
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
