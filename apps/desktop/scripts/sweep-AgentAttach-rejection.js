// Negative tests T10–T15: agent/plan mode must block image attachments
// upfront (at the addAttachmentFiles level) rather than silently accepting
// a chip that gets dropped at submit time.
//
// Issue 1 fix (commit d92427b): syncAttachButton() disables attachBtnEl in
// agent/plan mode; addAttachmentFiles() returns early with an error message;
// paste and drag-drop are also blocked through the same guard.
//
// Break-then-fix: to verify these tests are real sentinels, comment out the
// `if (isAgentModeSelected()) { return; }` guard in addAttachmentFiles and
// the syncAttachButton() calls — the T10/T11/T12/T14 assertions will fail.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

// Minimal 1×1 PNG in base64 — small enough to always be under the 8 MB cap.
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-agent-attach-' + Date.now());
  await fs.mkdir(dir, { recursive: true });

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
  await win.waitForFunction(
    () => (document.getElementById('chat-status')?.textContent || '').includes('connected'),
    null, { timeout: 20000 }
  ).catch(() => {});

  // Helper: inject a synthetic paste event with a fake PNG File object.
  async function pasteImage() {
    return win.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const file = new File([bytes], 'test.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new ClipboardEvent('paste', { bubbles: true, clipboardData: dt });
      const input = document.getElementById('chat-input');
      input.dispatchEvent(event);
    }, TINY_PNG_B64);
  }

  async function chipCount() {
    return win.evaluate(() => document.querySelectorAll('.chat-attachment-chip').length);
  }

  async function transcriptContains(text) {
    return win.evaluate((t) => (document.getElementById('chat-messages')?.textContent || '').includes(t), text);
  }

  try {
    // ---- Switch to agent mode ----
    // The actual element: id="chat-mode" class="chat-mode-select"
    await win.evaluate(() => {
      const el = document.getElementById('chat-mode') || document.querySelector('.chat-mode-select') || document.getElementById('chat-mode-select') || document.querySelector('.chat-agent-select');
      if (el) { el.value = 'agent'; el.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await win.waitForTimeout(300);

    // T10 — attach button is disabled in agent mode
    const btnDisabled = await win.evaluate(() => {
      const btn = document.getElementById('chat-attach-btn') || document.querySelector('#chat-attach-btn');
      return btn ? btn.disabled : null;
    });
    if (btnDisabled === true) {
      P('T10: attach button is disabled when agent mode is active');
    } else if (btnDisabled === null) {
      F('T10: could not find #chat-attach-btn');
    } else {
      F('T10: attach button should be disabled in agent mode but is not');
    }

    // T11 — paste image in agent mode → no chip, error message appears
    await pasteImage();
    await win.waitForTimeout(400);
    const chipsAfterPaste = await chipCount();
    if (chipsAfterPaste === 0) {
      P('T11: pasting an image in agent mode does not create an attachment chip');
    } else {
      F(`T11: expected 0 chips after paste in agent mode, found ${chipsAfterPaste}`);
    }
    const hasError = await transcriptContains('Image attachments are not supported in Agent or Plan mode');
    if (hasError) {
      P('T11: error message appears in transcript when paste is blocked in agent mode');
    } else {
      F('T11: expected error message in transcript after blocked paste in agent mode');
    }

    // T12 — drag-drop in agent mode → no chip
    await win.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const file = new File([bytes], 'drag.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const form = document.querySelector('.chat-input-form') || document.querySelector('form');
      if (form) {
        const dropEvt = new DragEvent('drop', { bubbles: true, dataTransfer: dt });
        form.dispatchEvent(dropEvt);
      }
    }, TINY_PNG_B64);
    await win.waitForTimeout(400);
    const chipsAfterDrop = await chipCount();
    if (chipsAfterDrop === 0) {
      P('T12: drag-drop in agent mode does not create an attachment chip');
    } else {
      F(`T12: expected 0 chips after drag-drop in agent mode, found ${chipsAfterDrop}`);
    }

    // T13 — switch to chat mode → attach button re-enables
    await win.evaluate(() => {
      const el = document.getElementById('chat-mode') || document.querySelector('.chat-mode-select') || document.getElementById('chat-mode-select') || document.querySelector('.chat-agent-select');
      if (el) { el.value = 'chat'; el.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await win.waitForTimeout(300);
    const btnEnabledAfterSwitch = await win.evaluate(() => {
      const btn = document.getElementById('chat-attach-btn') || document.querySelector('#chat-attach-btn');
      return btn ? !btn.disabled : null;
    });
    if (btnEnabledAfterSwitch === true) {
      P('T13: attach button re-enables after switching from agent mode to chat mode');
    } else if (btnEnabledAfterSwitch === null) {
      F('T13: could not find #chat-attach-btn');
    } else {
      F('T13: attach button should be enabled in chat mode but remains disabled');
    }

    // T14 — plan mode also blocks attachments
    await win.evaluate(() => {
      const el = document.getElementById('chat-mode') || document.querySelector('.chat-mode-select') || document.getElementById('chat-mode-select') || document.querySelector('.chat-agent-select');
      if (el) { el.value = 'plan'; el.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await win.waitForTimeout(300);
    const btnDisabledInPlan = await win.evaluate(() => {
      const btn = document.getElementById('chat-attach-btn') || document.querySelector('#chat-attach-btn');
      return btn ? btn.disabled : null;
    });
    if (btnDisabledInPlan === true) {
      P('T14: attach button is also disabled in plan mode');
    } else {
      F('T14: attach button should be disabled in plan mode but is not');
    }

    // T15 — chat mode: paste image creates a chip (regression baseline)
    await win.evaluate(() => {
      const el = document.getElementById('chat-mode') || document.querySelector('.chat-mode-select') || document.getElementById('chat-mode-select') || document.querySelector('.chat-agent-select');
      if (el) { el.value = 'chat'; el.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await win.waitForTimeout(300);
    await pasteImage();
    await win.waitForTimeout(400);
    const chipsInChatMode = await chipCount();
    if (chipsInChatMode >= 1) {
      P('T15: pasting an image in chat mode DOES create an attachment chip (regression baseline)');
    } else {
      F('T15: expected ≥1 chip after paste in chat mode (baseline) — something broke the non-agent path');
    }

  } finally {
    await app.close();
    console.log(`\n  ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  }
})();
