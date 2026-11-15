// Verifies non-Julia agent characters (worker1/worker2/boss slots) animate
// a real slide-in/out transition instead of an instant appear/disappear --
// fixed after user feedback ("new characters are really not doing
// anything"). Updated for Phase 3 (real concurrent multi-agent
// visualization): these slots are now driven by real session assignment
// (window.__catalaseOfficeSetAgentPoseForTest, a Playwright-only hook that
// calls the same setAgentPose() a live agent event would), not a
// standalone decorative simulation -- the underlying slide animation is
// unchanged, only how a character gets assigned to worker1 changed.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-office-slide-' + Date.now());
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

  // CHARACTER_POOL assigns 'julia' first, so a session must already occupy
  // that slot before a second session lands on 'worker1' -- occupy it with
  // a throwaway session, then assign+flip a second session to land on
  // worker1 and force it away-then-back to exercise the slide.
  await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('filler-session', 'thinking'));
  await win.waitForTimeout(200);
  await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('worker1-target-session', 'thinking'));
  await win.waitForTimeout(200);
  const agents = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
  const worker1Session = agents.find((a) => a.characterKey === 'worker1')?.sessionId;
  if (!worker1Session) {
    console.log('  agents at assignment time:', JSON.stringify(agents));
    F('no session landed on the worker1 character slot -- cannot exercise its slide animation');
  } else {
    // Force it away, then back -- either transition exercises the slide.
    await win.evaluate((sid) => window.__catalaseOfficeSetAgentPoseForTest?.(sid, 'idle'), worker1Session);
  }

  // Sample the canvas pixel data at the worker1 desk location across several
  // ticks while forcing rapid state flips, to prove intermediate (partially
  // transparent / partially offset) frames exist -- not just two end states.
  const hashSamples = await win.evaluate(async () => {
    const canvas = document.getElementById('agent-office-scene');
    const ctx = canvas.getContext('2d');
    const samples = [];
    // worker1 draws around x=101,y=35 in scene coords (updated after the
    // Work Room overlap fix moved from a 2x2 grid to a single row -- see
    // WORK_ROOM_COL_X in agentOfficePanel.js); sample a small region there.
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 80));
      const data = ctx.getImageData(95, 28, 45, 45).data;
      let sum = 0;
      for (let j = 0; j < data.length; j += 4) sum += data[j] + data[j + 1] + data[j + 2] + data[j + 3];
      samples.push(sum);
    }
    return samples;
  });

  const distinctValues = new Set(hashSamples).size;
  console.log('  pixel-sum samples over ~1s:', hashSamples.join(', '));
  if (distinctValues >= 4) {
    P(`worker1's desk-area pixel content changed across ${distinctValues}/12 distinct samples in ~1s (real continuous animation, not a single jump)`);
  } else {
    F(`worker1's desk-area pixel content only had ${distinctValues}/12 distinct samples after a forced flip -- looks static or an instant single jump, not a real multi-frame slide animation`);
  }

  await win.locator('#agent-office-scene').screenshot({ path: path.join(__dirname, '..', 'office-slide-check.png') }).catch(() => {});

  await app.close().catch(() => {});
  console.log(`\nDECORATIVE SLIDE SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
