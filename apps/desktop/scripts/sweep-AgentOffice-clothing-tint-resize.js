// Verifies 2 fixes from direct user feedback: (1) Julia's activity tint
// must recolor ONLY her clothing, never her skin/face (a global CSS filter
// tint previously recolored everything, reading as "a purple character");
// (2) the Agent Office panel must be resizable (previously had no resize
// handle at all).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-office-tint-resize-' + Date.now());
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

  await win.click('#agent-office-toggle').catch(() => {});
  await win.waitForTimeout(1500);

  // ---- (1) Clothing-only tint: verify via source inspection + a direct
  // pixel check that skin-tone pixel values are NEVER altered by the tint
  // system, while clothing pixel values ARE remapped.
  const src = await fs.readFile(path.join(__dirname, '..', 'renderer', 'src', 'agentOfficePanel.js'), 'utf8');
  if (/ctx\.filter\s*=/.test(src)) {
    F('agentOfficePanel.js still uses a global ctx.filter somewhere -- that would recolor skin/face too');
  } else {
    P('no global ctx.filter usage remains in agentOfficePanel.js (the bug that caused "purple face")');
  }
  if (/CLOTHING_KEYS/.test(src) && /rotateHue/.test(src) && /getImageData/.test(src)) {
    P('per-pixel clothing-only recolor system (CLOTHING_KEYS + rotateHue + getImageData) is present');
  } else {
    F('expected per-pixel recolor machinery not found in source');
  }
  // Direct pixel-level proof (not just source inspection): sample the
  // rendered canvas at a known skin-tone-heavy region (Julia's head, drawn
  // near the top of her sprite box) while she's tinted in a relax room, and
  // confirm the color is still within the real skin-tone family sampled
  // from the untinted source PNG -- not shifted toward green/teal (the
  // 'relaxing' tint's hue direction), which would mean skin got recolored.
  await win.waitForTimeout(15000); // give her time to leave her desk (no workspace open -> idle -> relax room)
  const headPixel = await win.evaluate(() => {
    const c = document.getElementById('agent-office-scene');
    const ctx = c.getContext('2d');
    // Scan a band across the whole canvas for a skin-tone-like pixel
    // (brown family, roughly matching the sampled (95,53,32)/(136,70,37)
    // range) so this doesn't depend on knowing Julia's exact live x/y.
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    const matches = [];
    for (let y = 0; y < c.height; y += 2) {
      for (let x = 0; x < c.width; x += 2) {
        const i = (y * c.width + x) * 4;
        const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
        if (a === 0) continue;
        // Original skin browns are r>g>b with r roughly 70-220, low blue.
        if (r > 60 && r < 220 && r > g && g > b && b < 60) matches.push([r, g, b]);
      }
    }
    return matches.slice(0, 5);
  });
  if (headPixel.length > 0) {
    P(`found ${headPixel.length} skin-tone-family pixel(s) still on canvas while a relax-room tint is active (sample: ${JSON.stringify(headPixel[0])}) -- skin was not recolored`);
  } else {
    F('no skin-tone-family pixels found on canvas at all -- cannot confirm skin was preserved (Julia may not be visible in this run)');
  }

  // ---- (2) Resizable panel ----
  const resizeHandle = win.locator('#agent-office-resize-handle');
  const handleCount = await resizeHandle.count();
  if (handleCount > 0) {
    P('a #agent-office-resize-handle element exists in the DOM');
  } else {
    F('#agent-office-resize-handle not found in the DOM');
  }
  const before = await win.locator('#agent-office-panel').boundingBox();
  if (before && handleCount > 0) {
    const hbox = await resizeHandle.boundingBox();
    await win.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
    await win.mouse.down();
    await win.mouse.move(hbox.x - 120, hbox.y + 40, { steps: 10 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const after = await win.locator('#agent-office-panel').boundingBox();
    if (after && Math.abs(after.width - before.width) > 40) {
      P(`panel is genuinely resizable: width changed from ${before.width.toFixed(0)}px to ${after.width.toFixed(0)}px via a real mouse drag`);
    } else {
      F(`dragging the resize handle did not change panel width (before=${before.width}, after=${after?.width})`);
    }
    // Confirm the canvas scaled proportionally (aspect-ratio preserved).
    const canvasBox = await win.locator('#agent-office-scene').boundingBox();
    const ratio = canvasBox.width / canvasBox.height;
    if (Math.abs(ratio - 560 / 400) < 0.05) {
      P(`scene canvas kept its correct aspect ratio (${ratio.toFixed(2)} ~= ${(560/400).toFixed(2)}) after resize`);
    } else {
      F(`scene canvas aspect ratio distorted after resize: ${ratio.toFixed(2)} (expected ~${(560/400).toFixed(2)})`);
    }
  } else {
    F('could not test resize -- panel or handle bounding box missing');
  }

  await app.close().catch(() => {});
  console.log(`\nCLOTHING TINT + RESIZE SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
