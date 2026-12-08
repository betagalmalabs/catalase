import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Where Catalase is installed on this machine.
 *
 * WHY THIS IS RESOLVED RATHER THAN HARDCODED: the NSIS installer picks its location from how
 * it is run. Run interactively with elevation it lands in `C:\Program Files\Catalase`, which
 * is where 0.0.1 through 1.0.0 were assessed; run silently (`/S`) without elevation -- which
 * is how CI and `scripts/Install-Catalase.ps1` run it -- it installs per-user under
 * `%LOCALAPPDATA%\Programs\catalase` instead. 1.0.2 was installed that way, and every path in
 * this suite pointing at Program Files silently stopped resolving.
 *
 * A wrong path here doesn't fail cleanly: Playwright reports "executable doesn't exist" for
 * every launch, and the backend helpers quietly do nothing, so set CATALASE_EXE explicitly to
 * test a build somewhere else rather than editing this list.
 */
const CANDIDATE_ROOTS = [
  path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'catalase'),
  'C:\\Program Files\\Catalase',
  path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Catalase'),
];

function resolveInstallRoot(): string {
  const override = process.env.CATALASE_EXE;
  if (override) return path.dirname(override);

  for (const root of CANDIDATE_ROOTS) {
    if (fs.existsSync(path.join(root, 'Catalase.exe'))) return root;
  }
  // Nothing found: return the first candidate so error messages name a real path.
  return CANDIDATE_ROOTS[0];
}

export const INSTALL_ROOT = resolveInstallRoot();

export const CATALASE_EXE = process.env.CATALASE_EXE ?? path.join(INSTALL_ROOT, 'Catalase.exe');

/** Forward slashes: these get embedded in PowerShell command strings. */
export const BACKEND_EXE = path
  .join(INSTALL_ROOT, 'resources', 'ai-backend', 'ai-backend.exe')
  .replace(/\\/g, '/');

export function installedVersion(): string | null {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-Item '${CATALASE_EXE.replace(/'/g, "''")}').VersionInfo.ProductVersion`],
      { encoding: 'utf-8' }
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}
