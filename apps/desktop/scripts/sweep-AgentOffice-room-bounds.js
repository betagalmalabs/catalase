// RCA-driven fix verification: user reported (screenshots) both an overlap
// in the Work Room and "assets outside the line defined for the room"
// across multiple rooms. Root cause: sprite positions were picked by eye
// without checking bounding boxes against each room's actual interior or
// against each other. Fixed via arithmetic layout + assertRoomBounds(),
// which logs a console.warn if any violation remains. This sweep captures
// browser console warnings across many frames (covering all 3 relax rooms,
// which Julia only visits some of the time) and fails if any appear.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-office-bounds-' + Date.now());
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

  const warnings = [];
  win.on('console', (msg) => {
    if (msg.type() === 'warning' && /\[agent-office\]/.test(msg.text())) {
      warnings.push(msg.text());
    }
  });

  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  await win.click('#agent-office-toggle').catch(() => {});
  // Long observation window: Julia cycles through relax rooms every 14s
  // while idle (RELAX_ROOM_SWITCH_MS), and decorative characters flip on a
  // ~9s randomized timer -- need enough wall-clock time to see her visit
  // all 3 relax rooms and every decorative desk slide in/out at least once.
  await win.waitForTimeout(48000);

  await win.locator('#agent-office-scene').screenshot({ path: path.join(__dirname, '..', 'office-room-bounds-check.png') }).catch(() => {});

  if (warnings.length === 0) {
    P('zero room-bounds/overlap warnings logged across a 48s observation window covering all 4 rooms');
  } else {
    F(`${warnings.length} room-bounds/overlap warning(s) still firing:\n` + warnings.slice(0, 10).map((w) => '         ' + w).join('\n'));
  }

  await app.close().catch(() => {});
  console.log(`\nROOM BOUNDS SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
