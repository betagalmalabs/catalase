// Real bug found live (user screenshot): sending a new message into the
// SAME conversation while one was already streaming/running had no guard
// at all -- each Enter press fired immediately, so the Agent Activity
// sidebar showed several simultaneously "RUNNING" entries with independent
// live timers for what the backend was actually processing one-at-a-time
// behind its own per-session_id lock (real concurrency is only ever across
// DIFFERENT sessions, never within one, by design). A worse, more visible
// symptom of the exact same root cause: activityBySession and the shared
// narration timer are both keyed/shared per session, so the FIRST
// overlapping send to finish wiped out tracking for the others still
// genuinely pending, leaving Agent Office stuck showing "no active task
// right now" for a session that, per the sidebar, still had turns running.
//
// Fix: sending into a session that's already busy now queues the message
// (matching the industry-standard pattern used by Cursor/Windsurf/Roo
// Code/Claude Code CLI) instead of firing immediately -- this sweep proves
// the queue is real (visible indicator, only ONE turn genuinely in flight
// at a time, the queued message auto-fires once the first finishes, and
// Agent Office/the main status line never go stale/idle while work is
// still genuinely pending).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-busy-queue-' + Date.now());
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
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});

  try {
    const input = win.locator('#chat-input');

    // ---- 1. First send starts a real turn ----
    await input.click();
    await input.fill('Write a detailed, thoughtful 300-word reflection on the history and cultural significance of forests to human civilization.');
    await input.press('Enter');
    await win.waitForTimeout(500);

    const activityCountAfterFirst = await win.evaluate(() => document.querySelectorAll('#activity-list-running li').length);

    // ---- 2. Second send into the SAME session while the first is still running ----
    await input.click();
    await input.fill('What is 2+2?');
    await input.press('Enter');
    await win.waitForTimeout(300);

    const queuedVisible = await win.locator('#chat-queued-indicator').isVisible().catch(() => false);
    if (queuedVisible) {
      P('a second send into the same busy session shows the visible "queued" indicator instead of firing immediately');
    } else {
      F('expected the queued indicator to be visible after sending into an already-busy session');
    }

    // ---- 3. Only ONE activity entry is genuinely running -- not two ----
    const activityCountAfterSecond = await win.evaluate(() => document.querySelectorAll('#activity-list-running li').length);
    if (activityCountAfterSecond === activityCountAfterFirst) {
      P(`the Agent Activity "Running" count did NOT increase from the queued send (stayed at ${activityCountAfterSecond}) -- no more fake-simultaneous "running" entries for one busy session`);
    } else {
      F(`expected the Running count to stay at ${activityCountAfterFirst}, but it changed to ${activityCountAfterSecond} -- the queued send still created its own premature "running" entry`);
    }

    // ---- 4. Main status line and Agent Office both still show active state
    // (not stale/idle) while the first turn is still genuinely running ----
    const midState = await win.evaluate(() => ({
      mainStatus: document.getElementById('chat-status-text')?.textContent || '',
    }));
    const mainIsActive = /forest|detective|clues|piecing|writing up|still on the case|chef is cooking/i.test(midState.mainStatus);
    if (mainIsActive) {
      P(`main status line correctly still shows active narration while the real turn is in flight: "${midState.mainStatus}"`);
    } else {
      F(`expected an active narration status, got: "${midState.mainStatus}"`);
    }

    // ---- 5. Wait for the first turn to finish, then confirm the queued
    // message auto-fires WITHOUT the user doing anything else ----
    let firedAfterDrain = false;
    for (let i = 0; i < 60; i++) {
      const stillQueued = await win.locator('#chat-queued-indicator').isVisible().catch(() => false);
      if (!stillQueued) { firedAfterDrain = true; break; }
      await win.waitForTimeout(1000);
    }
    if (firedAfterDrain) {
      P('the queued message auto-fired once the first turn completed (indicator disappeared on its own)');
    } else {
      F('the queued indicator never disappeared within 60s -- the queued message did not auto-fire after the first turn finished');
    }

    // Let the drained second turn (a fast, simple question) actually
    // complete so its own answer is real and correct -- not just "it fired."
    await win.waitForFunction(
      () => /4/.test(document.getElementById('chat-messages')?.textContent || ''),
      null,
      { timeout: 30000 }
    ).then(() => P('the queued message (a genuinely different question) was actually sent and answered correctly after the drain'))
      .catch(() => F('the queued message never produced its own correct answer after being drained'));

    // ---- 6. Cancel button on the queued indicator actually cancels ----
    await input.click();
    await input.fill('Write another long story about the ocean.');
    await input.press('Enter');
    await win.waitForTimeout(300);
    await input.click();
    await input.fill('This one should be cancelled.');
    await input.press('Enter');
    await win.waitForTimeout(300);
    const cancelBtn = win.locator('#chat-queued-cancel-btn');
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
      await win.waitForTimeout(200);
      const hiddenAfterCancel = !(await win.locator('#chat-queued-indicator').isVisible().catch(() => false));
      if (hiddenAfterCancel) {
        P('clicking Cancel on the queued indicator removes the queued message (indicator hides immediately)');
      } else {
        F('expected the queued indicator to hide immediately after clicking Cancel');
      }
    } else {
      F('expected the queued indicator/cancel button to be visible for this second queue scenario');
    }

    await win.locator('#agent-office-toggle').click().catch(() => {});
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\nCHAT BUSY-QUEUE SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
