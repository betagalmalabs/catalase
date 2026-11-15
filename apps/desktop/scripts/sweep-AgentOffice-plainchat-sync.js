// Verifies a real bug found via user screenshot: during a PLAIN (non-agent-
// mode) chat turn, the main chat status line showed a long-running-turn
// pose ("Still on the case...") while Agent Office simultaneously showed
// Julia idle in a relax room with "On a break -- no active task right
// now." -- directly contradictory, because Agent Office only listened to
// onAgentEvent (agent-mode tool calls/plans), which a plain chat turn never
// emits. Fixed via a new onStatusPose subscription that fires for every
// setStatusPose() call regardless of turn kind.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-office-plainchat-' + Date.now());
  await fs.mkdir(dir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});

  await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  await win.click('#agent-office-toggle').catch(() => {});
  await win.waitForTimeout(500);
  // Drag the panel out of the way of the chat input first -- it covers the
  // chat area at its default centered position, same as the real layout
  // the user reported this bug from.
  const dragHandle = win.locator('#agent-office-drag-handle');
  const hbox = await dragHandle.boundingBox().catch(() => null);
  if (hbox) {
    await win.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
    await win.mouse.down();
    await win.mouse.move(hbox.x - 400, hbox.y - 10, { steps: 10 });
    await win.mouse.up();
    await win.waitForTimeout(300);
  }

  try {
    // Ensure Agent mode is OFF -- this must be a plain chat turn.
    await win.evaluate(() => { const sel = document.getElementById('chat-mode'); sel.value = 'chat'; sel.dispatchEvent(new Event('change', { bubbles: true })); });

    // Ask for something that takes a few seconds to stream, so we have a
    // real window to observe both status lines simultaneously.
    const input = win.locator('#chat-input');
    await input.click();
    await input.fill('Write a short 5-sentence story about a robot.');
    await input.press('Enter');

    // Poll both status lines for up to 30s, looking for the exact
    // contradiction: main status shows an active narration pose while
    // Agent Office still says idle.
    const start = Date.now();
    let sawContradiction = false;
    let sawJuliaAtDeskWhileActive = false;
    while (Date.now() - start < 30000) {
      const state = await win.evaluate(() => ({
        mainStatus: document.getElementById('chat-status-text')?.textContent || '',
        officeStatus: document.getElementById('agent-office-status')?.textContent || '',
      }));
      const mainIsActive = /still on the case|digging up clues|piecing it together|writing up the report|detective.*case/i.test(state.mainStatus);
      const officeIsIdle = /on a break/i.test(state.officeStatus);
      if (mainIsActive && officeIsIdle) sawContradiction = true;
      if (mainIsActive && !officeIsIdle) sawJuliaAtDeskWhileActive = true;
      if (sawJuliaAtDeskWhileActive) break;
      await win.waitForTimeout(300);
    }

    if (sawContradiction && !sawJuliaAtDeskWhileActive) {
      F('REPRODUCED THE BUG: main chat status showed an active narration pose while Agent Office simultaneously showed idle/on-a-break');
    } else if (sawJuliaAtDeskWhileActive) {
      P('during a plain (non-agent-mode) chat turn, Agent Office correctly reflected an active state (not idle) while the main status line also showed activity -- no contradiction observed');
    } else {
      F('never observed an active narration pose on the main status line within 30s -- could not exercise the scenario (turn may have completed too fast or too slow)');
    }
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\nPLAIN-CHAT SYNC SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
