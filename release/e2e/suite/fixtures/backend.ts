import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Helpers for driving the ai-backend process directly.
 *
 * Extracted from backend-lifecycle.spec.ts once a second spec (vcm-snapshot) needed the
 * same control: several 0.1.0 behaviours differ depending on whether the app STARTED the
 * backend or merely reused one, so a test that cares about shutdown has to set that up
 * deliberately instead of inheriting whatever the previous test left behind.
 *
 * Forward slashes in the path on purpose. The backslash form of this constant silently
 * corrupted itself in global-setup.ts: in a quoted TS string, 'C:\Program Files\...' reads
 * the characters after each backslash as escapes, and the path became 'C:Program Files...'.
 * Windows accepts forward slashes everywhere here, so this form cannot fail that way.
 */
export { BACKEND_EXE } from './install-paths';
import { BACKEND_EXE } from './install-paths';
export const BACKEND_HEALTH_URL = 'http://127.0.0.1:7432/health';

/**
 * PIDs of every ai-backend.exe process.
 *
 * NOTE: the bundled backend is a PyInstaller one-file build, so ONE backend is TWO
 * processes with this image name — the bootloader parent and the real server child it
 * unpacks and launches. Compare PID sets rather than counting: "how many ai-backend.exe
 * processes exist" is not the same question as "how many backends are running".
 */
export function backendPids(): string[] {
  const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ai-backend.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf-8',
  });
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('"ai-backend.exe"'))
    .map((l) => l.split('","')[1])
    .sort();
}

export function killAllBackends(): void {
  try {
    execFileSync('taskkill', ['/IM', 'ai-backend.exe', '/F'], { stdio: 'ignore' });
  } catch {
    // Nothing matched — already clean.
  }
}

/** Starts a detached backend the way a crashed previous session would leave one behind. */
export function startOrphanBackend(): void {
  execFileSync('powershell', [
    '-NoProfile',
    '-Command',
    `Start-Process -FilePath '${BACKEND_EXE}' -WindowStyle Hidden`,
  ]);
}

/**
 * 75s, not 40s: a cold backend start is 24-26s on this machine (measured on 1.0.0 and again
 * on 1.0.2), and a port still being released by the previous backend pushes the next start
 * past 40s often enough to fail a precondition for reasons unrelated to the test.
 */
export async function waitForBackendHealthy(timeoutMs = 75_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const code = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `try { (Invoke-WebRequest -Uri '${BACKEND_HEALTH_URL}' -TimeoutSec 2 -UseBasicParsing).StatusCode } catch { 0 }`,
        ],
        { encoding: 'utf-8' }
      ).trim();
      if (code === '200') return true;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/**
 * Directories the backend's PyInstaller bootloader unpacks itself into.
 *
 * SIZE, AND WHY IT MATTERS MORE THAN IT DID: these were ~150-216MB each through 1.0.22.
 * 1.0.26 bundles PyTorch, pandas and openpyxl into the backend, taking `ai-backend.exe`
 * from 149MB to 403MB (1.0.27 reverts it to 149MB, extracting ~266MB per launch) — so on
 * 1.0.26 each stranded directory was ~900MB, and the disk-filling
 * failure mode below reaches a given amount of free space in well under half the runs it
 * used to. The leak guard is unchanged; only the blast radius grew.
 * The bootloader removes its own directory only when it exits cleanly, so what this
 * returns is the observable signal for the disk-filling leak guarded in
 * backend-lifecycle.spec.ts.
 */
/**
 * Every directory the bundled backend might unpack itself into.
 *
 * As of the 2026-10-24 15:51 build the backend is spawned with TEMP/TMP pointing at
 * `<userData>/backend-tmp`, so that every `_MEI*` directory in there is provably its own
 * and the cleanup needs no marker heuristic (see tests/backend-lifecycle.spec.ts). Earlier
 * builds extracted into the shared %TEMP%, and the app still sweeps that for leftovers, so
 * BOTH roots have to be watched.
 *
 * This mattered immediately: `meiDirs()` looked only at os.tmpdir(), so the moment the
 * backend moved, "every launch re-extracts the backend payload" failed -- not because the
 * behaviour changed but because the helper was looking in the wrong place. A product fix
 * that relocates an artifact silently invalidates every test that hardcoded where to find
 * it.
 */
export function meiRoots(): string[] {
  const roots = [os.tmpdir()];
  // Mirrors main/aiBackend.js's privateTempDir(): app.getPath('userData') is
  // %APPDATA%/<name> on Windows, and package.json's name is catalase-desktop.
  const appData = process.env.APPDATA;
  if (appData) roots.push(path.join(appData, 'catalase-desktop', 'backend-tmp'));
  return roots;
}

/**
 * ABSOLUTE paths of every `_MEI*` directory across those roots.
 *
 * Absolute rather than bare names so a caller cannot re-join the wrong root, and so a
 * set difference stays correct when the same name exists under both.
 */
export function meiDirs(): string[] {
  const found: string[] = [];
  for (const root of meiRoots()) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue; // root does not exist (no private dir yet, say)
    }
    for (const name of names) {
      if (!name.startsWith('_MEI')) continue;
      const full = path.join(root, name);
      try {
        if (fs.statSync(full).isDirectory()) found.push(full);
      } catch {
        // vanished mid-scan, which is exactly the cleanup being asserted
      }
    }
  }
  return found.sort();
}

/**
 * The ai-backend auth token, as of 0.0.1-alpha.
 *
 * The backend now rejects every route but /health with 401 unless the request carries
 * `X-Catalase-Token`. main/backendToken.js keeps a per-spawn random token in memory and
 * falls back to this file when it adopted a backend it did not spawn; measured on this
 * build, the backend rewrites the file at startup in all three cases (app-spawned,
 * orphan-started, orphan-adopted), so the file is the token the live backend accepts.
 *
 * Returns null when there is no token file, so callers can still behave sensibly against a
 * build that predates the token.
 */
export function backendToken(): string | null {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.catalase', 'backend-token'), 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * POSTs /shutdown and returns the HTTP status (0 if unreachable).
 *
 * MUST send the auth token. Without it 0.0.1-alpha answers 401, and the damage is not
 * limited to this function returning the wrong number: stopBackendGracefully() below treats
 * anything other than 200 as "the backend will not go" and falls back to killAllBackends().
 * A force-killed PyInstaller bootloader strands its ~250MB extraction directory, so an
 * untokened shutdown turned EVERY graceful stop in this suite into a force-kill and a leak
 * -- the exact failure the comment on stopBackendGracefully() was written about. Measured
 * before this fix: 2151 MB of _MEI directories accumulated across one assessment session.
 */
export function shutdownStatus(): number {
  const token = backendToken();
  const headerArg = token ? ` -Headers @{'X-Catalase-Token'='${token.replace(/'/g, "''")}'}` : '';
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `try { (Invoke-WebRequest -Uri 'http://127.0.0.1:7432/shutdown' -Method POST${headerArg} -TimeoutSec 5 -UseBasicParsing).StatusCode } catch { 0 }`,
      ],
      { encoding: 'utf-8' }
    ).trim();
    return Number(out) || 0;
  } catch {
    return 0;
  }
}

/**
 * Stops the backend the way the APP does: ask it to exit over HTTP, and only force-kill if
 * it will not go.
 *
 * Prefer this to killAllBackends() everywhere except tests that are specifically about a
 * backend dying badly.
 *
 * WHY THIS EXISTS: a force-killed PyInstaller bootloader never deletes its unpacked
 * %TEMP%\_MEI<random> directory, and each one is ~150-216MB. 0.1.0 fixed the APP's version
 * of this leak, but this suite was still calling taskkill between tests, so a full run
 * stranded well over a hundred of them and filled a 650GB disk to 0 bytes free mid-run --
 * the same failure the 0.0.4 assessment hit, except self-inflicted this time. A test suite
 * that fills the machine's disk is a broken test suite, however green it reports.
 */
export async function stopBackendGracefully(): Promise<void> {
  if (backendPids().length === 0) return;

  if (shutdownStatus() === 200) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (backendPids().length === 0) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  // Wedged, or no backend listening on the port -- fall back so a test never hangs on it.
  killAllBackends();
}

/**
 * Starts an orphan backend and does not return until it is actually serving, retrying if
 * it is not.
 *
 * A plain startOrphanBackend() + waitForBackendHealthy() is NOT reliable immediately after
 * a shutdown: port 7432 is not instantly re-bindable once the previous server has let it
 * go, so the replacement can fail to bind and die quietly, leaving the health poll to time
 * out. That surfaced as "precondition: a healthy backend should be up" failing in the warm
 * launch and the VCM reuse tests once this suite switched from taskkill to a graceful stop
 * -- the graceful path releases the port in a way the abrupt one did not.
 *
 * Retries rather than sleeping longer up front, so the common case stays fast.
 */
export async function startHealthyOrphanBackend(attempts = 3): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) killAllBackends();
    // Let the port settle before binding it again.
    await new Promise((r) => setTimeout(r, attempt === 0 ? 1_000 : 3_000));
    startOrphanBackend();
    if (await waitForBackendHealthy(75_000)) return true;
  }
  return false;
}

/**
 * Puts back the shared, pre-started backend that global-setup.ts provides, if a test has
 * taken it away. Cheap when one is already healthy.
 *
 * WHY THIS MATTERS: a spec that stops the backend and leaves nothing running silently
 * switches EVERY later spec onto the cold path, where each launch spawns and then kills
 * its own backend. Measured against 1.0.0 that cost:
 *   - speed: every launch blocks ~15s for the backend, then opens "disconnected" until
 *     startup (~25s idle, longer mid-run) finishes;
 *   - reliability: two VCM contract tests failed four launches in a row waiting for
 *     "connected", with nothing wrong with the endpoint under test;
 *   - disk: most of the ~60 temp dirs a full run stranded. A cold launch that quits while
 *     its backend is still starting always strands one (Findings.md, 1.0.0 bug 1), and
 *     many tests do exactly that.
 * backend-lifecycle.spec.ts stopped the backend after every test and never restored it,
 * so nearly every spec after it alphabetically ran cold.
 *
 * Specs that stop the backend call this in afterAll (or finally) so the next spec starts
 * the way global-setup intended.
 */
export async function ensureSharedBackend(): Promise<void> {
  if (await waitForBackendHealthy(2_000)) return;
  await stopBackendGracefully(); // clear a wedged or half-started one first
  await startHealthyOrphanBackend();
}

/**
 * Waits until the APP reports its backend is usable, using the readiness signal 1.0.24
 * added (`main/backendReadiness.js`, exposed through preload as
 * `window.catalase.backend.getState()`).
 *
 * WHY A SPEC NEEDS THIS AND NOT JUST A VISIBLE UI. The renderer is fully interactive from
 * the first frame, while the backend is still unpacking - that asymmetry is the whole
 * subject of 1.0.24's RCA. So waiting for the toolbar, the model-picker button, or any
 * other element says nothing about whether a `fetch` to 127.0.0.1:7432 will succeed. On
 * 1.0.26 that gap is ~42s wide, and `model-picker-1-0-12.spec.ts` failed inside it with a
 * bare "TypeError: Failed to fetch" after waiting only for its own UI.
 *
 * Prefer this over waiting on the status line when a test is about to call the backend
 * directly: the status line tracks the chat WebSocket, this tracks the backend itself.
 */
export async function waitForBackendReady(
  window: import('@playwright/test').Page,
  timeoutMs = 180_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'unknown';
  while (Date.now() < deadline) {
    last = await window
      .evaluate(async () => {
        const api = (window as unknown as {
          catalase?: { backend?: { getState?: () => Promise<{ state: string }> } };
        }).catalase?.backend?.getState;
        if (!api) return 'no-api';
        return (await api()).state;
      })
      .catch(() => 'unreachable');
    if (last === 'ready') return;
    // 'no-api' means an older build without the readiness channel; fall back to polling
    // the health endpoint from the test process rather than failing outright.
    if (last === 'no-api') {
      if (await waitForBackendHealthy(timeoutMs)) return;
      throw new Error('backend never became healthy, and this build has no readiness API');
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`backend never reported ready within ${timeoutMs}ms (last state: ${last})`);
}
