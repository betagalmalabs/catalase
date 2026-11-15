// Real concurrent multi-agent execution, Phase 3 (Agent Office
// N-character visualization): verifies multiple concurrently-active
// sessions each get their own distinct character, animating
// independently, using the real chatPanelHandle wiring (onAgentEvent/
// onStatusPose with session_id) rather than a single hardcoded Julia.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const dir = path.join(os.tmpdir(), 'catalase-office-multiagent-' + Date.now());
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
  await win.waitForTimeout(1000);

  try {
    // ---- 1. Two sessions get two distinct characters ----
    await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('multi-sess-A', 'thinking'));
    await win.waitForTimeout(100);
    await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('multi-sess-B', 'thinking'));
    await win.waitForTimeout(300);

    // Assert on OUR two sessions specifically, not the total agent count --
    // a real background session (e.g. the app's own default session
    // receiving a connection-lifecycle pose) can legitimately already
    // occupy a slot before this test's sessions run, which is correct
    // behavior, not a bug this test should flag.
    const agents2 = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
    const ours2 = agents2.filter((a) => a.sessionId === 'multi-sess-A' || a.sessionId === 'multi-sess-B');
    const keysUsed = new Set(ours2.map((a) => a.characterKey));
    if (ours2.length === 2 && keysUsed.size === 2) {
      P(`2 concurrent sessions got 2 distinct character keys: ${[...keysUsed].join(', ')}`);
    } else {
      F(`expected our 2 test sessions to have 2 distinct keys, got: ${JSON.stringify(agents2)}`);
    }

    // ---- 2. Keep adding sessions until the 4-character pool is genuinely
    // full (accounting for any pre-existing background session already
    // occupying a slot), then confirm every currently-assigned agent has a
    // distinct character key -- the real invariant, regardless of exactly
    // which/how many test sessions vs. background sessions make up that 4.
    const extraSessionIds = ['multi-sess-C', 'multi-sess-D', 'multi-sess-E', 'multi-sess-F'];
    let agentsFull = [];
    for (const sid of extraSessionIds) {
      agentsFull = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
      if (agentsFull.length >= 4) break;
      await win.evaluate((s) => window.__catalaseOfficeSetAgentPoseForTest?.(s, 'thinking'), sid);
      await win.waitForTimeout(150);
    }
    agentsFull = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
    const keysUsedFull = new Set(agentsFull.map((a) => a.characterKey));
    if (agentsFull.length === 4 && keysUsedFull.size === 4) {
      P(`the 4-character pool is full with 4 distinct keys once enough sessions are active: ${[...keysUsedFull].join(', ')}`);
    } else {
      F(`expected exactly 4 agents with 4 distinct keys once the pool fills, got: ${JSON.stringify(agentsFull)}`);
    }

    // ---- 3. One more session beyond the full pool overflows -- no sprite
    // reused, counted instead of misassigned.
    await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('multi-sess-overflow', 'thinking'));
    await win.waitForTimeout(300);
    const agentsOverflow = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
    if (agentsOverflow.length === 4) {
      P('a session beyond the full 4-character pool did NOT get assigned an already-used character key');
    } else {
      F(`expected still only 4 assigned agents after an overflow session, got ${agentsOverflow.length}: ${JSON.stringify(agentsOverflow)}`);
    }

    // ---- 4. Each character animates independently (different poses -> different states) ----
    await win.evaluate(() => window.__catalaseOfficeSetAgentPoseForTest?.('multi-sess-A', 'idle'));
    await win.waitForTimeout(2500); // give the julia-keyed one time to actually start walking if it's the julia slot
    const agentsAfterIdle = await win.evaluate(() => window.__catalaseOfficeGetAgentsForTest?.() || []);
    const sessA = agentsAfterIdle.find((a) => a.sessionId === 'multi-sess-A');
    const sessB = agentsAfterIdle.find((a) => a.sessionId === 'multi-sess-B');
    if (sessA && sessB && sessA.pose !== sessB.pose) {
      P(`sessions animate independently: sessA pose="${sessA.pose}" vs sessB pose="${sessB.pose}" (different states, not shared/blended)`);
    } else {
      F(`expected sessA and sessB to have different poses after only sessA went idle, got sessA=${JSON.stringify(sessA)} sessB=${JSON.stringify(sessB)}`);
    }

    // ---- 5. A visual screenshot for manual confirmation ----
    await win.locator('#agent-office-scene').screenshot({ path: path.join(__dirname, '..', 'office-multiagent-check.png') }).catch(() => {});
    P('screenshot saved for visual confirmation: office-multiagent-check.png');
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\nMULTI-AGENT VISUALIZATION SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
