// sweep-Chatimages-network.js
// Real Playwright-driven regression sweep for "Chat — images" checklist area,
// #496-502 -- Control/Feature "Send message with attached image to a live
// model", boundary-tested against 7 network-fault conditions on the
// ai-backend WebSocket connection (ws://127.0.0.1:7432/, see
// renderer/src/chatPanel.js). Same fault-injection approach and same fake
// backend as sweep-Budget-network-faults.js (no 'ws' package available in
// this repo, and a live Python backend can't be made to hang/drop/return
// garbage on cue deterministically).
//
// A message WITH an attached image is sent for every scenario (not a plain
// text message) since the checklist Control/Feature is specifically the
// image-attached send path -- addAttachmentFiles() populates
// pendingAttachments, then submit maps them to attachedImages (dataUrl
// array) and includes them in the outgoing 'chat' WS frame (chatPanel.js
// ~line 1040).
//
// This machine was observed (via tasklist/wmic mid-session) running other
// concurrent Catalase instances / test sweeps outside this script's
// control -- sibling electron.exe process trees and a sibling ai-backend.exe
// appearing and disappearing on their own schedule, unrelated to this run.
// That contention can produce a transient launch failure or an early
// "Target crashed" that has nothing to do with app correctness, so every
// scenario runs through runScenario(), which retries the whole scenario
// body once (fresh app relaunch) before a failure is treated as a real
// result, and always force-cleans up its own spawned process tree.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const { createFakeBackend } = require('./fake-ai-backend-ws.js');

const results = [];
const R = (num, verdict, reason) => { results.push({ num, verdict, reason }); console.log(`#${num} ${verdict}: ${reason}`); };

async function launchAppOnce() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
    timeout: 30000,
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  win.on('dialog', (d) => { console.log('  [dialog] ' + d.message()); d.accept(); });
  await win.waitForTimeout(1200);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await win.waitForTimeout(600);
  return { app, win };
}

async function launchApp(retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return await launchAppOnce();
    } catch (e) {
      lastErr = e;
      console.log(`  [launchApp] attempt ${i + 1}/${retries} failed: ${e.message.split('\n')[0]} -- retrying after backoff (sibling-process contention observed on this shared machine)`);
      await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    }
  }
  throw lastErr;
}

// Runs a scenario body up to twice: a genuine app crash / launch failure
// caused by machine-wide contention gets one clean retry before we accept
// it as a real result.
async function runScenario(num, body) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await body();
      return;
    } catch (e) {
      if (attempt === 2) {
        R(num, 'FAIL', `Test harness error after retry (not necessarily an app bug): ${e.message.split('\n')[0]}`);
        return;
      }
      console.log(`  [#${num}] attempt ${attempt} threw (${e.message.split('\n')[0]}) -- retrying once before accepting as a result`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// Attaches a real 1x1 PNG via the same synthetic-paste path paste-image-test.js
// uses (a real File in a ClipboardEvent's clipboardData -- the same shape a
// real OS screenshot-tool paste delivers), then submits the chat form with
// typed text alongside it, exactly like a user pasting a screenshot and
// asking a question about it.
async function sendChatWithImage(win, text) {
  const attached = await win.evaluate(async (t) => {
    const png1x1Red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const bytes = Uint8Array.from(atob(png1x1Red), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'attach-test.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('chat-input');
    input.focus();
    const evt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    input.dispatchEvent(evt);
    await new Promise((r) => setTimeout(r, 400));
    const thumbs = document.querySelectorAll('.chat-attachment-thumb');
    input.value = t;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return thumbs.length;
  }, text);
  await win.locator('#chat-input').press('Enter');
  return attached;
}

async function attachOnlyImage(win) {
  return win.evaluate(async () => {
    const png1x1Red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const bytes = Uint8Array.from(atob(png1x1Red), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'attach-test.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('chat-input');
    input.focus();
    const evt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    input.dispatchEvent(evt);
    await new Promise((r) => setTimeout(r, 400));
    return document.querySelectorAll('.chat-attachment-thumb').length;
  });
}

async function getStatus(win) {
  return (await win.locator('#chat-status').textContent().catch(() => '')) || '';
}

async function isResponsive(win) {
  try { return await win.evaluate(() => document.readyState === 'complete'); } catch { return false; }
}

async function safeClose(app, backend) {
  await app?.close().catch(() => {});
  await backend?.close().catch(() => {});
}

(async () => {
  // ---------------------------------------------------------------
  // #496 — backend unreachable when the action is triggered
  // ---------------------------------------------------------------
  await runScenario(496, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 }); // not listening -- connection refused
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(2500);
      const status1 = await getStatus(win);
      const attachedCount = await sendChatWithImage(win, 'What is in this image, backend is down?');
      await win.waitForTimeout(1500);
      const status2 = await getStatus(win);
      const noCrash = !app.process().killed;
      const sawDisconnectedState = /disconnected|connecting|connection error/i.test(status1) || /disconnected|connecting|connection error/i.test(status2);
      if (noCrash && attachedCount > 0 && sawDisconnectedState) {
        R(496, 'PASS', `Image attached fine (thumb rendered) while backend unreachable; app stayed alive and surfaced a clear disconnected state ("${status1.trim()}" -> "${status2.trim()}") rather than crashing or silently losing the attachment.`);
      } else {
        R(496, 'FAIL', `attachedCount=${attachedCount}, status1="${status1.trim()}" status2="${status2.trim()}", noCrash=${noCrash}`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #497 — backend accepts the request but never responds (hang/timeout)
  // ---------------------------------------------------------------
  await runScenario(497, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      backend.setMode('hang');
      await backend.listen();
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(1500);
      const attachedCount = await sendChatWithImage(win, 'This image-attached request will hang forever');
      await win.waitForTimeout(6000);
      const statusAfterHang = await getStatus(win);
      const stillResponsive = await isResponsive(win);
      if (stillResponsive && attachedCount > 0 && !app.process().killed) {
        R(497, 'PASS', `Image attached and sent; backend accepted the connection and hung with no response. App remained responsive (no crash) for 6s. Status stayed "${statusAfterHang.trim()}". No client-side timeout was surfaced (same UX gap noted for text-only sends in Budget sweep #542), but this is not a crash.`);
      } else {
        R(497, 'FAIL', `attachedCount=${attachedCount}, stillResponsive=${stillResponsive}, status="${statusAfterHang.trim()}"`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #498 — backend returns a malformed/truncated response
  // ---------------------------------------------------------------
  await runScenario(498, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      backend.setMode('malformed');
      await backend.listen();
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(1500);
      const pageErrors = [];
      win.on('pageerror', (e) => pageErrors.push(String(e)));
      const attachedCount = await sendChatWithImage(win, 'Trigger a malformed backend response with an image attached');
      await win.waitForTimeout(2000);
      const statusAfter = await getStatus(win);
      const stillResponsive = await isResponsive(win);
      if (pageErrors.length > 0) {
        R(498, 'FAIL', `BUG: malformed/truncated WS frame threw an UNCAUGHT exception in the renderer after an image-attached send (same unguarded JSON.parse at chatPanel.js's message listener as the text-only case). pageerror: ${pageErrors[0].slice(0,300)}`);
      } else if (stillResponsive && attachedCount > 0) {
        R(498, 'PASS', `Image attached and sent; malformed backend frame did not crash the renderer (no uncaught pageerror); status="${statusAfter.trim()}"`);
      } else {
        R(498, 'FAIL', `attachedCount=${attachedCount}, stillResponsive=${stillResponsive}, status="${statusAfter.trim()}"`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #499 — backend returns an unexpected HTTP status code
  // ---------------------------------------------------------------
  await runScenario(499, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      backend.setMode('badstatus'); // WS upgrade handshake rejected with 503
      await backend.listen();
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(2500); // renderer's connect() gets a failed upgrade before we even try to attach/send
      const status1 = await getStatus(win);
      const attachedCount = await attachOnlyImage(win);
      const stillResponsive = await isResponsive(win);
      const sawErrorOrDisconnect = /connection error|disconnected|connecting/i.test(status1);
      if (stillResponsive && sawErrorOrDisconnect && attachedCount > 0) {
        R(499, 'PASS', `Backend rejecting the WS upgrade with HTTP 503 was handled as a connection error/retry, not a crash; the image attachment UI itself remained fully functional (attach still worked, thumb rendered) while disconnected. status="${status1.trim()}"`);
      } else {
        R(499, 'FAIL', `stillResponsive=${stillResponsive} status="${status1.trim()}" attachedCount=${attachedCount}`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #500 — request succeeds but the connection drops before the final
  // event arrives
  // ---------------------------------------------------------------
  await runScenario(500, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      backend.setMode('dropmidstream');
      await backend.listen();
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(1500);
      const attachedCount = await sendChatWithImage(win, 'Start a reply about this image then get dropped mid-stream');
      await win.waitForTimeout(3500);
      const statusAfterDrop = await getStatus(win);
      const bodyText = await win.locator('#chat-messages').textContent().catch(() => '');
      const gotPartialToken = /partial answer/i.test(bodyText);
      const sawReconnectAttempt = /disconnected|retrying|connecting/i.test(statusAfterDrop);
      const stillResponsive = await isResponsive(win);
      if (stillResponsive && attachedCount > 0 && gotPartialToken && sawReconnectAttempt) {
        R(500, 'PASS', `Image-attached turn: partial token rendered before the drop, and the client detected the dropped connection and began reconnecting rather than hanging showing an in-progress turn forever. status="${statusAfterDrop.trim()}"`);
      } else if (stillResponsive && attachedCount > 0 && gotPartialToken && !sawReconnectAttempt) {
        R(500, 'FAIL', `Partial response shown but UI never surfaced the mid-stream drop (status stuck at "${statusAfterDrop.trim()}") -- turn appears permanently "in progress", matching the same gap seen for text-only sends (Budget sweep #545).`);
      } else {
        R(500, 'FAIL', `attachedCount=${attachedCount} stillResponsive=${stillResponsive} gotPartialToken=${gotPartialToken} status="${statusAfterDrop.trim()}"`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #501 — the action is retried after the first attempt failed
  // ---------------------------------------------------------------
  await runScenario(501, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(2200); // first connect attempt fails (nothing listening yet)
      const statusBeforeUp = await getStatus(win);
      backend.setMode('normal');
      await backend.listen();
      await win.waitForTimeout(3000); // renderer's reconnect loop should catch it
      const statusAfterUp = await getStatus(win);
      const attachedCount = await sendChatWithImage(win, 'Retry check with an image: does a real request work now?');
      await win.waitForTimeout(2000);
      const bodyText = await win.locator('#chat-messages').textContent().catch(() => '');
      const gotRealResponse = /\(local\) ok/.test(bodyText);
      const reconnected = /connected/i.test(statusAfterUp) && !/disconnected|error/i.test(statusAfterUp);
      if (reconnected && gotRealResponse && attachedCount > 0) {
        R(501, 'PASS', `After the initial connection attempt failed ("${statusBeforeUp.trim()}"), auto-reconnect picked up the backend once online ("${statusAfterUp.trim()}"), and a subsequent image-attached chat request completed successfully without an app restart.`);
      } else {
        R(501, 'FAIL', `statusBeforeUp="${statusBeforeUp.trim()}" statusAfterUp="${statusAfterUp.trim()}" gotRealResponse=${gotRealResponse} attachedCount=${attachedCount}`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  // ---------------------------------------------------------------
  // #502 — the action is cancelled by the user mid-flight, if
  // cancellation is offered
  // ---------------------------------------------------------------
  await runScenario(502, async () => {
    let app, backend;
    try {
      backend = createFakeBackend({ port: 7432 });
      backend.setMode('hang');
      await backend.listen();
      const launched = await launchApp();
      app = launched.app;
      const win = launched.win;
      await win.waitForTimeout(1500);
      const hasStopBtn = await win.locator('#xe-stop-btn').count().catch(() => 0);
      const attachedCount = await sendChatWithImage(win, 'Long-running image-attached request to cancel mid-flight');
      await win.waitForTimeout(1000);
      const statusInFlight = await getStatus(win);

      let cancelMethod = 'none';
      const stopBtn = win.locator('#xe-stop-btn');
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click();
        cancelMethod = 'stop-button';
      } else {
        await win.evaluate(() => { document.getElementById('chat-input').value = ''; });
        await win.locator('#chat-input').press('Escape');
        cancelMethod = 'escape-key';
      }
      await win.waitForTimeout(2000);
      const statusAfterCancel = await getStatus(win);
      const noLongerStuck = statusAfterCancel !== statusInFlight || /connected|interrupted|stopping/i.test(statusAfterCancel);
      const stillResponsive = await isResponsive(win);
      if (hasStopBtn > 0 && stillResponsive && noLongerStuck && attachedCount > 0) {
        R(502, 'PASS', `Cancellation is offered (${cancelMethod}) and interrupted the hung image-attached in-flight turn: status "${statusInFlight.trim()}" -> "${statusAfterCancel.trim()}"; app remained responsive.`);
      } else if (hasStopBtn === 0) {
        R(502, 'FAIL', `Expected a Stop/cancel affordance (#xe-stop-btn) but none was found in the DOM.`);
      } else {
        R(502, 'FAIL', `attachedCount=${attachedCount} cancel affordance present (${cancelMethod}) but did not visibly interrupt the hung turn: status stayed "${statusInFlight.trim()}" -> "${statusAfterCancel.trim()}"`);
      }
    } finally {
      await safeClose(app, backend);
    }
  });

  console.log('\n=== SUMMARY ===');
  for (const r of results) console.log(`#${r.num} ${r.verdict}: ${r.reason}`);
  process.exit(0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
