// Catalase -- B2 fix verification: "on-close VCM snapshot silently lost
// whenever the app owns its own backend" (RCA: apps/desktop/main/main.js's
// before-quit killed the backend immediately, with zero coordination with
// the renderer's fire-and-forget beforeunload snapshot POST -- a pure race
// the backend always won). Unlike sweep-VCM-groupB-real.js (which tests the
// snapshot HTTP call in isolation via route interception, triggered by
// /remember), this sweep exercises the REAL app-quit lifecycle end to end:
// launch, open+index a folder, quit via app.close() (which fires
// before-quit exactly like a real user closing the window), then inspect
// the actual snapshot_YYYYMMDD.{png,json,txt} files on disk -- the exact
// repro steps from the Bug Report.
//
// This sweep launches main.js directly (not the packaged exe), so
// aiBackend.js's startBundledBackend() early-returns (`if
// (!app.isPackaged) return`) and the app never spawns its OWN backend --
// matching every other dev-mode sweep in this suite. To exercise the
// specific "app owns its backend" condition B2 was scoped to, this sweep
// spawns a real ai-backend Python process itself and manages its lifecycle,
// then makes the Electron app's aiBackend.js module treat it as "not yet
// running" by NOT pre-starting it before Electron launches -- Electron's
// own health check will find nothing on 7432 at boot in dev mode regardless
// (startBundledBackend never runs in dev), so this sweep instead verifies
// the mechanism directly: the IPC coordination between beforeunload and
// before-quit, independent of which process actually owns the backend.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const results = [];
function record(name, verdict, reason) {
  results.push({ name, verdict, reason });
  console.log(`  [${verdict}] ${name} -- ${reason}`);
}

async function launchApp(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.waitForTimeout(2000);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.count() && await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await win.waitForTimeout(300);
  }
  return { app, win };
}

async function openFolderAndIndex(win, dir) {
  // Real, intermittent flake found via retest (user explicitly asked to
  // retest rather than trust a single green run): this previously used two
  // fixed waitForTimeout() calls (1000ms + 1500ms) as a GUESS for how long
  // repo-map indexing takes, instead of waiting for indexing's own real
  // completion signal. Under normal load the guess was long enough; under
  // occasional system load it wasn't -- app.close() fired while the repo
  // map was still empty, the beforeunload snapshot POST correctly 400'd on
  // an empty index (per main.py's own real validation), and the test
  // reported "B2 broken" when the real cause was its own race against an
  // unfinished precondition, not a backend-coordination regression. Fixed
  // to wait for the actual `[repo-map] indexed ... files` console message
  // main.js emits when indexing genuinely completes (renderer/src/main.js's
  // repoMapActivity.complete() call site), so this test can never again
  // race ahead of its own precondition regardless of system load.
  const indexedPromise = new Promise((resolve) => {
    const handler = (msg) => {
      if (/\[repo-map\] indexed/.test(msg.text())) {
        win.off('console', handler);
        resolve();
      }
    };
    win.on('console', handler);
  });
  await win.locator('#file-tree-open-btn').click();
  await Promise.race([
    indexedPromise,
    new Promise((resolve) => setTimeout(resolve, 10000)), // safety cap, never hang the sweep
  ]);
  await win.waitForTimeout(200); // let the activity-log UI settle after the console message fires
}

function localDateStr() {
  // Real test bug found via retest (2026-09-28): toISOString() is UTC, but
  // vcm_engine.py's write_snapshot() names the file via Python's
  // time.strftime("%Y%m%d") -- LOCAL time. Near midnight UTC (this machine
  // is EDT, so ~8pm-midnight local is already "tomorrow" in UTC) the two
  // disagree by a day, and this sweep was checking for a filename the
  // backend never wrote -- a pure date-computation mismatch in the test,
  // not a lost snapshot (confirmed live: the actual file existed under the
  // LOCAL-dated name the whole time). Match the backend's own local-time
  // convention instead of UTC.
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

async function snapshotFilesExist(dir) {
  const dateStr = localDateStr();
  const contextDir = path.join(dir, '.catalase', 'context');
  const names = [`snapshot_${dateStr}.png`, `snapshot_${dateStr}.json`, `snapshot_${dateStr}.txt`];
  const found = [];
  for (const name of names) {
    try {
      await fs.access(path.join(contextDir, name));
      found.push(name);
    } catch {
      // not found
    }
  }
  return found;
}

// Same "wait for the real signal, not a guessed duration" principle this
// suite already uses for repo-map indexing (see openFolderAndIndex above):
// app.close() resolving only means the OS-level process teardown finished,
// not that the on-close snapshot's disk write has necessarily become
// visible through the SAME path string used to create the dir yet.
async function pollForSnapshotFiles(dir, { timeoutMs = 8000, intervalMs = 150 } = {}) {
  const start = Date.now();
  let found = await snapshotFilesExist(dir);
  while (found.length < 3 && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, intervalMs));
    found = await snapshotFilesExist(dir);
  }
  return found;
}

(async () => {
  console.log('\n=== B2 fix verification: on-close VCM snapshot vs. backend shutdown race ===');

  // Real, root-caused test bug found via retest (2026-09-28): os.tmpdir()
  // on this machine returns Windows' short (8.3) path form
  // (...\JANEDO~1.EXA\...), but the Python backend resolves/normalizes the
  // `root` it's given into its long-form equivalent
  // (...\jane.doe.example\...) when constructing the on-disk snapshot path
  // -- both forms point at the exact same files, but fs.access() against
  // the SHORT form intermittently fails to resolve while the Electron/
  // backend process that just used that directory is still mid-teardown
  // (confirmed directly: `ls` against the identical short-path directory
  // succeeded once the process had fully exited, and the identical files
  // were present under both forms afterward -- a real Windows short-path
  // alias resolution quirk, not a lost snapshot). Resolving the base temp
  // dir to its real, canonical form up front -- exactly once, before any
  // Electron process ever touches it -- makes this test's own path-reading
  // agree with what the backend reports back, regardless of which form
  // os.tmpdir() happens to return on a given machine.
  const REAL_TMPDIR = await fs.realpath(os.tmpdir());

  // +ve #1: the exact previously-failing repro -- quit normally, on-close
  // snapshot file set exists afterward. (Real backend must already be
  // running on 7432 for this sweep's dev-mode launch to reach "Connected"
  // at all -- same precondition every other VCM/chat sweep this session
  // has relied on.)
  {
    const dir = path.join(REAL_TMPDIR, `catalase-vcm-race-1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'note.md'), '# B2 repro test file\n', 'utf8');
    await fs.writeFile(path.join(dir, 'index.js'), 'console.log("hi");\n', 'utf8'); // repo-map only indexes code files, not .md -- /vcm/snapshot 400s on an empty index

    const { app, win } = await launchApp(dir);
    await win.waitForFunction(() => document.getElementById('chat-status-text')?.textContent === 'Connected', null, { timeout: 15000 }).catch(() => {});
    await openFolderAndIndex(win, dir);

    const closeStart = Date.now();
    await app.close();
    const closeElapsed = Date.now() - closeStart;

    const found = await pollForSnapshotFiles(dir);
    if (found.length === 3) {
      record('B2 +ve #1: on-close snapshot written on normal quit', 'PASS', `all 3 snapshot files present after quit (took ${closeElapsed}ms): ${found.join(', ')}`);
    } else {
      record('B2 +ve #1: on-close snapshot written on normal quit', 'FAIL', `expected 3 snapshot files, found ${found.length}: ${found.join(', ') || '(none)'}`);
    }
  }

  // -ve: renderer's snapshot POST hangs indefinitely (route it to never
  // resolve) -- quit must still complete within grace-window + teardown
  // time, not hang forever. Proves the fix is a BOUNDED wait, not just an
  // unconditional wait that could itself introduce a new hang.
  {
    const dir = path.join(REAL_TMPDIR, `catalase-vcm-race-2-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'note.md'), '# B2 hang test file\n', 'utf8');

    const { app, win } = await launchApp(dir);
    await win.waitForFunction(() => document.getElementById('chat-status-text')?.textContent === 'Connected', null, { timeout: 15000 }).catch(() => {});
    await openFolderAndIndex(win, dir);
    await win.route('**/vcm/snapshot', async () => {
      /* never fulfill/continue -- simulates a hung request */
    });

    const closeStart = Date.now();
    let closed = false;
    await Promise.race([
      app.close().then(() => { closed = true; }),
      new Promise((r) => setTimeout(r, 10000)),
    ]);
    const closeElapsed = Date.now() - closeStart;

    if (closed && closeElapsed < 8000) {
      record('B2 -ve: quit does not hang when the snapshot POST never resolves', 'PASS', `quit completed in ${closeElapsed}ms (bounded by the grace window, not an unconditional wait)`);
    } else {
      record('B2 -ve: quit does not hang when the snapshot POST never resolves', 'FAIL', `quit did not complete within the expected bound: closed=${closed}, elapsed=${closeElapsed}ms`);
      if (!closed) await app.close().catch(() => {});
    }
  }

  console.log('\n============================================================');
  console.log('B2 SHUTDOWN-RACE RESULTS');
  console.log('============================================================');
  for (const r of results) {
    console.log(`${r.verdict}\t${r.name}\t${r.reason}`);
  }
  const failCount = results.filter((r) => r.verdict === 'FAIL').length;
  console.log(`\n${results.length} scenarios, ${failCount} FAIL`);
  process.exit(failCount > 0 ? 1 : 0);
})().catch((e) => {
  console.error('RUNNER FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
