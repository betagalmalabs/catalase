// Shared Playwright harness for the desktop suites.
//
// Every suite launches the real Electron app, so each one needs the same three
// things, and used to copy them by hand:
//
//   1. An ISOLATED profile. Without --user-data-dir the app reads and writes the
//      developer's real catalase-preferences.json, and opening the fixture folder
//      would overwrite their "last opened folder" with a temp directory.
//   2. A fixture workspace passed as a launch argument. The app only opens a
//      folder from argv or the remembered last folder, so a clean profile has no
//      workspace and agent mode answers "Agent mode requires an open workspace".
//   3. Cleanup of both directories, however the suite ends (including the
//      process.exit() calls the suites finish with).
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const MAIN = path.join(__dirname, '..', '..', 'main', 'main.js');
const APP_DIR = path.join(__dirname, '..', '..');

// Local models the suites may drive, cheapest first. Passed into page.evaluate().
const MODEL_PREFS = ['qwen2.5-coder', 'gemma4'];
const MODEL_PREFS_LABEL = MODEL_PREFS.join(' or ');

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// Fixture workspace with a few tiny files. Removed on exit.
function makeWorkspace(prefix, files = ['hello.js']) {
  const dir = makeDir(prefix);
  for (const f of files) fs.writeFileSync(path.join(dir, f), `// ${f}\n`, 'utf-8');
  trackForCleanup(dir);
  return dir;
}

const toRemove = new Set();
function trackForCleanup(dir) {
  toRemove.add(dir);
}
process.on('exit', () => {
  for (const d of toRemove) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// Launch the app with its own throwaway profile. workspaceRoot is optional.
async function launchApp({ workspaceRoot } = {}) {
  // The previous suite's backend may still be shutting down on port 7432; a new app
  // would then attach to the dying one ("backend gone quiet"). Wait for the port.
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    try { await fetch('http://127.0.0.1:7432/health', { signal: AbortSignal.timeout(1000) }); } catch { break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  const userDataDir = makeDir('catalase-userdata');
  trackForCleanup(userDataDir);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [`--user-data-dir=${userDataDir}`, MAIN];
  // A Linux CI runner's chrome-sandbox helper is not setuid, so Electron aborts without this.
  if (process.platform === 'linux' && process.env.CI) args.unshift('--no-sandbox');
  if (workspaceRoot) args.push(workspaceRoot);
  return electron.launch({ executablePath: require('electron'), args, cwd: APP_DIR, env });
}

// A fresh profile cold-starts the AI backend, which takes longer than the warm
// profile the suites used to run against, so a fixed sleep is not enough.
// Waits until the chat socket reports Connected and the model list is filled.
// The backend reports tiers (core -> settings -> full). Injection and agent turns
// need the full tier, which a cold profile reaches well after the socket connects.
async function backendFullyReady() {
  try {
    const r = await fetch('http://127.0.0.1:7432/health', { signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    return !j.tiers || j.tiers.full === 'ready';
  } catch { return false; }
}

async function waitForBackend(window, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await window.evaluate(() => {
      const status = document.querySelector('#chat-status-text')?.textContent || '';
      const sel = document.querySelector('#model-selector');
      return /connected/i.test(status) && !!sel && sel.options.length > 0;
    }).catch(() => false);
    if (ready && (await backendFullyReady())) return true;
    await window.waitForTimeout(500);
  }
  return false;
}

// The model list is filled from Ollama after the socket connects, so a suite that
// needs a particular model has to wait for its row rather than assume it is there.
async function waitForModel(window, keys, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await window.evaluate((ks) => {
      const sel = document.querySelector('#model-selector');
      return !!sel && Array.from(sel.options).some((o) => ks.some((k) => (o.dataset.modelId || o.value || '').includes(k)));
    }, keys).catch(() => false);
    if (found) return true;
    await window.waitForTimeout(500);
  }
  return false;
}

module.exports = { launchApp, makeWorkspace, waitForBackend, waitForModel, MODEL_PREFS, MODEL_PREFS_LABEL };
