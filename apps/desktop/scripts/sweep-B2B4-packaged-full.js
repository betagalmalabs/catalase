// Catalase -- Full +ve/-ve regression suite for B2 and B4, run against the
// ACTUAL PACKAGED build (dist/win-unpacked/Catalase.exe), not dev mode --
// the exact thing a real user installs and runs. Requested re-verification
// after the user reported still seeing the old issues (root cause: the
// user's installed app was still the pre-fix 1.0.2 build; the 1.0.3
// installer had been built and tested but never actually installed).
//
// B2 -- on-close VCM snapshot lost to a race with backend shutdown.
// B4 -- terminal false "waiting for input" banner on already-finished output.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const EXE = path.join(__dirname, '..', 'dist', 'win-unpacked', 'Catalase.exe');

const results = [];
function record(name, verdict, reason) {
  results.push({ name, verdict, reason });
  console.log(`  [${verdict}] ${name} -- ${reason}`);
}

// IMPORTANT: Playwright's ElectronApplication.close() and Page.close() are
// hard process-kill/CDP-close paths that do NOT fire the renderer's
// beforeunload event at all (verified directly: a beforeunload listener
// injected via win.evaluate() never ran under either). Only a REAL
// BrowserWindow.close() call in the main process triggers Electron's normal
// close sequence (renderer beforeunload -> window closed -> app before-quit
// once all windows are gone), so every quit-timing test below must close
// the window this way to actually exercise the beforeunload->before-quit
// coordination the B2 fix depends on -- app.close()/win.close() would give
// a false PASS by accident (backend still alive throughout the full grace
// window regardless of whether the IPC signal ever fired) or a false FAIL
// (as first discovered when this suite's "no workspace" case showed a
// full-length quit that was actually a real bug, not a test artifact).
async function closeAppViaRealWindowClose(app) {
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) w.close();
  });
  await app.waitForEvent('close', { timeout: 15000 }).catch(() => {});
}

async function launchApp(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataDir = path.join(os.tmpdir(), `catalase-b2b4-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${userDataDir}`],
    env,
  });
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  await win.waitForTimeout(3000);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.count() && await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await win.waitForTimeout(500);
  }
  await win.waitForFunction(() => document.getElementById('chat-status-text')?.textContent === 'Connected', null, { timeout: 15000 }).catch(() => {});
  return { app, win };
}

async function openFolderAndIndex(win, dir) {
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2500); // repo-map indexing, required for /vcm/snapshot to accept the request
}

async function snapshotFilesExist(dir) {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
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

async function openTerminal(win) {
  // The integrated terminal (.terminal-wrapper) is visible by default in
  // this layout -- confirmed directly (display:flex, hidden=false on
  // launch) -- so there is nothing to toggle. Just wait for xterm to be
  // ready to receive input.
  await win.waitForSelector('.xterm', { timeout: 5000 }).catch(() => {});
  await win.waitForTimeout(500);
}

async function typeInTerminal(win, text) {
  await win.locator('.xterm').first().click({ timeout: 5000 });
  await win.keyboard.type(text, { delay: 20 });
  await win.keyboard.press('Enter');
}

async function terminalHasWaitingBanner(win) {
  return win.evaluate(() => {
    // The real element (terminalPanel.js): a persistent .terminal-prompt-banner
    // div toggled via the `hidden` DOM property, not added/removed from the
    // tree or styled with a class-name-encoded state -- so `hidden` is the
    // only reliable signal, not presence in the DOM or visible-text scraping.
    const el = document.querySelector('.terminal-prompt-banner');
    if (!el) return false;
    return el.hidden ? false : (el.textContent || true);
  });
}

(async () => {
  console.log(`\n=== B2/B4 full +ve/-ve suite against packaged build: ${EXE} ===\n`);

  // ---------------------------------------------------------------
  // B2 +ve #1: exact bug-report repro -- app quits normally, on-close
  // snapshot files exist afterward.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b2-pos1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'note.md'), '# B2 repro test file\n', 'utf8');
    await fs.writeFile(path.join(dir, 'index.js'), 'console.log("hi");\n', 'utf8');

    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);

    const closeStart = Date.now();
    await closeAppViaRealWindowClose(app);
    const closeElapsed = Date.now() - closeStart;
    await new Promise((r) => setTimeout(r, 500));

    const found = await snapshotFilesExist(dir);
    if (found.length === 3) {
      record('B2 +ve #1: on-close snapshot written on normal quit (packaged build)', 'PASS', `all 3 files present after quit (${closeElapsed}ms): ${found.join(', ')}`);
    } else {
      record('B2 +ve #1: on-close snapshot written on normal quit (packaged build)', 'FAIL', `expected 3 files, found ${found.length}: ${found.join(', ') || '(none)'}`);
    }
  }

  // ---------------------------------------------------------------
  // B2 +ve #2: snapshot completes even when it's artificially slowed
  // (near the grace-window boundary) -- quit waits for it rather than
  // killing the backend the instant before-quit fires.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b2-pos2-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'note.md'), '# B2 slow-snapshot test\n', 'utf8');
    await fs.writeFile(path.join(dir, 'index.js'), 'console.log("hi");\n', 'utf8');

    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    // Delay the real request by ~1.5s (well under the 2.5s grace window) by
    // routing through a proxy that waits, then forwards to the real backend.
    await win.route('**/vcm/snapshot', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });

    const closeStart = Date.now();
    await closeAppViaRealWindowClose(app);
    const closeElapsed = Date.now() - closeStart;
    await new Promise((r) => setTimeout(r, 500));

    const found = await snapshotFilesExist(dir);
    if (found.length === 3) {
      record('B2 +ve #2: slow (1.5s) snapshot still completes before quit', 'PASS', `all 3 files present, quit took ${closeElapsed}ms (waited for the slow request instead of killing the backend first)`);
    } else {
      record('B2 +ve #2: slow (1.5s) snapshot still completes before quit', 'FAIL', `expected 3 files, found ${found.length}: ${found.join(', ') || '(none)'}, quit took ${closeElapsed}ms`);
    }
  }

  // ---------------------------------------------------------------
  // B2 -ve: snapshot request hangs forever -- quit must still complete
  // in bounded time (grace window + teardown), not hang indefinitely.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b2-neg1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'note.md'), '# B2 hang test\n', 'utf8');
    await fs.writeFile(path.join(dir, 'index.js'), 'console.log("hi");\n', 'utf8');

    const { app, win } = await launchApp(dir);
    await openFolderAndIndex(win, dir);
    await win.route('**/vcm/snapshot', async () => { /* never fulfill/continue */ });

    const closeStart = Date.now();
    let closed = false;
    await Promise.race([
      closeAppViaRealWindowClose(app).then(() => { closed = true; }),
      new Promise((r) => setTimeout(r, 10000)),
    ]);
    const closeElapsed = Date.now() - closeStart;

    if (closed && closeElapsed < 8000) {
      record('B2 -ve: quit does not hang when the snapshot request never resolves', 'PASS', `quit completed in ${closeElapsed}ms, bounded by the grace window`);
    } else {
      record('B2 -ve: quit does not hang when the snapshot request never resolves', 'FAIL', `closed=${closed}, elapsed=${closeElapsed}ms -- expected a bounded quit`);
      if (!closed) await app.close().catch(() => {});
    }
  }

  // ---------------------------------------------------------------
  // B2 regression: no workspace open at all -- quit must still be fast
  // (the early-return path in takeVcmSnapshotForCurrentWorkspace still
  // signals done immediately, so this must NOT wait out the grace window).
  // ---------------------------------------------------------------
  {
    const { app, win } = await launchApp(null);
    const closeStart = Date.now();
    await closeAppViaRealWindowClose(app);
    const closeElapsed = Date.now() - closeStart;
    if (closeElapsed < 1500) {
      record('B2 regression: quitting with no workspace open is still fast', 'PASS', `quit completed in ${closeElapsed}ms (no artificial grace-window delay when there is nothing to snapshot)`);
    } else {
      record('B2 regression: quitting with no workspace open is still fast', 'FAIL', `quit took ${closeElapsed}ms -- expected near-immediate, since there is no workspace to snapshot`);
    }
  }

  // ---------------------------------------------------------------
  // B4 +ve (repro): the exact Bug Report repro -- a stale "Continue?
  // (y/n)" line immediately followed by the shell's fresh, complete
  // prompt must NOT show the waiting-for-input banner.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b4-pos1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    const { app, win } = await launchApp(dir);
    await openTerminal(win);
    await typeInTerminal(win, 'Write-Output "Continue? (y/n)"; Write-Output "done"');
    await win.waitForTimeout(1500);
    const banner = await terminalHasWaitingBanner(win);
    if (!banner) {
      record('B4 +ve (exact repro): finished output with a question-shaped last line does not show the banner', 'PASS', 'no waiting-for-input banner shown after the command completed');
    } else {
      record('B4 +ve (exact repro): finished output with a question-shaped last line does not show the banner', 'FAIL', `banner still shown: ${JSON.stringify(banner)}`);
    }
    await app.close().catch(() => {});
  }

  // ---------------------------------------------------------------
  // B4 -ve: a genuinely blocked prompt (Read-Host) must still show the
  // banner -- proves the fix didn't just suppress everything.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b4-neg1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    const { app, win } = await launchApp(dir);
    await openTerminal(win);
    // A generic Read-Host label ("Enter your name:") does NOT match any of
    // detectPromptPattern's known shapes (confirmed against the pattern
    // list in promptDetector.js -- there is no generic "label:" pattern,
    // only password/y-n/inquirer/press-any-key/overwrite/continue shapes),
    // so it would never raise the banner regardless of the B4 fix -- that
    // would be a false negative in this test, not evidence of a regression.
    // Use a real Read-Host prompt whose displayed text genuinely matches a
    // known pattern instead, mirroring the existing password_prompt case in
    // test-prompt-detector.js.
    await typeInTerminal(win, 'Read-Host "password for user"');
    await win.waitForTimeout(1500);
    const banner = await terminalHasWaitingBanner(win);
    if (banner) {
      record('B4 -ve: a genuinely blocked prompt (password-shaped Read-Host) still shows the banner', 'PASS', `banner correctly shown: ${JSON.stringify(banner)}`);
    } else {
      record('B4 -ve: a genuinely blocked prompt (password-shaped Read-Host) still shows the banner', 'FAIL', 'expected the banner for a real blocked prompt, but none was shown');
    }
    // Resolve the prompt so the terminal/app can close cleanly.
    await win.keyboard.type('test');
    await win.keyboard.press('Enter');
    await win.waitForTimeout(300);
    await app.close().catch(() => {});
  }

  // ---------------------------------------------------------------
  // B4 regression: ordinary, unambiguous output (no prompt-like text at
  // all) must never show the banner.
  // ---------------------------------------------------------------
  {
    const dir = path.join(os.tmpdir(), `catalase-b4-reg1-${Date.now()}`);
    await fs.mkdir(dir, { recursive: true });
    const { app, win } = await launchApp(dir);
    await openTerminal(win);
    await typeInTerminal(win, 'Write-Output "Build succeeded in 3.2s"');
    await win.waitForTimeout(1500);
    const banner = await terminalHasWaitingBanner(win);
    if (!banner) {
      record('B4 regression: ordinary output never shows the banner', 'PASS', 'no banner for plain, non-prompt-shaped output');
    } else {
      record('B4 regression: ordinary output never shows the banner', 'FAIL', `unexpected banner: ${JSON.stringify(banner)}`);
    }
    await app.close().catch(() => {});
  }

  console.log('\n============================================================');
  console.log('B2/B4 PACKAGED-BUILD FULL SUITE RESULTS');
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
