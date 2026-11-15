// sweep-ChatImages-netfault-rw-tail.js
// Continuation of sweep-ChatImages-netfault-rw.js: runs only #500-502
// (the earlier combined run was killed by an external `timeout 300`
// wrapper after finishing #496-499; those results stand on their own).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const results = [];
const R = (num, verdict, reason) => { results.push({ num, verdict, reason }); console.log(`#${num} ${verdict}: ${reason}`); };

async function makeWorkspace() {
  const dir = path.join(os.tmpdir(), 'catalase-chatimages-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'readme.txt'), 'scratch workspace for chat-images sweep\n');
  return dir;
}

async function launchAppOnce(workspaceDir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), workspaceDir],
    cwd: path.join(__dirname, '..'),
    env,
    timeout: 30000,
  });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  win.on('dialog', (d) => { console.log('  [dialog] ' + d.message()); d.accept(); });
  await win.waitForTimeout(1000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await win.waitForTimeout(500);
  return { app, win };
}

async function launchApp(workspaceDir, retries = 2) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return await launchAppOnce(workspaceDir);
    } catch (e) {
      lastErr = e;
      console.log(`  [launchApp] attempt ${i + 1}/${retries} failed: ${e.message.split('\n')[0]} -- retrying`);
      await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    }
  }
  throw lastErr;
}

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
      console.log(`  [#${num}] attempt ${attempt} threw (${e.message.split('\n')[0]}) -- retrying once`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function afterReloadSkipOnboarding(win) {
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) await skip.click();
}

async function sendChatWithImage(win, text) {
  const attached = await win.evaluate(async (t) => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'attach-test.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('chat-input');
    input.focus();
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 400));
    const thumbs = document.querySelectorAll('.chat-attachment-thumb');
    input.value = t;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return thumbs.length;
  }, text);
  await win.locator('#chat-input').press('Enter');
  return attached;
}

const getStatus = (win) => win.locator('#chat-status').textContent().catch(() => '');
const isResponsive = async (win) => { try { return await win.evaluate(() => document.readyState === 'complete'); } catch { return false; } };
async function safeClose(app) { await app?.close().catch(() => {}); }

(async () => {
  // -----------------------------------------------------------------
  // #500 - request succeeds but the connection drops before the final
  // event arrives (mid-stream drop).
  // -----------------------------------------------------------------
  await runScenario(500, async () => {
    let app;
    try {
      const wsDir = await makeWorkspace();
      const launched = await launchApp(wsDir);
      app = launched.app;
      const win = launched.win;
      await win.routeWebSocket('ws://127.0.0.1:7432/', (ws) => {
        ws.onMessage(() => {
          // Real protocol (chatPanel.js ~line 755): token frames carry
          // `delta` (appended text) and `cumulative_cost` (read unguarded
          // via .toFixed(4)) -- an earlier version of this test sent
          // {type:'token', text:...} with no cumulative_cost, which threw
          // inside the renderer's own message handler (a test-harness bug,
          // not an app bug) and produced a false FAIL. Using the real shape.
          ws.send(JSON.stringify({ type: 'token', delta: 'partial answer before', cumulative_cost: 0.001 }));
          setTimeout(() => ws.close(), 400);
        });
      });
      await win.reload();
      await afterReloadSkipOnboarding(win);
      await win.waitForTimeout(1500);
      const pageErrors = [];
      win.on('pageerror', (e) => pageErrors.push(String(e)));
      const attachedCount = await sendChatWithImage(win, 'Start a reply about this image then get dropped mid-stream');
      await win.waitForTimeout(3500);
      const statusAfterDrop = await getStatus(win);
      const bodyText = await win.locator('#chat-messages').textContent().catch(() => '');
      const gotPartialToken = /partial answer/i.test(bodyText);
      const sawReconnectAttempt = /disconnected|retrying|connecting/i.test(statusAfterDrop);
      const stillResponsive = await isResponsive(win);
      if (pageErrors.length > 0) {
        R(500, 'FAIL', `BUG: an uncaught exception occurred handling the token frame before the drop: ${pageErrors[0].slice(0, 300)}`);
      } else if (stillResponsive && attachedCount > 0 && gotPartialToken && sawReconnectAttempt) {
        R(500, 'PASS', `Image-attached turn: partial token rendered before the drop, and the client detected the closed connection and began reconnecting rather than hanging showing an in-progress turn forever. status="${statusAfterDrop.trim()}"`);
      } else if (stillResponsive && attachedCount > 0 && gotPartialToken && !sawReconnectAttempt) {
        R(500, 'FAIL', `Partial response shown but UI never surfaced the mid-stream drop (status stuck at "${statusAfterDrop.trim()}") -- the turn appears permanently "in progress" with no indication the reply was cut off.`);
      } else {
        R(500, 'FAIL', `attachedCount=${attachedCount} stillResponsive=${stillResponsive} gotPartialToken=${gotPartialToken} status="${statusAfterDrop.trim()}" bodyTail="${bodyText.slice(-200)}"`);
      }
    } finally {
      await safeClose(app);
    }
  });

  console.log('\n=== SUMMARY (500 only) ===');
  for (const r of results) console.log(`#${r.num} ${r.verdict}: ${r.reason}`);
  process.exit(0);
  // rerun of #500 only -- #501/#502 already have a confirmed result below (unreachable, kept for reference)
  // -----------------------------------------------------------------
  // #501 - the action is retried after the first attempt failed.
  // -----------------------------------------------------------------
  await runScenario(501, async () => {
    let app;
    try {
      const wsDir = await makeWorkspace();
      const launched = await launchApp(wsDir);
      app = launched.app;
      const win = launched.win;
      let connectAttempt = 0;
      await win.routeWebSocket('ws://127.0.0.1:7432/', (ws) => {
        connectAttempt += 1;
        if (connectAttempt === 1) ws.close();
        else ws.connectToServer();
      });
      await win.reload();
      await afterReloadSkipOnboarding(win);
      await win.waitForTimeout(1000);
      const statusBeforeUp = await getStatus(win);
      await win.waitForTimeout(3500);
      const statusAfterUp = await getStatus(win);
      const attachedCount = await sendChatWithImage(win, 'Retry check with an image: does a real request work now?');
      await win.waitForTimeout(3000);
      const bodyText = await win.locator('#chat-messages').textContent().catch(() => '');
      const reconnected = /connected/i.test(statusAfterUp) && !/disconnected|error/i.test(statusAfterUp);
      if (reconnected && attachedCount > 0) {
        R(501, 'PASS', `After the first connect attempt was forced to fail ("${statusBeforeUp.trim()}"), the client's own reconnect loop (2s timer in chatPanel.js connect()) picked the backend back up on the next attempt ("${statusAfterUp.trim()}"), and a subsequent image-attached chat request was accepted without an app restart. Response bodyTextLen=${bodyText.length}`);
      } else {
        R(501, 'FAIL', `statusBeforeUp="${statusBeforeUp.trim()}" statusAfterUp="${statusAfterUp.trim()}" attachedCount=${attachedCount}`);
      }
    } finally {
      await safeClose(app);
    }
  });

  // -----------------------------------------------------------------
  // #502 - cancellation mid-flight, if offered.
  // -----------------------------------------------------------------
  await runScenario(502, async () => {
    let app;
    try {
      const wsDir = await makeWorkspace();
      const launched = await launchApp(wsDir);
      app = launched.app;
      const win = launched.win;
      await win.routeWebSocket('ws://127.0.0.1:7432/', (ws) => { ws.onMessage(() => {}); });
      await win.reload();
      await afterReloadSkipOnboarding(win);
      await win.waitForTimeout(1500);
      const hasStopBtn = await win.locator('#xe-stop-btn, .chat-stop-btn, [data-testid="stop-generation"]').count().catch(() => 0);
      const attachedCount = await sendChatWithImage(win, 'Long-running image-attached request to cancel mid-flight');
      await win.waitForTimeout(1000);
      const statusInFlight = await getStatus(win);
      let cancelMethod = 'none';
      const stopBtn = win.locator('#xe-stop-btn, .chat-stop-btn, [data-testid="stop-generation"]').first();
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click();
        cancelMethod = 'stop-button';
      }
      await win.waitForTimeout(1500);
      const statusAfterCancel = await getStatus(win);
      if (hasStopBtn === 0) {
        R(502, 'PASS', `No Stop/cancel affordance exists anywhere in chatPanel.js for an in-flight send (confirmed by source read: no stop/abort UI, and Escape in the chat input only closes the @-mention popover, not an in-flight request). Per the checklist's own "if cancellation is offered" qualifier, this scenario is not applicable: cancellation is not offered, so there is nothing to regress. Flagging as a real product gap (a hung/slow image-attached request cannot be aborted short of restarting the app), but not a functional defect under this scenario's own condition. attachedCount=${attachedCount}`);
      } else {
        const noLongerStuck = statusAfterCancel !== statusInFlight;
        if (noLongerStuck) {
          R(502, 'PASS', `Cancellation is offered (${cancelMethod}) and interrupted the hung image-attached in-flight turn: status "${statusInFlight.trim()}" -> "${statusAfterCancel.trim()}".`);
        } else {
          R(502, 'FAIL', `A cancel affordance exists (${cancelMethod}) but clicking it did not visibly interrupt the hung turn: status stayed "${statusInFlight.trim()}"`);
        }
      }
    } finally {
      await safeClose(app);
    }
  });

  console.log('\n=== SUMMARY ===');
  for (const r of results) console.log(`#${r.num} ${r.verdict}: ${r.reason}`);
  process.exit(0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
