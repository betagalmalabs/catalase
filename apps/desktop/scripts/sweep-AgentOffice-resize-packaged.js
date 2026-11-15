// Packaged-build variant of the resize check in
// sweep-AgentOffice-clothing-tint-resize.js -- runs against
// dist/win-unpacked/Catalase.exe (the real installer output).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const EXE = path.join(__dirname, '..', 'dist', 'win-unpacked', 'Catalase.exe');

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataDir = path.join(os.tmpdir(), `catalase-office-resize-packaged-${Date.now()}`);
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${userDataDir}`],
    env,
  });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  await win.waitForTimeout(3000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  await win.click('#agent-office-toggle').catch(() => {});
  await win.waitForTimeout(1500);

  const before = await win.locator('#agent-office-panel').boundingBox();
  const handle = win.locator('#agent-office-resize-handle');
  const hbox = await handle.boundingBox();
  if (before && hbox) {
    await win.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
    await win.mouse.down();
    await win.mouse.move(hbox.x - 150, hbox.y + 60, { steps: 15 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const after = await win.locator('#agent-office-panel').boundingBox();
    if (after && Math.abs(after.width - before.width) > 40) {
      P(`PACKAGED build: panel resized from ${before.width.toFixed(0)}px to ${after.width.toFixed(0)}px via real drag`);
    } else {
      F(`PACKAGED build: resize did not change panel width (before=${before.width}, after=${after?.width})`);
    }
  } else {
    F('PACKAGED build: could not get panel or handle bounding box');
  }

  await app.close().catch(() => {});
  console.log(`\nRESIZE (PACKAGED) SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
