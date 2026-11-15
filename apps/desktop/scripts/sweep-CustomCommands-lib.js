// Shared launch helpers for the Custom-commands sweep (scenarios 310-355).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const APP_DIR = path.join(__dirname, '..');

async function makeWorkspace(tag) {
  const dir = path.join(os.tmpdir(), `catalase-customcmd-${tag}-${Date.now()}`);
  const cmdDir = path.join(dir, '.catalase', 'commands');
  await fs.mkdir(cmdDir, { recursive: true });
  return { dir, cmdDir };
}

// Set by launch(); the app handle is needed to read the main-process send
// recording below.
let APP = null;

// Ground truth for what the app actually SENT over its real backend
// connection -- chat/agent_chat message bodies only. This used to hook
// WebSocket.prototype.send in the RENDERER, which for this app observes
// nothing: chat traffic goes renderer -> IPC -> main/wsRelay.js -> a real
// `ws` socket in the main process, never through the renderer's
// window.WebSocket (see wsRelay.js's header for why). Sends are now
// recorded in the MAIN process by scripts/_fault-ws-entry.js
// (CATALASE_RECORD_SENDS=1 wraps ws's WebSocket.prototype.send and appends
// every frame to globalThis.__catalaseSentMessages) -- the one choke point
// every outgoing chat frame genuinely passes through.
async function readSent() {
  if (!APP) return [];
  return APP.evaluate(() =>
    (globalThis.__catalaseSentMessages || [])
      .map((s) => {
        try {
          const j = JSON.parse(s);
          return j && (j.type === 'chat' || j.type === 'agent_chat') ? String(j.message) : null;
        } catch {
          return null;
        }
      })
      .filter((v) => v !== null)
  );
}

// Page-API waitForFunction equivalent against the main-process recording.
async function waitForSentCount(min, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await readSent()).length >= min) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`send never landed (wanted >=${min} recorded sends)`);
}

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.CATALASE_RECORD_SENDS = '1'; // read by scripts/_fault-ws-entry.js in the main process
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(APP_DIR, 'scripts', '_fault-ws-entry.js')],
    cwd: APP_DIR,
    env,
  });
  APP = app;
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, dir);
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  // First run of the dev profile shows the onboarding overlay, which
  // intercepts pointer events over everything else -- skip it if present.
  const onb = win.locator('#onboarding-skip, #onboarding-done');
  if (await onb.count()) {
    for (let i = 0; i < 4; i++) {
      if (!(await win.locator('#onboarding-overlay').isVisible().catch(() => false))) break;
      await onb.first().click({ force: true }).catch(() => {});
      await win.waitForTimeout(400);
    }
  }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2500); // let refreshCustomCommands() fire
  return { app, win };
}

// Wait until the app is idle (no chat turn in flight) so the next submit is
// not silently queued behind the previous one.
async function drain(win, timeout = 40000) {
  await win
    .waitForFunction(() => /connected|done|idle|ready/i.test(document.getElementById('chat-status')?.textContent || ''), null, { timeout })
    .catch(() => {});
  await win.waitForTimeout(400);
}

async function stat(win) {
  const sent = await readSent();
  return win.evaluate(({ sentCount, lastSent }) => ({
    sent: sentCount,
    lastSent,
    bubbles: document.querySelectorAll('#chat-messages .chat-bubble-user').length,
    lastBubble: (() => {
      const q = [...document.querySelectorAll('#chat-messages .chat-bubble-user')];
      return q.length ? q[q.length - 1].textContent : '';
    })(),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
    overflowCulprit: (() => {
      if (document.documentElement.scrollWidth <= window.innerWidth + 2) return null;
      let worst = null;
      for (const el of document.querySelectorAll('#chat-messages *')) {
        if (el.scrollWidth > (worst ? worst.scrollWidth : window.innerWidth + 2)) worst = el;
      }
      return worst ? worst.tagName + '#' + (worst.id || '') + '.' + (worst.className || '') + ' sw=' + worst.scrollWidth : 'unknown';
    })(),
    status: (document.getElementById('chat-status') || {}).textContent || '',
  }), { sentCount: sent.length, lastSent: sent.length ? sent[sent.length - 1] : null });
}

// Types (or paste-sets) a value into the chat input and presses Enter, the
// way a real user does. Returns the post-send state plus the messages that
// went out because of THIS submit (newSends). Waits for the send to land so
// queueing behind a previous turn can never cause an off-by-one.
async function submit(win, value, { paste = false, enter = true, settle = 700, waitSend = true, priorCount = null } = {}) {
  const input = win.locator('#chat-input');
  // A leftover slash popup from the previous submit intercepts pointer events
  // over the input -- close it and focus directly instead of clicking.
  await win.evaluate(() => document.querySelectorAll('.xe-slash-popup').forEach((e) => e.remove()));
  await input.focus();
  await input.fill('');
  if (paste) {
    await input.evaluate((el, v) => {
      el.focus();
      document.execCommand('insertText', false, v);
    }, value);
    // execCommand is best-effort: if the insert did not land, fall back so
    // the scenario still exercises paste-equivalent content.
    if ((await input.inputValue()) !== value) {
      await input.fill(value);
      await input.dispatchEvent('input', { bubbles: true });
    }
  } else if (value !== '') {
    await input.fill(value);
    await input.dispatchEvent('input', { bubbles: true });
  }
  await input.press('Escape');
  await win.waitForTimeout(150);
  if (!enter) return { ...(await stat(win)), newSends: [] };
  const base = priorCount === null ? (await readSent()).length : priorCount;
  await input.press('Enter');
  let newSends = [];
  if (waitSend) {
    // A send must land, or the turn must go idle, before we judge.
    await waitForSentCount(base + 1, 45000).catch(async () => { await drain(win, 20000); });
    await win.waitForTimeout(settle);
  }
  const s = await stat(win);
  newSends = (await readSent()).slice(base);
  return { ...s, newSends };
}

// Enter twice in quick succession (no draining between) -- for the rapid
// double-submit scenarios. Returns how many messages that produced.
async function doubleSubmit(win, value) {
  const input = win.locator('#chat-input');
  await drain(win);
  const base = (await readSent()).length;
  await win.evaluate(() => document.querySelectorAll('.xe-slash-popup').forEach((e) => e.remove()));
  await input.focus();
  await input.fill('');
  await input.fill(value);
  await input.dispatchEvent('input', { bubbles: true });
  await input.press('Escape');
  await input.press('Enter');
  await input.press('Enter');
  await waitForSentCount(base + 1, 45000).catch(() => {});
  await drain(win, 30000);
  const s = await stat(win);
  const newSends = (await readSent()).slice(base);
  return { ...s, newSends };
}

// Type a value, change it, then press Enter -- for the revert/clear cases.
async function typeThenEnter(win, typeValue, finalValue) {
  const input = win.locator('#chat-input');
  await drain(win);
  const base = (await readSent()).length;
  await win.evaluate(() => document.querySelectorAll('.xe-slash-popup').forEach((e) => e.remove()));
  await input.focus();
  await input.fill(typeValue);
  await input.dispatchEvent('input', { bubbles: true });
  if (finalValue !== null) {
    await input.fill(finalValue);
    await input.dispatchEvent('input', { bubbles: true });
  }
  await input.press('Escape');
  await input.press('Enter');
  await drain(win, 30000);
  await win.waitForTimeout(500);
  const s = await stat(win);
  const newSends = (await readSent()).slice(base);
  return { ...s, newSends };
}

async function cleanup(dir) {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

module.exports = { makeWorkspace, launch, submit, stat, drain, doubleSubmit, typeThenEnter, cleanup };
