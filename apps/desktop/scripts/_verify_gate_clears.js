// Focused check: with the backend ALREADY healthy, the startup gate must
// clear quickly and the app must be fully usable. Isolates gate-clearing
// from the slow-start path verified separately in _verify_readiness_gate.js.
const { _electron: electron } = require('playwright');
const path = require('node:path');

const APP_DIR = path.join(__dirname, '..');
let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(APP_DIR, 'main', 'main.js')],
    cwd: APP_DIR,
    env,
  });
  const win = await app.firstWindow();

  try {
    // Readiness must arrive and the gate must clear on its own.
    const cleared = await win.locator('#startup-gate')
      .waitFor({ state: 'hidden', timeout: 20000 })
      .then(() => true).catch(() => false);
    if (cleared) P('startup gate clears automatically when the backend is already healthy');
    else F('startup gate did not clear within 20s against a healthy backend');

    const st = await win.evaluate(() => window.catalase.backend.getState());
    if (st && st.state === 'ready') P(`renderer sees backend state = ready (reason: ${st.reason})`);
    else F(`renderer backend state is ${st && st.state} (expected ready)`);

    // The app must be genuinely usable, not just visually uncovered.
    await win.waitForTimeout(3000);
    // The visible control is a button-driven popover; the real list lives in
    // the hidden native <select class="model-picker-select-native">.
    // Assert the LOCAL (Ollama) models are present -- those are the ones that
    // only appear if GET /ollama/models genuinely succeeded, as opposed to
    // the hardcoded cloud seeds which render regardless.
    const opts = await win.evaluate(() =>
      [...document.querySelectorAll('.model-picker-select-native option')].map((o) => o.value)
    );
    const localModels = opts.filter((v) => !v.includes('/') && !v.startsWith('claude-code-cli:'));
    if (localModels.length > 0) P(`real Ollama models loaded from the backend: ${localModels.join(', ')}`);
    else F(`no backend-sourced models present (only seeds): ${opts.join(', ')}`);

    const chatStatus = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '');
    if (!/gone quiet/i.test(chatStatus)) P(`chat never showed the restart lie (status: "${chatStatus.trim()}")`);
    else F(`chat wrongly told the user to restart: "${chatStatus.trim()}"`);
  } catch (e) {
    F('exception: ' + e.message);
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\n=== gate clears: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})();
