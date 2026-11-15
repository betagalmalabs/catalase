// Sweep: "Git — corruption" area, Feature 3 (#678-687): Bare repo / worktree pointing elsewhere.
// "Bare repo" = git repo with no working tree (--bare). "Worktree pointing
// elsewhere" = a `.git` FILE (not dir) containing `gitdir: <path>` pointing to
// a real gitdir located elsewhere (as `git worktree add` produces), including
// pointing at a location that doesn't exist / is invalid.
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
const BASE = path.join(os.tmpdir(), `catalase-gitcorruption3-${RUN_ID}`);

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

// Make `dir` a worktree-style checkout: .git is a FILE with "gitdir: <target>".
async function makeWorktreeStyleDir(dir, gitdirTarget) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '.git'), `gitdir: ${gitdirTarget}\n`, 'utf8');
  await fs.writeFile(path.join(dir, 'a.txt'), 'hello from worktree\n', 'utf8');
}

async function launchApp(openDialogPaths) {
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

async function openFolderAndCapture(win) {
  let crashed = false;
  win.once('crash', () => { crashed = true; });
  let clickErr = null;
  try {
    const skipBtn = win.locator('#onboarding-skip');
    if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click().catch(() => {}); await win.waitForTimeout(300); }
    await win.locator('#file-tree-open-btn').click({ timeout: 15000 });
    await win.waitForTimeout(1800);
  } catch (e) { clickErr = e.message.split('\n')[0]; }
  const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
  const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
  const bodyHasContent = await win.evaluate(() => document.body && document.body.innerHTML.length > 0).catch(() => false);
  const fileTreeVisible = await win.locator('#file-tree-sidebar').isVisible().catch(() => false);
  return { crashed, clickErr, statusMsg, appAlive, bodyHasContent, fileTreeVisible };
}

(async () => {
  const results = {};
  await fs.mkdir(BASE, { recursive: true });
  console.log('Base scratch dir:', BASE);

  // #678 path that does not exist
  {
    const dir = path.join(BASE, 'bare-nonexistent');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#678', r);
    results[678] = r;
    await app.close().catch(() => {});
  }

  // #679 path with insufficient permissions: bare repo dir made read-only
  {
    const dir = path.join(BASE, 'bare-noperm.git');
    await git(['init', '--bare', dir], BASE).catch(async () => { await fs.mkdir(dir, { recursive: true }); await git(['init', '--bare', dir], BASE); });
    let chmodErr = null;
    try { await fs.chmod(dir, 0o444); } catch (e) { chmodErr = e.message; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#679', r, 'chmodErr:', chmodErr);
    results[679] = { ...r, chmodErr };
    await app.close().catch(() => {});
    await fs.chmod(dir, 0o755).catch(() => {});
  }

  // #680 path containing spaces (worktree-style .git file pointing elsewhere, with spaces)
  {
    const target = await makeCleanRepo('bare-target-1');
    const dir = path.join(BASE, 'worktree spaced dir');
    await makeWorktreeStyleDir(dir, path.join(target, '.git'));
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#680', r);
    results[680] = r;
    await app.close().catch(() => {});
  }

  // #681 path containing non-ASCII characters
  {
    const target = await makeCleanRepo('bare-target-2');
    const dir = path.join(BASE, 'worktree-\u4e2d\u6587-\u0645\u062c\u0644\u062f');
    await makeWorktreeStyleDir(dir, path.join(target, '.git'));
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#681', r);
    results[681] = r;
    await app.close().catch(() => {});
  }

  // #682 path at/beyond OS max path length
  {
    const target = await makeCleanRepo('bare-target-3');
    const longSeg = 'c'.repeat(80);
    const nestedParent = path.join(BASE, 'worktree-long', longSeg, longSeg);
    let dir = path.join(nestedParent, 'repo');
    let setupErr = null;
    try {
      await fs.mkdir(nestedParent, { recursive: true });
      await makeWorktreeStyleDir(dir, path.join(target, '.git'));
    } catch (e) { setupErr = e.message; dir = target; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#682', r, 'setupErr:', setupErr, 'pathLen:', dir.length);
    results[682] = { ...r, setupErr, pathLen: dir.length };
    await app.close().catch(() => {});
  }

  // #683 UNC / network-share path (pointing gitdir at an unreachable UNC path)
  {
    const dir = path.join(BASE, 'worktree-unc-pointer');
    await makeWorktreeStyleDir(dir, '\\\\nonexistent-host\\share\\repo\\.git');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#683', r);
    results[683] = r;
    await app.close().catch(() => {});
  }

  // #684 path on a different drive letter (bare repo opened from an alternate drive)
  {
    const tempDrive = path.parse(BASE).root;
    const candidates = ['C:\\', 'D:\\', 'E:\\'].filter((d) => d.toUpperCase() !== tempDrive.toUpperCase());
    let altDir = null;
    for (const d of candidates) { if (fsSync.existsSync(d)) { altDir = d; break; } }
    if (altDir) {
      const dir = path.join(altDir, `catalase-gitcorruption3-altdrive-${RUN_ID}.git`);
      try {
        await fs.mkdir(path.dirname(dir), { recursive: true }).catch(() => {});
        await git(['init', '--bare', dir], altDir);
        const { app, win } = await launchApp([dir]);
        const r = await openFolderAndCapture(win);
        console.log('#684', r, 'dir:', dir);
        results[684] = r;
        await app.close().catch(() => {});
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      } catch (e) { results[684] = { blocked: true, reason: e.message }; }
    } else {
      results[684] = { blocked: true, reason: 'No alternate writable drive letter available.' };
      console.log('#684 BLOCKED: no alternate drive letter');
    }
  }

  // #685 directory-traversal segments
  {
    const target = await makeCleanRepo('bare-target-4');
    const dir = path.join(BASE, 'worktree-traversal');
    await makeWorktreeStyleDir(dir, path.join(target, '.git'));
    const traversalPath = path.join(dir, 'sub', '..', '..', path.basename(dir));
    const { app, win } = await launchApp([traversalPath]);
    const r = await openFolderAndCapture(win);
    console.log('#685', r, 'traversalPath:', traversalPath);
    results[685] = r;
    await app.close().catch(() => {});
  }

  // #686 symlink/junction pointing elsewhere (the workspace root itself is a symlink to a bare repo checkout)
  {
    const target = await makeCleanRepo('bare-target-5');
    const worktreeDir = path.join(BASE, 'worktree-symlink-target');
    await makeWorktreeStyleDir(worktreeDir, path.join(target, '.git'));
    const linkDir = path.join(BASE, 'worktree-symlink-link');
    let symlinkErr = null;
    try { await fs.symlink(worktreeDir, linkDir, 'junction'); } catch (e) { symlinkErr = e.message; }
    const openTarget = symlinkErr ? worktreeDir : linkDir;
    const { app, win } = await launchApp([openTarget]);
    const r = await openFolderAndCapture(win);
    console.log('#686', r, 'symlinkErr:', symlinkErr);
    results[686] = { ...r, symlinkErr };
    await app.close().catch(() => {});
  }

  // #687 path becomes invalid between validation and use: worktree .git file's
  // gitdir target is deleted right after Open Folder is clicked.
  {
    const target = await makeCleanRepo('bare-target-6');
    const dir = path.join(BASE, 'worktree-vanishing');
    await makeWorktreeStyleDir(dir, path.join(target, '.git'));
    const { app, win } = await launchApp([dir]);
    let clickErr = null;
    const clickPromise = win.locator('#file-tree-open-btn').click({ timeout: 15000 }).catch((e) => { clickErr = e.message.split('\n')[0]; });
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(target, { recursive: true, force: true }).catch(() => {}); // delete the REAL gitdir the .git file points at
    await clickPromise;
    await win.waitForTimeout(1800);
    const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
    const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
    console.log('#687', { clickErr, statusMsg, appAlive });
    results[687] = { clickErr, statusMsg, appAlive };
    await app.close().catch(() => {});
  }

  await fs.writeFile(path.join(__dirname, 'sweep-GitCorruption-results-partial3.json'), JSON.stringify(results, null, 2));
  console.log('\n=== Part 3 (bare repo / worktree scenarios) complete, results saved. ===');
})().catch((e) => { console.error('FATAL ERR part 3', e); process.exit(1); });
