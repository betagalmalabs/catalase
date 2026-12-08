// Runs a script inside Electron's main process:
//
//   node scripts/run-electron-script.js main/main.js        (npm run dev:electron)
//   node scripts/run-electron-script.js <script> [args...]
//
// The script path is relative to apps/desktop. Exit code is the script's.
//
// Why a wrapper instead of "electron main/main.js" in package.json:
//   - ELECTRON_RUN_AS_NODE leaks in from some terminals (VS Code's, for one)
//     and turns Electron into plain Node, so require('electron') returns a path
//     and the app dies with "app is undefined". It is removed here.
//   - On Linux without a display (CI, SSH) Electron cannot open a window. When
//     xvfb-run is installed it is used; CI also gets --no-sandbox, because a
//     runner's chrome-sandbox helper is not setuid.
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = path.join(__dirname, '..');

function die(message, code = 1) {
  console.error(`[run-electron-script] ${message}`);
  process.exit(code);
}

const [script, ...scriptArgs] = process.argv.slice(2);
if (!script) die('usage: node scripts/run-electron-script.js <script> [args...]', 2);

const target = path.resolve(APP_DIR, script);
if (!fs.existsSync(target)) die(`${script} not found (looked for ${target})`, 2);

let electronPath;
try {
  electronPath = require('electron');
} catch (err) {
  die(`the electron package is not installed (${err.message}). Run npm ci in apps/desktop.`);
}
if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
  die('the electron binary is missing. Run npm ci in apps/desktop (or node node_modules/electron/install.js).');
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronArgs = [];
let command = electronPath;
const args = [];

if (process.platform === 'linux') {
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  if (env.CI) electronArgs.push('--no-sandbox');
  if (!hasDisplay) {
    const probe = spawnSync('xvfb-run', ['--help'], { stdio: 'ignore' });
    if (probe.error) die('no display and xvfb-run is not installed. Install xvfb, or set DISPLAY.');
    command = 'xvfb-run';
    args.push('-a', electronPath);
  }
}
args.push(...electronArgs, target, ...scriptArgs);

const child = spawn(command, args, { cwd: APP_DIR, env, stdio: 'inherit' });
child.on('error', (err) => die(`could not start ${command}: ${err.message}`));
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { child.kill(sig); } catch { /* already gone */ } });
}
child.on('exit', (code, signal) => {
  if (signal) { console.error(`[run-electron-script] ended by ${signal}`); process.exit(1); }
  process.exit(code === null ? 1 : code);
});
