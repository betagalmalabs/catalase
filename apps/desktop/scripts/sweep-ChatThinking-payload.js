// Regression sweep: the "+" menu's Thinking toggle (Item 5b) must actually
// reach the wire in BOTH send paths. The original implementation threaded
// `thinking` through plain chat only; agent mode silently dropped it (found
// in the 2026-09-28 pre-1.0.11 item audit). This sweep captures the REAL
// outgoing WebSocket payloads (by wrapping WebSocket.prototype.send in the
// page before driving the real UI) and asserts the field is present in both
// the `chat` and `agent_chat` message shapes.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const WATCHDOG_MS = 10 * 60 * 1000;
setTimeout(() => {
  console.log('WATCHDOG: sweep exceeded 10min -- exiting with failure');
  process.exit(2);
}, WATCHDOG_MS);

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  return { app, win };
}

async function closeBailing(app) {
  await Promise.race([
    app.close(),
    new Promise((resolve) => setTimeout(resolve, 20000)),
  ]).catch(() => {});
}

// Wraps WebSocket.send in the page so every outgoing frame is recorded.
// Returns the array; each entry is the parsed JSON payload with type chat/
// agent_chat. Non-JSON frames are stored as {type: '(raw)'}.
async function installSendRecorder(win) {
  return win.evaluate(() => {
    window.__sweepSent = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try {
        const parsed = JSON.parse(data);
        if (parsed.type === 'chat' || parsed.type === 'agent_chat') window.__sweepSent.push(parsed);
      } catch { /* ignore */ }
      return orig.call(this, data);
    };
    return true;
  });
}

async function dismissOnboardingIfShown(win) {
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click().catch(() => {});
    await win.waitForTimeout(400);
  }
}

(async () => {
  // ---- #1: plain chat payload carries thinking (present, boolean) ----
  try {
    const { app, win } = await launch();
    await dismissOnboardingIfShown(win);
    await installSendRecorder(win);
    const input = win.locator('#chat-input');
    await input.fill('sweep thinking payload check');
    await input.press('Enter');
    await win.waitForTimeout(1200);
    const sent = await win.evaluate(() => window.__sweepSent);
    const chatMsg = sent.find((m) => m.type === 'chat');
    if (chatMsg && typeof chatMsg.thinking === 'boolean') {
      P(`plain-chat payload carries thinking (${chatMsg.thinking}) alongside effort — the field survives to the wire`);
    } else {
      F(`plain-chat payload missing/invalid thinking field: ${JSON.stringify(chatMsg && { type: chatMsg.type, effort: chatMsg.effort, thinking: chatMsg.thinking })}`);
    }
    await closeBailing(app);
  } catch (e) {
    F(`unexpected exception (plain chat): ${e.message}`);
  }

  // ---- #2: agent-chat payload carries thinking (was silently dropped before the 1.0.11 fix) ----
  try {
    const { app, win } = await launch();
    await dismissOnboardingIfShown(win);
    await installSendRecorder(win);
    // Enable agent mode via the real unified mode select in the chat toolbar.
    await win.evaluate(() => { const sel = document.getElementById('chat-mode'); sel.value = 'agent'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    await win.waitForTimeout(300);
    const input = win.locator('#chat-input');
    await input.fill('sweep agent thinking payload check');
    await input.press('Enter');
    await win.waitForTimeout(1500);
    const sent = await win.evaluate(() => window.__sweepSent);
    const agentMsg = sent.find((m) => m.type === 'agent_chat');
    if (agentMsg && typeof agentMsg.thinking === 'boolean') {
      P(`agent-chat payload carries thinking (${agentMsg.thinking}) — previously this field was silently omitted, making the + menu's Thinking toggle a visible no-op in Agent mode`);
    } else {
      F(`agent-chat payload missing/invalid thinking field: ${JSON.stringify(agentMsg && { type: agentMsg.type, effort: agentMsg.effort })}`);
    }
    await closeBailing(app);
  } catch (e) {
    F(`unexpected exception (agent chat): ${e.message}`);
  }

  console.log(`\n=== Chat-thinking payload sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
