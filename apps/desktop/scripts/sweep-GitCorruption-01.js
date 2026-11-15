// Sweep: "Git — corruption" area (30 scenarios, #658-#687).
// Three features x 10 filepath boundary-condition variants each:
//   658-667: index.lock left behind by a crashed process on next launch
//   668-677: Corrupted .git directory
//   678-687: Bare repo / worktree pointing elsewhere
//
// The app's only "open a repo" entry point is Open Folder -> workspace root
// -> git:getChanges (git status --porcelain) via gitPanel.js. There is no
// separate "clone"/"open repo at path" control distinct from Open Folder, so
// each filepath-boundary scenario is tested by pointing Open Folder's stubbed
// dialog at a workspace root exhibiting that corruption/path condition.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');

const git = (args, cwd) => new Promise((res, rej) => {
  execFile('git', args, { cwd }, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; return rej(err); }
    res({ stdout, stderr });
  });
});
const gitAllowFail = (args, cwd) => git(args, cwd).catch((e) => ({ error: e, stdout: e.stdout, stderr: e.stderr }));

const RUN_ID = Date.now();
const BASE = path.join(os.tmpdir(), `catalase-gitcorruption-${RUN_ID}`);

async function makeCleanRepo(subdir) {
  const dir = path.join(BASE, subdir);
  await fs.mkdir(dir, { recursive: true });
  await git(['init'], dir);
  await git(['config', 'user.email', 'test@test.local'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await fs.writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
  await git(['add', '-A'], dir);
  await git(['commit', '-m', 'base'], dir);
  return dir;
}

async function launchApp(openDialogPaths) {
  // openDialogPaths: array; each call to dialog.showOpenDialog pops the next one.
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const queue = [...openDialogPaths];
  await app.evaluate(({ dialog }, initialQueue) => {
    const q = [...initialQueue];
    dialog.showOpenDialog = async () => {
      const p = q.shift();
      if (!p) return { canceled: true, filePaths: [] };
      return { canceled: false, filePaths: [p] };
    };
  }, queue);
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept());
  await win.waitForTimeout(2000);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  return { app, win };
}

async function openFolderAndCapture(win, expectDialog = true) {
  let crashed = false;
  win.once('crash', () => { crashed = true; });
  let clickErr = null;
  try {
    await win.locator('#file-tree-open-btn').click();
    await win.waitForTimeout(1800);
  } catch (e) { clickErr = e.message; }
  const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
  const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
  const bodyHasContent = await win.evaluate(() => document.body && document.body.innerHTML.length > 0).catch(() => false);
  return { crashed, clickErr, statusMsg, appAlive, bodyHasContent };
}

(async () => {
  const results = {};
  await fs.mkdir(BASE, { recursive: true });
  console.log('Base scratch dir:', BASE);

  // ============================================================
  // FEATURE 1 (#658-667): index.lock left behind by a crashed process
  // ============================================================
  console.log('\n=== Feature 1: stale index.lock (#658-667) ===');

  // #658 path that does not exist (repo itself doesn't exist)
  {
    const dir = path.join(BASE, 'lock-nonexistent-repo');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#658', r);
    results[658] = r;
    await app.close().catch(() => {});
  }

  // #659 path with insufficient permissions: repo whose .git/index.lock exists
  // but the .git dir itself is made read-only (simulates perms issue around the lock).
  {
    const dir = await makeCleanRepo('lock-noperm');
    await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
    const gitDir = path.join(dir, '.git');
    let chmodErr = null;
    try { await fs.chmod(gitDir, 0o444); } catch (e) { chmodErr = e.message; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#659', r, 'chmodErr:', chmodErr);
    results[659] = { ...r, chmodErr };
    await app.close().catch(() => {});
    await fs.chmod(gitDir, 0o755).catch(() => {});
  }

  // #660 path containing spaces
  {
    const dir = await makeCleanRepo('lock spaced dir');
    await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#660', r);
    results[660] = r;
    await app.close().catch(() => {});
  }

  // #661 path containing non-ASCII characters
  {
    const dir = await makeCleanRepo('lock-\u4e2d\u6587-\u0645\u062c\u0644\u062f');
    await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#661', r);
    results[661] = r;
    await app.close().catch(() => {});
  }

  // #662 path at/beyond OS max path length
  {
    // Build the repo at a SHORT path first (git init/commit via child_process
    // itself breaks well before Windows' ~260-char MAX_PATH on deeply nested
    // segments -- ENOTCONN from execFile), then rename/nest the directory on
    // the filesystem (fs.rename tolerates long paths better) to get an
    // actually-long final path without routing git through it.
    const longSeg = 'a'.repeat(80);
    const shortDir = path.join(BASE, 'lock-long-src');
    let setupErr = null;
    let dir = shortDir;
    try {
      await fs.mkdir(shortDir, { recursive: true });
      await git(['init'], shortDir);
      await git(['config', 'user.email', 'test@test.local'], shortDir);
      await git(['config', 'user.name', 'Test'], shortDir);
      await fs.writeFile(path.join(shortDir, 'a.txt'), 'hi\n', 'utf8');
      await git(['add', '-A'], shortDir);
      await git(['commit', '-m', 'base'], shortDir);
      await fs.writeFile(path.join(shortDir, '.git', 'index.lock'), '', 'utf8');
      const nestedParent = path.join(BASE, 'lock-long', longSeg, longSeg);
      await fs.mkdir(nestedParent, { recursive: true });
      dir = path.join(nestedParent, 'repo');
      await fs.rename(shortDir, dir);
    } catch (e) { setupErr = e.message; dir = fsSync.existsSync(shortDir) ? shortDir : BASE; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#662', r, 'setupErr:', setupErr, 'pathLen:', dir.length);
    results[662] = { ...r, setupErr, pathLen: dir.length };
    await app.close().catch(() => {});
  }

  // #663 UNC / network-share path (none available in this environment -> BLOCKED path,
  // but we still probe app behavior against a syntactically UNC-shaped path that doesn't resolve)
  {
    const uncPath = '\\\\nonexistent-host\\share\\repo';
    const { app, win } = await launchApp([uncPath]);
    const r = await openFolderAndCapture(win);
    console.log('#663', r);
    results[663] = r;
    await app.close().catch(() => {});
  }

  // #664 path on a different drive letter
  {
    let altDir = null;
    let driveErr = null;
    // Try to find another existing drive letter besides the temp dir's own.
    const tempDrive = path.parse(BASE).root;
    const candidates = ['C:\\', 'D:\\', 'E:\\'].filter((d) => d.toUpperCase() !== tempDrive.toUpperCase());
    for (const d of candidates) {
      if (fsSync.existsSync(d)) { altDir = d; break; }
    }
    if (altDir) {
      const dir = path.join(altDir, `catalase-gitcorruption-altdrive-${RUN_ID}`);
      try {
        await fs.mkdir(dir, { recursive: true });
        await git(['init'], dir);
        await git(['config', 'user.email', 'test@test.local'], dir);
        await git(['config', 'user.name', 'Test'], dir);
        await fs.writeFile(path.join(dir, 'a.txt'), 'hi\n', 'utf8');
        await git(['add', '-A'], dir);
        await git(['commit', '-m', 'base'], dir);
        await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
        const { app, win } = await launchApp([dir]);
        const r = await openFolderAndCapture(win);
        console.log('#664', r, 'dir:', dir);
        results[664] = r;
        await app.close().catch(() => {});
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      } catch (e) { driveErr = e.message; results[664] = { blocked: true, reason: driveErr }; }
    } else {
      results[664] = { blocked: true, reason: 'No alternate writable drive letter available in this environment.' };
      console.log('#664 BLOCKED: no alternate drive letter available');
    }
  }

  // #665 directory-traversal segments
  {
    const dir = await makeCleanRepo('lock-traversal-base');
    await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
    const traversalPath = path.join(dir, 'sub', '..', '..', path.basename(dir));
    const { app, win } = await launchApp([traversalPath]);
    const r = await openFolderAndCapture(win);
    console.log('#665', r, 'traversalPath:', traversalPath);
    results[665] = r;
    await app.close().catch(() => {});
  }

  // #666 symlink/junction pointing elsewhere
  {
    const realDir = await makeCleanRepo('lock-symlink-target');
    await fs.writeFile(path.join(realDir, '.git', 'index.lock'), '', 'utf8');
    const linkDir = path.join(BASE, 'lock-symlink-link');
    let symlinkErr = null;
    try {
      await fs.symlink(realDir, linkDir, 'junction');
    } catch (e) { symlinkErr = e.message; }
    const target = symlinkErr ? realDir : linkDir;
    const { app, win } = await launchApp([target]);
    const r = await openFolderAndCapture(win);
    console.log('#666', r, 'symlinkErr:', symlinkErr);
    results[666] = { ...r, symlinkErr };
    await app.close().catch(() => {});
  }

  // #667 path becomes invalid (deleted/moved) between validation and use
  {
    const dir = await makeCleanRepo('lock-vanishing');
    await fs.writeFile(path.join(dir, '.git', 'index.lock'), '', 'utf8');
    const { app, win } = await launchApp([dir]);
    // Fire the click, then delete the dir out from under the app almost immediately.
    let clickErr = null;
    win.once('crash', () => {});
    const clickPromise = win.locator('#file-tree-open-btn').click().catch((e) => { clickErr = e.message; });
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    await clickPromise;
    await win.waitForTimeout(1800);
    const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
    const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
    console.log('#667', { clickErr, statusMsg, appAlive });
    results[667] = { clickErr, statusMsg, appAlive };
    await app.close().catch(() => {});
  }

  await fs.writeFile(path.join(__dirname, 'sweep-GitCorruption-results-partial1.json'), JSON.stringify(results, null, 2));
  console.log('\n=== Part 1 (lock scenarios) complete, results saved. ===');
})().catch((e) => { console.error('FATAL ERR part 1', e); process.exit(1); });
