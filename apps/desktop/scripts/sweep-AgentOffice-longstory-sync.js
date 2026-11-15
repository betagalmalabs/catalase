// User-requested live verification: ask for a long story (a genuinely
// slow, multi-second streaming reply) and continuously sample BOTH the
// main chat status line and the Agent Office panel throughout the whole
// turn, logging every state transition -- to directly confirm they stay
// in sync for the full duration, not just at one sampled instant.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-longstory-sync-' + Date.now());
  await fs.mkdir(dir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataDir = path.join(os.tmpdir(), 'catalase-longstory-profile-' + Date.now());
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});

  await win.click('#agent-office-toggle').catch(() => {});
  await win.waitForTimeout(500);
  // Move the panel out of the way of the chat input (real layout the user
  // reported this bug against has the panel covering the chat area).
  const dragHandle = win.locator('#agent-office-drag-handle');
  const hbox = await dragHandle.boundingBox().catch(() => null);
  if (hbox) {
    await win.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
    await win.mouse.down();
    await win.mouse.move(hbox.x - 500, hbox.y - 10, { steps: 10 });
    await win.mouse.up();
    await win.waitForTimeout(300);
  }

  try {
    await win.evaluate(() => { const sel = document.getElementById('chat-mode'); sel.value = 'chat'; sel.dispatchEvent(new Event('change', { bubbles: true })); });

    const input = win.locator('#chat-input');
    await input.click();
    await input.fill('Write a very long, detailed 2000-word short story about a lighthouse keeper. Take your time and make it rich with description.');
    await input.press('Enter');

    console.log('  observing both status lines every 500ms for up to 60s...');
    const start = Date.now();
    const log = [];
    let contradictionCount = 0;
    let sawBothActiveTogether = false;
    while (Date.now() - start < 60000) {
      const state = await win.evaluate(() => ({
        mainStatus: document.getElementById('chat-status-text')?.textContent || '',
        officeStatus: document.getElementById('agent-office-status')?.textContent || '',
      }));
      // "Done — model=..." is a real, valid TERMINAL status (the turn
      // finished) -- it is not "connected" text-wise, but it is not an
      // active/in-progress state either. Only the actual in-progress
      // poses (narration/waiting/plan/agent-working) mean a turn is
      // genuinely still running; treating "Done" as active was a test bug
      // that produced false contradictions once a turn (correctly)
      // finished quickly.
      const mainIsActive = /detective|clues|piecing|writing up|still on the case|need your ok|plan's on the board|chef is cooking/i.test(state.mainStatus);
      const officeIsIdle = /on a break/i.test(state.officeStatus);
      const entry = `t=${((Date.now() - start) / 1000).toFixed(1)}s main="${state.mainStatus}" office="${state.officeStatus}"`;
      if (log.length === 0 || log[log.length - 1].split(' office=')[1] !== entry.split(' office=')[1] || log[log.length - 1].split(' main=')[1].split(' office=')[0] !== entry.split(' main=')[1].split(' office=')[0]) {
        log.push(entry); // only log on change to keep output readable
      }
      if (mainIsActive && officeIsIdle) contradictionCount++;
      if (mainIsActive && !officeIsIdle) sawBothActiveTogether = true;
      // Stop once the turn clearly finished -- main status shows the
      // terminal "Done" (or has settled back to "connected") AND office
      // has returned to idle.
      const mainIsTerminal = /^connected$/i.test(state.mainStatus.trim()) || /^done —/i.test(state.mainStatus.trim());
      if (mainIsTerminal && officeIsIdle && sawBothActiveTogether) break;
      await win.waitForTimeout(500);
    }

    console.log('  state transitions observed:');
    for (const line of log.slice(0, 40)) console.log('   ', line);
    if (log.length > 40) console.log(`    ...(${log.length - 40} more)`);

    if (!sawBothActiveTogether) {
      F('never observed Agent Office reflecting an active state during the turn at all -- turn may have been too fast/slow or the fix did not engage');
    } else if (contradictionCount > 0) {
      F(`observed ${contradictionCount} sampled instant(s) where main status was active but Agent Office showed idle -- still out of sync sometimes`);
    } else {
      P(`throughout the entire long-story turn, Agent Office and the main chat status line stayed in sync -- zero contradictory samples across ${log.length} distinct state changes`);
    }
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\nLONG STORY SYNC SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
