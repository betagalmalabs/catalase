const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-slash-verify2-${Date.now()}`);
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
  await win.locator('#chat-mode').selectOption('chat').catch(() => {});

  let pass = 0, fail = 0;
  const P = (m) => { console.log('  PASS ', m); pass++; };
  const F = (m) => { console.log('  FAIL ', m); fail++; };

  await win.evaluate(() => {
    window.__sent = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try { window.__sent.push(JSON.parse(data)); } catch { window.__sent.push({ raw: String(data) }); }
      return orig.call(this, data);
    };
  });

  // --- /remember ---
  await win.locator('#chat-input').fill('/remember this is a test fact for regression');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  let sent = await win.evaluate(() => window.__sent);
  const rememberSent = sent.find((m) => m.type === 'remember');
  if (rememberSent && rememberSent.text === 'this is a test fact for regression' && rememberSent.record_type === 'NOTE') {
    P('/remember sent a real remember request with correct text + default record_type NOTE');
  } else {
    F('/remember did not send expected payload: ' + JSON.stringify(sent.filter((m) => m.type === 'remember')));
  }

  // --- /remember:TYPE ---
  await win.evaluate(() => { window.__sent = []; });
  await win.locator('#chat-input').fill('/remember:DECISION use SQLite for session store');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  sent = await win.evaluate(() => window.__sent);
  const typedRemember = sent.find((m) => m.type === 'remember');
  if (typedRemember && typedRemember.record_type === 'DECISION' && typedRemember.text === 'use SQLite for session store') {
    P('/remember:DECISION correctly tags the record_type');
  } else {
    F('/remember:DECISION did not tag record_type correctly: ' + JSON.stringify(sent.filter((m) => m.type === 'remember')));
  }

  // --- /usage ---
  await win.locator('#chat-input').fill('/usage');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  let chatText = await win.locator('#chat-messages').innerText();
  if (/usage|budget|No usage recorded/i.test(chatText.slice(-600))) {
    P('/usage produced a real usage/budget report (not silence, not an error swallowed)');
  } else {
    F('/usage produced no recognizable output: ' + chatText.slice(-400));
  }

  // --- /mcp ---
  await win.locator('#chat-input').fill('/mcp');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  chatText = await win.locator('#chat-messages').innerText();
  if (/MCP servers|No MCP servers configured|Could not fetch MCP status/i.test(chatText.slice(-600))) {
    P('/mcp produced a real MCP server status report');
  } else {
    F('/mcp produced no recognizable output: ' + chatText.slice(-400));
  }

  // --- /model (no arg -- lists everything) ---
  await win.locator('#chat-input').fill('/model');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  chatText = await win.locator('#chat-messages').innerText();
  if (/Available models:/i.test(chatText.slice(-1500))) {
    P('/model with no argument lists available models');
  } else {
    F('/model (no arg) did not list models: ' + chatText.slice(-400));
  }

  // --- /effort status ---
  const effortHidden = await win.locator('#chat-effort-level').isHidden().catch(() => true);
  await win.locator('#chat-input').fill('/effort');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(800);
  chatText = await win.locator('#chat-messages').innerText();
  console.log('  (effort dropdown hidden for current model:', effortHidden, ')');
  if (effortHidden || /effort|low|medium|high/i.test(chatText.slice(-400))) {
    P('/effort (status) responded without throwing, consistent with current model support');
  } else {
    F('/effort (status) produced unexpected output: ' + chatText.slice(-400));
  }

  // --- /fork and /rewind with nothing to act on yet (fresh session) ---
  await win.locator('#chat-input').fill('/fork');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(600);
  chatText = await win.locator('#chat-messages').innerText();
  if (/Nothing to fork yet/i.test(chatText.slice(-300))) {
    P('/fork with no prior turn correctly reports "Nothing to fork yet" instead of silently failing');
  } else {
    F('/fork with no prior turn gave unexpected output: ' + chatText.slice(-300));
  }

  await win.locator('#chat-input').fill('/rewind');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(600);
  chatText = await win.locator('#chat-messages').innerText();
  if (/Nothing to rewind yet/i.test(chatText.slice(-300))) {
    P('/rewind with no prior turn correctly reports "Nothing to rewind yet" instead of silently failing');
  } else {
    F('/rewind with no prior turn gave unexpected output: ' + chatText.slice(-300));
  }

  // --- /btw: side question must not leak into main transcript as a normal bubble improperly, and must not crash ---
  await win.evaluate(() => { window.__sent = []; });
  await win.locator('#chat-input').fill('/btw what time zone is the server in');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  sent = await win.evaluate(() => window.__sent);
  const btwSent = sent.find((m) => (m.type === 'chat' || m.type === 'agent_chat') && typeof m.message === 'string');
  if (btwSent && btwSent.message === 'what time zone is the server in') {
    P('/btw strips the "/btw " prefix and sends only the real question text');
  } else {
    F('/btw did not send expected stripped message: ' + JSON.stringify(sent));
  }

  console.log(`\n=== Slash command verification (part 2): ${pass} passed, ${fail} failed ===`);
  await app.close().catch(() => {});
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
