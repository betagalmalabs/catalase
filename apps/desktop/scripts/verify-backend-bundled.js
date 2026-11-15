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

exports.default = async function verifyBackendBundled(context) {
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
