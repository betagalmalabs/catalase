// Headless smoke test of the real Electron app (npm run test:smoke).
//
// Launches the app the way the Playwright suites do (isolated profile, fixture
// workspace, scripts/lib/harness.js) and checks what must be true of every
// build, with no AI backend, no network and no model:
//
//   FAIL (blocks CI and the release):
//     - the window opens and the renderer mounts its main regions
//     - the preload bridge exists and reports the version in package.json
//     - the page is isolated (no require/process in the renderer)
//     - window.open cannot create a second window
//     - the renderer throws no code errors (TypeError, ReferenceError, ...)
//   WARN (printed, never fails): the fixture file shows in the file tree, and the
//     backend answered /health. CI has no bundled backend and no Ollama.
//
// Needs `npm run build:renderer` first. On Linux without a display, run it under
// xvfb-run (CI on Linux also needs --no-sandbox, which the harness adds).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { launchApp, makeWorkspace } = require('./lib/harness');
const pkg = require('../package.json');
const { channelOf } = require('../main/releaseChannel.js');

const WATCHDOG_MS = 180000;
const INDEX = path.join(__dirname, '..', 'renderer', 'dist', 'index.html');
// Regions index.html declares; if the renderer bundle fails to mount, they are empty or missing.
const REGIONS = ['#global-toolbar', '#left-sidebar', '#file-tree-sidebar', '#main-column', '#editor', '#terminal-panel', '#chat-sidebar'];
// Errors a missing backend or network produces in a healthy app.
const ENVIRONMENTAL = /Failed to fetch|NetworkError|WebSocket|ECONNREFUSED|ERR_CONNECTION|backend/i;
const CODE_ERROR = /^(TypeError|ReferenceError|SyntaxError|RangeError)\b/;

let failed = 0;
const pass = (id, msg) => console.log(`PASS ${id}: ${msg}`);
const fail = (id, msg) => { failed += 1; console.error(`FAIL ${id}: ${msg}`); };
const warn = (id, msg) => console.warn(`WARN ${id}: ${msg}`);

async function check(id, label, fn) {
  try {
    const detail = await fn();
    pass(id, detail ? `${label} (${detail})` : label);
  } catch (err) {
    fail(id, `${label}: ${err && err.message ? err.message : err}`);
  }
}

async function main() {
  if (!fs.existsSync(INDEX)) {
    fail('S0', `${path.relative(process.cwd(), INDEX)} is missing; run npm run build:renderer first`);
    return;
  }

  const workspaceRoot = makeWorkspace('catalase-smoke');
  const pageErrors = [];
  const app = await launchApp({ workspaceRoot });
  try {
    const page = await app.firstWindow();
    page.on('pageerror', (e) => pageErrors.push(String((e && e.stack) || e)));

    await check('S1', 'the renderer mounts', async () => {
      await page.waitForSelector('#editor', { state: 'attached', timeout: 45000 });
      const missing = await page.evaluate((sel) => sel.filter((s) => !document.querySelector(s)), REGIONS);
      if (missing.length) throw new Error(`missing regions: ${missing.join(', ')}`);
      return `${REGIONS.length} regions`;
    });

    await check('S2', 'the preload bridge reports this build', async () => {
      const info = await page.evaluate(() => (window.catalase && typeof window.catalase.getAppInfo === 'function' ? window.catalase.getAppInfo() : null));
      if (!info) throw new Error('window.catalase.getAppInfo is not exposed');
      if (info.label !== pkg.releaseLabel) throw new Error(`label ${info.label}, package.json says ${pkg.releaseLabel}`);
      // The harness starts main/main.js, and Electron then finds no package.json beside it, so
      // app.getVersion() (and the channel derived from it) is Electron's own version, not this
      // build's. Only check them when the app did read its package.json; the packaged installer
      // is checked for its exact version by the E2E install step.
      const fromPackageJson = info.version !== info.electron;
      if (fromPackageJson) {
        if (info.version !== pkg.version) throw new Error(`version ${info.version}, package.json says ${pkg.version}`);
        if (info.channel !== channelOf(pkg.version)) throw new Error(`channel ${info.channel}, expected ${channelOf(pkg.version)}`);
      }
      return `${info.label}, ${info.channel}, electron ${info.electron}`;
    });

    await check('S3', 'the renderer is isolated from Node', async () => {
      const leaks = await page.evaluate(() => ['require', 'process', 'module', 'Buffer'].filter((n) => typeof window[n] !== 'undefined'));
      if (leaks.length) throw new Error(`renderer can see: ${leaks.join(', ')}`);
    });

    await check('S4', 'window.open cannot create a second window', async () => {
      const opened = await page.evaluate(() => window.open('about:blank') !== null);
      await page.waitForTimeout(500);
      const count = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      if (opened || count !== 1) throw new Error(`window.open returned a window or the app now has ${count} windows`);
    });

    // Soft: the tree fills when main pushes the workspace root after load.
    const treeOk = await page.waitForFunction(
      () => (document.querySelector('#file-tree-sidebar')?.textContent || '').includes('hello.js'),
      null,
      { timeout: 20000 },
    ).then(() => true, () => false);
    if (treeOk) pass('S5', 'the fixture folder is listed in the file tree');
    else warn('S5', 'hello.js did not appear in the file tree within 20 s');

    try {
      const r = await fetch('http://127.0.0.1:7432/health', { signal: AbortSignal.timeout(3000) });
      pass('S6', `backend answered /health (${r.status})`);
    } catch {
      warn('S6', 'no AI backend reachable (expected in CI: it is not bundled here)');
    }

    // Let startup settle, then judge the renderer's error log.
    await page.waitForTimeout(3000);
    const codeErrors = pageErrors.filter((e) => CODE_ERROR.test(e) && !ENVIRONMENTAL.test(e));
    const other = pageErrors.length - codeErrors.length;
    if (codeErrors.length) fail('S7', `the renderer threw ${codeErrors.length} code error(s):\n  ${codeErrors.slice(0, 3).join('\n  ')}`);
    else pass('S7', `no renderer code errors${other ? ` (${other} environmental error(s) ignored)` : ''}`);
  } finally {
    await Promise.race([app.close().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
  }
}

const watchdog = setTimeout(() => {
  console.error(`FAIL watchdog: the smoke test did not finish in ${WATCHDOG_MS / 1000} s`);
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref();

main()
  .catch((err) => fail('S-launch', err && err.stack ? err.stack : String(err)))
  .finally(() => {
    console.log(failed ? `\nSmoke test FAILED (${failed} failing check${failed === 1 ? '' : 's'})` : '\nSmoke test passed');
    process.exit(failed ? 1 : 0);
  });
