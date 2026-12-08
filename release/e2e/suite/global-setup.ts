import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { backupPreferences } from './fixtures/preferences';
import { BACKEND_EXE } from './fixtures/install-paths';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, 'fixtures/sample-project');

function git(args: string[]): void {
  execFileSync('git', args, { cwd: FIXTURE_FOLDER, stdio: 'ignore' });
}

/**
 * fixtures/sample-project needs to be a real git repo for the Source Control tests
 * (tests/workspace.spec.ts). It's gitignored in this project's own repo rather than
 * committed as a nested checkout - git treats a directory containing its own .git as a
 * submodule boundary, which breaks (dangling gitlink, no .gitmodules) on a fresh clone/CI
 * checkout with no extra setup. This recreates it idempotently instead, so it works the
 * same on a dev machine or a brand new CI runner.
 */
// Forward slashes deliberately: Windows accepts them, and the backslash form of this
// path silently corrupted itself here. In a normal quoted TS string 'C:\Program...',
// the sequences after each backslash are read as escapes, so the constant became
// 'C:Program FilesCatalase...' and Start-Process failed with "cannot find the file".
// The failure was invisible for a long time because ensureBackendRunning() only
// reaches Start-Process when no backend is already up, and a previous run almost
// always left one running -- so the broken branch was rarely taken.

function backendIsHealthy(): boolean {
  try {
    const code = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "try { (Invoke-WebRequest -Uri 'http://127.0.0.1:7432/health' -TimeoutSec 2 -UseBasicParsing).StatusCode } catch { 0 }",
      ],
      { encoding: 'utf-8' }
    ).trim();
    return code === '200';
  } catch {
    return false;
  }
}

/**
 * Makes sure a healthy ai-backend is already serving 127.0.0.1:7432 before any test
 * launches the app.
 *
 * WHY THIS EXISTS (0.0.4) AND WHY IT STILL DOES (0.1.0)
 *
 * In 0.0.4 this was damage control for the quit hang: an app that had spawned its own
 * backend hung forever on close, so pinning every launch to the fast "reuse" branch was
 * the only way to get a stable run. 0.1.0 fixed that hang outright (aiBackend.js now asks
 * the backend to exit over HTTP and escalates to a tree kill), and a full run against
 * 0.1.0 with NO backend pre-started completed with zero force-kills and zero worker
 * teardown errors. So this is no longer load-bearing for correctness -- it is now only a
 * speed optimisation, worth keeping because it turns a ~20s cold launch into ~4s for
 * every test that does not care which branch it took.
 *
 * IMPORTANT -- WHAT IT NOW HIDES: pre-starting a backend means the app REUSES it and
 * therefore never stops it on quit. That is exactly the condition under which the 0.1.0
 * on-close VCM snapshot regression does NOT reproduce (documents/Findings.md). Any test
 * about app shutdown must therefore manage the backend itself rather than inherit this
 * fast path -- tests/vcm-snapshot.spec.ts and tests/backend-lifecycle.spec.ts both do.
 */
function ensureBackendRunning(): void {
  if (backendIsHealthy()) return;

  try {
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Start-Process -FilePath '${BACKEND_EXE}' -WindowStyle Hidden`,
    ]);
  } catch {
    // If it cannot be started, tests still run — they just take the slow, hang-prone
    // branch. Not worth failing the whole run over.
    return;
  }

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (backendIsHealthy()) return;
    execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 1000']);
  }
}

/**
 * Records which `_MEI*` directories already existed, so global-teardown.ts can delete only
 * the ones THIS run strands and never another PyInstaller app's.
 *
 * Covers BOTH extraction roots, and stores ABSOLUTE paths. As of the 2026-10-24 15:51 build
 * the backend unpacks into `<userData>/backend-tmp` rather than the shared %TEMP%; a sweep
 * that only knew about %TEMP% would stop reclaiming anything the moment the backend moved,
 * silently and without failing.
 */
/**
 * The two places the bundled backend may unpack itself into. Mirrors
 * main/aiBackend.js's privateTempDir() and fixtures/backend.ts's meiRoots().
 */
export function meiRootsForSweep(): string[] {
  const roots = [os.tmpdir()];
  const appData = process.env.APPDATA;
  if (appData) roots.push(path.join(appData, 'catalase-desktop', 'backend-tmp'));
  return roots;
}

function snapshotExistingMeiDirs(): void {
  try {
    const existing = meiRootsForSweep().flatMap((root) => {
      try {
        return fs
          .readdirSync(root)
          .filter((n) => n.startsWith('_MEI'))
          .map((n) => path.join(root, n));
      } catch {
        return [];
      }
    });
    fs.writeFileSync(
      path.join(os.tmpdir(), 'catalase-e2e-mei-baseline.json'),
      JSON.stringify(existing),
      'utf-8'
    );
  } catch {
    // If the baseline cannot be written, teardown does nothing rather than guessing.
  }
}

export default function globalSetup(): void {
  // Before anything launches the app: the suite drives the tester's real userData, so
  // their preferences (including 1.0.0's remembered folder) are put back in teardown.
  backupPreferences();
  snapshotExistingMeiDirs();
  ensureBackendRunning();

  const gitDir = path.join(FIXTURE_FOLDER, '.git');
  if (fs.existsSync(gitDir)) {
    return; // already set up (e.g. re-running locally) - leave it alone
  }

  fs.mkdirSync(FIXTURE_FOLDER, { recursive: true });
  fs.writeFileSync(
    path.join(FIXTURE_FOLDER, 'README.txt'),
    'Sample fixture project for Catalase workspace tests.\n',
    'utf-8'
  );
  fs.writeFileSync(path.join(FIXTURE_FOLDER, '.gitignore'), '.catalase/\n', 'utf-8');

  git(['init', '-q']);
  git(['config', 'user.email', 'test@catalase.local']);
  git(['config', 'user.name', 'Catalase Test']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial fixture commit']);
}
