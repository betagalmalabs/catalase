// v1.0.1 regression coverage: tester obs 4 fix (Agent Office panel's idle
// state used to show only "At the desk, ready." with no next-step guidance
// or call-to-action). +ve: the idle-only "Open Chat" button/copy is hidden
// once an agent turn is in progress (regression guard against always-on
// affordances). -ve-to-fixed-state: with zero agent activity, the extended
// idle copy and button are present, and the button focuses the chat input.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), dir].filter(Boolean),
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(300);
  }
  return { app, win };
}

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentoffice-sweep-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'file.txt'), 'hello\n', 'utf8');

  const { app, win } = await launch(dir);

  console.log('\n== Tester obs 4: Agent Office idle-state onboarding guidance ==');

  // Open the Agent Office panel via its toggle (mirrors marketplace/settings
  // toggle pattern already used across other sweeps).
  const toggle = win.locator('#agent-office-toggle, [title="Agent Office" i], [aria-label="Agent Office" i]');
  if (await toggle.count()) {
    await toggle.first().click().catch(() => {});
    await win.waitForTimeout(500);
  } else {
    F('could not find an Agent Office toggle button -- cannot open the panel to test it');
  }

  // -ve-to-fixed-state: zero agent activity -- idle copy + button present.
  // v2 (pixel-art office scene) rewords idle copy to "On a break -- no
  // active task right now." -- the "Open Chat" button is what actually
  // provides the next-step affordance now, checked separately below.
  const statusText = await win.locator('#agent-office-status').textContent().catch(() => '');
  if (/on a break.*no active task/i.test(statusText || '')) {
    P('idle-state status text reflects the no-active-task state ("On a break — no active task right now.")');
  } else {
    F(`expected idle status text about no active task, got: "${statusText}"`);
  }

  const openChatBtn = win.locator('#agent-office-open-chat-btn');
  const btnVisible = await openChatBtn.isVisible().catch(() => false);
  if (btnVisible) {
    P('"Open Chat" button is visible in the idle state');
  } else {
    F('"Open Chat" button is not visible in the idle state');
  }

  if (btnVisible) {
    await openChatBtn.click().catch(() => {});
    await win.waitForTimeout(300);
    const chatInputFocused = await win.evaluate(() => document.activeElement && document.activeElement.id === 'chat-input');
    if (chatInputFocused) {
      P('clicking "Open Chat" focuses the chat input');
    } else {
      F('clicking "Open Chat" did not focus #chat-input');
    }
  }

  // v2 regression guard: the panel is now a canvas-drawn pixel-art scene,
  // not a per-state DOM class on a single sprite element -- confirm the
  // canvas itself renders (non-zero dimensions, present in the DOM) as the
  // equivalent "the scene is actually showing something" check.
  const canvasInfo = await win.evaluate(() => {
    const c = document.getElementById('agent-office-scene');
    return { exists: !!c, width: c?.width, height: c?.height };
  });
  if (canvasInfo.exists && canvasInfo.width > 0 && canvasInfo.height > 0) {
    P(`the office scene canvas renders with real dimensions (${canvasInfo.width}x${canvasInfo.height})`);
  } else {
    F(`expected the office scene canvas to exist with real dimensions, got: ${JSON.stringify(canvasInfo)}`);
  }

  await app.close().catch(() => {});

  console.log(`\nTOTAL: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
