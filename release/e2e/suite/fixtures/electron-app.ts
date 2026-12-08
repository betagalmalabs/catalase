import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { setLastOpenedRoot } from './preferences';
// Resolved at run time, not hardcoded: a silent install lands per-user, an elevated one in
// Program Files (fixtures/install-paths.ts).
import { CATALASE_EXE } from './install-paths';
export { CATALASE_EXE };


export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
}

export interface LaunchOptions {
  /**
   * 1.0.0 reopens the last folder on launch. By default every launch clears it first, so a
   * test starts with no folder unless it passes one (see fixtures/preferences.ts for why).
   * Only tests ABOUT that persistence should set this.
   */
  keepLastOpenedFolder?: boolean;
}

/**
 * Launches the real installed Catalase build (black-box — no source access).
 * Playwright attaches over CDP; this is the same binary an end user runs.
 */
export async function launchCatalase(options: LaunchOptions = {}): Promise<LaunchedApp> {
  if (!options.keepLastOpenedFolder) setLastOpenedRoot(null);
  const app = await electron.launch({ executablePath: CATALASE_EXE });
  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');
  return { app, window };
}

/**
 * Launches Catalase with a workspace folder already open, using the CLI argument 0.1.0
 * added for exactly this purpose (main.js's openWorkspaceFromArgv, whose own comment cites
 * automation harnesses as the motivation).
 *
 * Prefer this over stubOpenFolderDialog() for any test that just needs a folder open
 * rather than being ABOUT the Open Folder dialog. The stub reaches into the main process
 * with app.evaluate() to monkey-patch Electron's dialog module: effective, but grey-box,
 * and it exercises a code path no user has. The CLI argument is a real, supported entry
 * point, so these tests now drive the app the way an "open with" caller does.
 *
 * The app resolves the root before the renderer has necessarily finished loading and
 * re-sends it on did-finish-load, so callers still need to wait for the tree to populate.
 */
export async function launchCatalaseWithFolder(
  folderPath: string,
  options: LaunchOptions = {}
): Promise<LaunchedApp> {
  if (!options.keepLastOpenedFolder) setLastOpenedRoot(null);
  const app = await electron.launch({ executablePath: CATALASE_EXE, args: [folderPath] });
  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');
  return { app, window };
}

export async function closeCatalase(app: ElectronApplication): Promise<void> {
  await app.close();
}

/**
 * Closes the app but refuses to block forever on it, reporting which happened.
 *
 * The 0.0.4 quit hang this was written for is FIXED in 0.1.0: a full suite run against
 * 0.1.0 closed every app cleanly, with no force-kill and no worker-teardown error. It is
 * kept for two reasons:
 *   - tests that are ABOUT the quit path assert on the returned outcome, so the timing and
 *     the 'closed' / 'timed-out' distinction are the thing under test, not a workaround;
 *   - a hang is exactly the shape this defect took once before, so a bounded close keeps a
 *     regression reporting as one clear failure instead of a misattributed test timeout.
 *
 * Anything still running after a timeout is force-killed so the next test starts clean.
 */
export async function closeCatalaseWithin(
  app: ElectronApplication,
  timeoutMs = 30_000
): Promise<{ outcome: 'closed' | 'timed-out'; elapsedMs: number }> {
  const started = Date.now();
  const outcome = await Promise.race([
    app.close().then(() => 'closed' as const),
    new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), timeoutMs)),
  ]);
  const elapsedMs = Date.now() - started;

  if (outcome === 'timed-out') {
    const { execFileSync } = await import('node:child_process');
    const kill = (image: string) => {
      try {
        execFileSync('taskkill', ['/IM', image, '/F', '/T'], { stdio: 'ignore' });
      } catch {
        // Nothing matched — already gone.
      }
    };

    // Kill the app only, and deliberately LEAVE the backend running.
    //
    // Killing the backend too was tried and made things much worse: the next launch then
    // has to spawn its own backend, which (a) blocks window creation for ~20s instead of
    // ~4s and (b) guarantees that launch's quit will hang as well, since the hang only
    // happens when the app has its own backend to stop. That cascade tripled a full CI run
    // from 12 to 34 minutes and started timing out unrelated tests. Leaving a healthy
    // backend up means subsequent launches take reclaimStalePort()'s 'reuse' branch, which
    // is both fast and hang-free.
    //
    // The cost is an orphaned backend and its leaked ~150MB _MEI temp directory — exactly
    // what the app itself leaves behind, so this does not make the machine any dirtier
    // than normal use does. `scripts/Clear-LeakedBackendTemp.ps1` cleans them up.
    kill('Catalase.exe');

    // The abandoned app.close() promise may still be pending, and Playwright awaits its
    // own ElectronApplication cleanup at worker teardown — which then blows through its
    // 60s worker-teardown limit and reports a run-level error even though every test
    // passed. Give it a bounded chance to settle now the processes are gone.
    await Promise.race([
      app.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
  }
  return { outcome, elapsedMs };
}

/**
 * Native "Open Folder" dialogs run outside the web DOM, so Playwright can't click through
 * them directly. Instead, stub Electron's dialog module in the main process (via
 * ElectronApplication.evaluate, which runs code there) to return a fixed path — this works
 * black-box, without needing the app's source.
 */
export async function stubOpenFolderDialog(app: ElectronApplication, folderPath: string): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog;
  }, folderPath);
}
