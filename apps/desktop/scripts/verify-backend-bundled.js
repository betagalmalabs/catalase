// electron-builder afterPack hook: fail the build when the AI backend did not
// make it into the package.
//
// extraResources silently copies nothing when its source file is missing, so a
// desktop build that ran while packages/ai-backend/dist was empty (for example
// while a PyInstaller build was still replacing it) produced a perfectly
// "successful" installer with no backend inside -- about 80 MB instead of
// ~215 MB, and an app that starts but can never connect.
const fs = require('node:fs');
const path = require('node:path');

const MIN_BYTES = 50 * 1024 * 1024; // the frozen backend is ~140 MB; anything near zero is a partial file

function backendPath(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  if (electronPlatformName === 'win32') return path.join(appOutDir, 'resources', 'ai-backend', 'ai-backend.exe');
  if (electronPlatformName === 'darwin') {
    const app = `${packager.appInfo.productFilename}.app`;
    return path.join(appOutDir, app, 'Contents', 'Resources', 'ai-backend', 'ai-backend');
  }
  return path.join(appOutDir, 'resources', 'ai-backend', 'ai-backend');
}

// node-pty starts every terminal through a small helper program (spawn-helper). The npm
// package ships it without the execute bit on some versions, and then every terminal fails
// on macOS with "posix_spawnp failed". Make it executable, and fail the build if that cannot be done.
function ensureSpawnHelperExecutable(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = `${context.packager.appInfo.productFilename}.app`;
  const prebuilds = path.join(context.appOutDir, app, 'Contents', 'Resources', 'app.asar.unpacked',
    'node_modules', 'node-pty', 'prebuilds');
  let found = 0;
  for (const dir of fs.existsSync(prebuilds) ? fs.readdirSync(prebuilds) : []) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    if (!fs.existsSync(helper)) continue;
    fs.chmodSync(helper, 0o755);
    found += 1;
  }
  if (!found) {
    throw new Error(`node-pty's spawn-helper is missing from the package (${prebuilds}). Terminals would not start.`);
  }
}

exports.default = async function verifyBackendBundled(context) {
  ensureSpawnHelperExecutable(context);
  const target = backendPath(context);
  let size = 0;
  try { size = fs.statSync(target).size; } catch { /* missing */ }
  if (size < MIN_BYTES) {
    throw new Error(
      `The AI backend is missing from the package (${target}, ${size} bytes).\n` +
      'Build it first and wait for it to finish (release/backend-*.ps1|sh -> packages/ai-backend/dist[-linux|-mac]), ' +
      'then run the desktop build again. Not running both at once: the backend build empties dist/ first.'
    );
  }
};
