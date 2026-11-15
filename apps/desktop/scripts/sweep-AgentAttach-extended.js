// Extended negative/positive tests for Issue 1: agent/plan mode image attach blocking.
// Complements sweep-AgentAttach-rejection.js (T10–T15) with 25 more scenarios.
//
// Break-then-fix: comment out `if (isAgentModeSelected()) { return; }` in
// addAttachmentFiles — the blocking tests will fail.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/wAAEQgAAQABAwEiAAIRAQMRAf/EABQAAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ACoAB//Z';
const TINY_GIF_B64 = 'R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const TINY_WEBP_B64 = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJYgCdAEO/gHOAAA=';

async function setMode(win, mode) {
  await win.evaluate((m) => {
    const el = document.getElementById('chat-mode-select') || document.querySelector('.chat-agent-select');
    if (el) { el.value = m; el.dispatchEvent(new Event('change', { bubbles: true })); }
  }, mode);
  await win.waitForTimeout(300);
}

async function chipCount(win) {
  return win.evaluate(() => document.querySelectorAll('.chat-attachment-chip').length);
}

async function pasteFile(win, b64, mimeType, filename) {
  return win.evaluate(([b, mime, name]) => {
    const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0));
    const file = new File([bytes], name, { type: mime });
    const dt = new DataTransfer();
    dt.items.add(file);
    const event = new ClipboardEvent('paste', { bubbles: true, clipboardData: dt });
    const input = document.getElementById('chat-input');
    if (input) input.dispatchEvent(event);
  }, [b64, mimeType, filename]);
}

async function dropFile(win, b64, mimeType, filename) {
  return win.evaluate(([b, mime, name]) => {
    const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0));
    const file = new File([bytes], name, { type: mime });
    const dt = new DataTransfer();
    dt.items.add(file);
    const form = document.querySelector('.chat-input-form') || document.querySelector('form');
    if (form) form.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
  }, [b64, mimeType, filename]);
}

async function transcriptContains(win, text) {
  return win.evaluate((t) => (document.getElementById('chat-messages')?.textContent || '').includes(t), text);
}

async function btnDisabled(win) {
  return win.evaluate(() => {
    const btn = document.getElementById('chat-attach-btn');
    return btn ? btn.disabled : null;
  });
}

async function clearChips(win) {
  await win.evaluate(() => {
    document.querySelectorAll('.chat-attachment-chip').forEach(el => el.remove());
  });
}

(async () => {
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

  try {
    // ---- Agent mode tests ----
    await setMode(win, 'agent');

    // T121 — JPEG paste in agent mode: blocked
    await pasteFile(win, TINY_JPEG_B64, 'image/jpeg', 'test.jpg');
    await win.waitForTimeout(400);
    const jpegChips = await chipCount(win);
    jpegChips === 0
      ? P('T121: JPEG paste in agent mode is blocked (no chip created)')
      : F(`T121: expected 0 chips for JPEG in agent mode but got ${jpegChips}`);

    // T122 — GIF paste in agent mode: blocked
    await pasteFile(win, TINY_GIF_B64, 'image/gif', 'test.gif');
    await win.waitForTimeout(400);
    const gifChips = await chipCount(win);
    gifChips === 0
      ? P('T122: GIF paste in agent mode is blocked (no chip created)')
      : F(`T122: expected 0 chips for GIF in agent mode but got ${gifChips}`);

    // T123 — WebP paste in agent mode: blocked
    await pasteFile(win, TINY_WEBP_B64, 'image/webp', 'test.webp');
    await win.waitForTimeout(400);
    const webpChips = await chipCount(win);
    webpChips === 0
      ? P('T123: WebP paste in agent mode is blocked (no chip created)')
      : F(`T123: expected 0 chips for WebP in agent mode but got ${webpChips}`);

    // T124 — PNG drag-drop in agent mode: blocked
    await dropFile(win, TINY_PNG_B64, 'image/png', 'drag.png');
    await win.waitForTimeout(400);
    const dropChips = await chipCount(win);
    dropChips === 0
      ? P('T124: PNG drag-drop in agent mode is blocked (no chip created)')
      : F(`T124: expected 0 chips for drag-drop in agent mode but got ${dropChips}`);

    // T125 — JPEG drag-drop in agent mode: blocked
    await dropFile(win, TINY_JPEG_B64, 'image/jpeg', 'drag.jpg');
    await win.waitForTimeout(400);
    const dropJpegChips = await chipCount(win);
    dropJpegChips === 0
      ? P('T125: JPEG drag-drop in agent mode is blocked')
      : F(`T125: expected 0 chips for JPEG drag-drop but got ${dropJpegChips}`);

    // T126 — attach button tooltip in agent mode mentions the reason
    const tooltipText = await win.evaluate(() => {
      const btn = document.getElementById('chat-attach-btn');
      return btn ? (btn.title || btn.getAttribute('title') || '') : '';
    });
    if (tooltipText.toLowerCase().includes('agent') || tooltipText.toLowerCase().includes('plan') || tooltipText.toLowerCase().includes('not supported')) {
      P('T126: attach button tooltip in agent mode explains why attachments are blocked');
    } else {
      F(`T126: expected explanatory tooltip in agent mode but got: "${tooltipText}"`);
    }

    // T127 — error message in transcript matches exact text
    await pasteFile(win, TINY_PNG_B64, 'image/png', 'test.png');
    await win.waitForTimeout(400);
    const exactError = await transcriptContains(win, 'Image attachments are not supported in Agent or Plan mode');
    exactError
      ? P('T127: error message text matches exactly "Image attachments are not supported in Agent or Plan mode"')
      : F('T127: error message text does not match expected string');

    // T128 — after blocking, input field is still focusable
    const inputFocusable = await win.evaluate(() => {
      const input = document.getElementById('chat-input');
      if (!input) return false;
      try { input.focus(); return document.activeElement === input; } catch { return false; }
    });
    inputFocusable
      ? P('T128: after blocking attachment in agent mode, chat input is still focusable')
      : F('T128: chat input lost focusability after attachment block');

    // T129 — after blocking, typing in input still works
    await win.locator('#chat-input').fill('Still typing after block');
    const inputValue = await win.locator('#chat-input').inputValue();
    inputValue.includes('Still typing after block')
      ? P('T129: typing in chat input still works after attachment block in agent mode')
      : F(`T129: typing failed after attachment block, got: "${inputValue}"`);

    // T130 — agent mode: aria-disabled or disabled set on attach button
    const isDisabled = await btnDisabled(win);
    isDisabled === true
      ? P('T130: attach button has disabled attribute in agent mode (accessibility)')
      : F(`T130: expected attach button disabled in agent mode but got: ${isDisabled}`);

    // ---- Plan mode tests ----
    await setMode(win, 'plan');
    await clearChips(win);

    // T131 — plan mode: PNG blocked
    await pasteFile(win, TINY_PNG_B64, 'image/png', 'plan-test.png');
    await win.waitForTimeout(400);
    const planPngChips = await chipCount(win);
    planPngChips === 0
      ? P('T131: PNG paste in plan mode is blocked')
      : F(`T131: expected 0 chips for PNG in plan mode but got ${planPngChips}`);

    // T132 — plan mode: JPEG blocked
    await pasteFile(win, TINY_JPEG_B64, 'image/jpeg', 'plan-test.jpg');
    await win.waitForTimeout(400);
    const planJpegChips = await chipCount(win);
    planJpegChips === 0
      ? P('T132: JPEG paste in plan mode is blocked')
      : F(`T132: expected 0 chips for JPEG in plan mode but got ${planJpegChips}`);

    // T133 — plan mode: attach button disabled
    const planDisabled = await btnDisabled(win);
    planDisabled === true
      ? P('T133: attach button is disabled in plan mode')
      : F(`T133: expected disabled in plan mode but got: ${planDisabled}`);

    // T134 — plan mode: drag-drop image blocked
    await dropFile(win, TINY_PNG_B64, 'image/png', 'plan-drag.png');
    await win.waitForTimeout(400);
    const planDropChips = await chipCount(win);
    planDropChips === 0
      ? P('T134: drag-drop in plan mode is blocked')
      : F(`T134: expected 0 chips for drag-drop in plan mode but got ${planDropChips}`);

    // T135 — switching chat→agent with existing chips: switch happens cleanly
    await setMode(win, 'chat');
    await clearChips(win);
    await pasteFile(win, TINY_PNG_B64, 'image/png', 'pre-switch.png');
    await win.waitForTimeout(400);
    const chipsBeforeSwitch = await chipCount(win);
    // Switch to agent
    await setMode(win, 'agent');
    const chipsAfterSwitch = await chipCount(win);
    // The switch should either clear chips or keep them but disable the button
    const btnNowDisabled = await btnDisabled(win);
    if (btnNowDisabled === true) {
      P('T135: after chat→agent switch with chips, attach button is disabled');
    } else {
      F(`T135: attach button not disabled after switching from chat to agent with chips`);
    }

    // T136 — switching agent→chat: error messages gone from new messages
    await setMode(win, 'chat');
    await win.waitForTimeout(200);
    const inputStillWorks = await win.locator('#chat-input').isEnabled().catch(() => false);
    inputStillWorks
      ? P('T136: after switching agent→chat, chat input is enabled')
      : F('T136: chat input disabled after switching from agent to chat');

    // T137 — after switching back to chat, attach button re-enables
    const reenabledAfterChat = await btnDisabled(win);
    reenabledAfterChat === false
      ? P('T137: attach button re-enables after switching from agent to chat mode')
      : F(`T137: expected attach button enabled in chat mode but got disabled=${reenabledAfterChat}`);

    // T138 — chat mode: PNG paste creates chip (regression baseline from agent mode session)
    await clearChips(win);
    await pasteFile(win, TINY_PNG_B64, 'image/png', 'regression.png');
    await win.waitForTimeout(400);
    const regressionChips = await chipCount(win);
    regressionChips >= 1
      ? P('T138: regression baseline — PNG paste in chat mode (after agent session) still creates chip')
      : F(`T138: expected ≥1 chip in chat mode after agent session but got ${regressionChips}`);

    // T139 — multiple rapid mode switches: final state is consistent
    for (const m of ['agent', 'chat', 'agent', 'plan', 'chat']) {
      await setMode(win, m);
    }
    // Final mode is 'chat' → button should be enabled
    const finalModeBtn = await btnDisabled(win);
    finalModeBtn === false
      ? P('T139: after multiple rapid mode switches, final state (chat) has enabled button')
      : F(`T139: unexpected button state after rapid switches: disabled=${finalModeBtn}`);

    // T140 — text/plain drop in chat mode: allowed (not blocked)
    await setMode(win, 'chat');
    await clearChips(win);
    // Text files are not images — they may or may not create chips (implementation-defined)
    // The key assertion: no error message about "Agent or Plan mode" in transcript
    const beforeTextDrop = await win.evaluate(() => document.getElementById('chat-messages')?.textContent || '');
    await win.evaluate(() => {
      const textContent = 'Hello world text';
      const file = new File([textContent], 'test.txt', { type: 'text/plain' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const form = document.querySelector('.chat-input-form') || document.querySelector('form');
      if (form) form.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
    });
    await win.waitForTimeout(400);
    const afterTextDrop = await win.evaluate(() => document.getElementById('chat-messages')?.textContent || '');
    // Should not show the agent-mode error for a text file in chat mode
    const showsAgentError = afterTextDrop.includes('Agent or Plan mode');
    !showsAgentError
      ? P('T140: text/plain file drop in chat mode does not trigger agent-mode error')
      : F('T140: text drop in chat mode incorrectly triggered the agent-mode attachment error');

    // T141 — agent mode: text/plain drop also blocked (all attachments blocked)
    await setMode(win, 'agent');
    await clearChips(win);
    await win.evaluate(() => {
      const textContent = 'Hello world text';
      const file = new File([textContent], 'test.txt', { type: 'text/plain' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const form = document.querySelector('.chat-input-form') || document.querySelector('form');
      if (form) form.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
    });
    await win.waitForTimeout(400);
    const textDropChips = await chipCount(win);
    textDropChips === 0
      ? P('T141: text/plain drop in agent mode blocked (button disabled prevents all drops)')
      : F(`T141: expected text drop blocked in agent mode but got ${textDropChips} chips`);

    // T142 — SVG paste in agent mode: blocked
    await setMode(win, 'agent');
    await clearChips(win);
    const svgContent = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    const svgB64 = btoa(svgContent);
    await win.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const file = new File([bytes], 'test.svg', { type: 'image/svg+xml' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new ClipboardEvent('paste', { bubbles: true, clipboardData: dt });
      document.getElementById('chat-input')?.dispatchEvent(event);
    }, svgB64);
    await win.waitForTimeout(400);
    const svgChips = await chipCount(win);
    svgChips === 0
      ? P('T142: SVG paste in agent mode is blocked')
      : F(`T142: expected 0 chips for SVG paste in agent mode but got ${svgChips}`);

    // T143 — multiple files pasted at once in agent mode: all blocked
    await setMode(win, 'agent');
    await clearChips(win);
    await win.evaluate(([png, jpeg]) => {
      const dt = new DataTransfer();
      const pngBytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      const jpegBytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0));
      dt.items.add(new File([pngBytes], 'a.png', { type: 'image/png' }));
      dt.items.add(new File([jpegBytes], 'b.jpg', { type: 'image/jpeg' }));
      const event = new ClipboardEvent('paste', { bubbles: true, clipboardData: dt });
      document.getElementById('chat-input')?.dispatchEvent(event);
    }, [TINY_PNG_B64, TINY_JPEG_B64]);
    await win.waitForTimeout(400);
    const multiChips = await chipCount(win);
    multiChips === 0
      ? P('T143: multiple files pasted at once in agent mode are all blocked')
      : F(`T143: expected 0 chips for multi-file paste in agent mode but got ${multiChips}`);

    // T144 — chip count in chat mode after complex session is correct
    await setMode(win, 'chat');
    await clearChips(win);
    await pasteFile(win, TINY_PNG_B64, 'image/png', 'final-chat.png');
    await win.waitForTimeout(400);
    const finalChatChips = await chipCount(win);
    finalChatChips >= 1
      ? P('T144: chat mode attachment works correctly after complex agent/plan session')
      : F(`T144: expected ≥1 chip in final chat mode test but got ${finalChatChips}`);

    // T145 — empty file paste in agent mode: also blocked
    await setMode(win, 'agent');
    await clearChips(win);
    await win.evaluate(() => {
      const file = new File([], 'empty.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new ClipboardEvent('paste', { bubbles: true, clipboardData: dt });
      document.getElementById('chat-input')?.dispatchEvent(event);
    });
    await win.waitForTimeout(400);
    const emptyChips = await chipCount(win);
    emptyChips === 0
      ? P('T145: empty file paste in agent mode is blocked (size guard or mode guard fires)')
      : F(`T145: expected 0 chips for empty file in agent mode but got ${emptyChips}`);

  } finally {
    await app.close();
    console.log(`\n  ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  }
})();
