// Sweep: "Git — corruption" area, Feature 2 (#668-677): Corrupted .git directory.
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

const RUN_ID = Date.now();
const BASE = path.join(os.tmpdir(), `catalase-gitcorruption2-${RUN_ID}`);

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

// Corrupt HEAD so git status will genuinely fail / warn.
async function corruptHead(dir) {
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'garbage not a ref\n', 'utf8');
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
    // dismiss any leftover onboarding overlay defensively before clicking
    const skipBtn = win.locator('#onboarding-skip');
    if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click().catch(() => {}); await win.waitForTimeout(300); }
    await win.locator('#file-tree-open-btn').click({ timeout: 15000 });
    await win.waitForTimeout(1800);
  } catch (e) { clickErr = e.message.split('\n')[0]; }
  const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
  const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
  const bodyHasContent = await win.evaluate(() => document.body && document.body.innerHTML.length > 0).catch(() => false);
  const fileTreeVisible = await win.locator('#file-tree').isVisible().catch(() => false);
  return { crashed, clickErr, statusMsg, appAlive, bodyHasContent, fileTreeVisible };
}

(async () => {
  const results = {};
  await fs.mkdir(BASE, { recursive: true });
  console.log('Base scratch dir:', BASE);

  // #668 path that does not exist
  {
    const dir = path.join(BASE, 'corrupt-nonexistent');
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#668', r);
    results[668] = r;
    await app.close().catch(() => {});
  }

  // #669 path with insufficient permissions: make .git read-only + corrupt HEAD
  {
    const dir = await makeCleanRepo('corrupt-noperm');
    await corruptHead(dir);
    const gitDir = path.join(dir, '.git');
    let chmodErr = null;
    try { await fs.chmod(gitDir, 0o444); } catch (e) { chmodErr = e.message; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#669', r, 'chmodErr:', chmodErr);
    results[669] = { ...r, chmodErr };
    await app.close().catch(() => {});
    await fs.chmod(gitDir, 0o755).catch(() => {});
  }

  // #670 path containing spaces
  {
    const dir = await makeCleanRepo('corrupt spaced dir');
    await corruptHead(dir);
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#670', r);
    results[670] = r;
    await app.close().catch(() => {});
  }

  // #671 path containing non-ASCII characters
  {
    const dir = await makeCleanRepo('corrupt-\u4e2d\u6587-\u0645\u062c\u0644\u062f');
    await corruptHead(dir);
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#671', r);
    results[671] = r;
    await app.close().catch(() => {});
  }

  // #672 path at/beyond OS max path length (build short, then relocate to a long path)
  {
    const longSeg = 'b'.repeat(80);
    const shortDir = path.join(BASE, 'corrupt-long-src');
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
      await corruptHead(shortDir);
      const nestedParent = path.join(BASE, 'corrupt-long', longSeg, longSeg);
      await fs.mkdir(nestedParent, { recursive: true });
      dir = path.join(nestedParent, 'repo');
      await fs.rename(shortDir, dir);
    } catch (e) { setupErr = e.message; dir = fsSync.existsSync(shortDir) ? shortDir : BASE; }
    const { app, win } = await launchApp([dir]);
    const r = await openFolderAndCapture(win);
    console.log('#672', r, 'setupErr:', setupErr, 'pathLen:', dir.length);
    results[672] = { ...r, setupErr, pathLen: dir.length };
    await app.close().catch(() => {});
  }

  // #673 UNC / network-share path
  {
    const uncPath = '\\\\nonexistent-host\\share\\repo';
    const { app, win } = await launchApp([uncPath]);
    const r = await openFolderAndCapture(win);
    console.log('#673', r);
    results[673] = r;
    await app.close().catch(() => {});
  }

  // #674 path on a different drive letter
  {
    const tempDrive = path.parse(BASE).root;
    const candidates = ['C:\\', 'D:\\', 'E:\\'].filter((d) => d.toUpperCase() !== tempDrive.toUpperCase());
    let altDir = null;
    for (const d of candidates) { if (fsSync.existsSync(d)) { altDir = d; break; } }
    if (altDir) {
      const dir = path.join(altDir, `catalase-gitcorruption2-altdrive-${RUN_ID}`);
      try {
        await fs.mkdir(dir, { recursive: true });
        await git(['init'], dir);
        await git(['config', 'user.email', 'test@test.local'], dir);
        await git(['config', 'user.name', 'Test'], dir);
        await fs.writeFile(path.join(dir, 'a.txt'), 'hi\n', 'utf8');
        await git(['add', '-A'], dir);
        await git(['commit', '-m', 'base'], dir);
        await corruptHead(dir);
        const { app, win } = await launchApp([dir]);
        const r = await openFolderAndCapture(win);
        console.log('#674', r, 'dir:', dir);
        results[674] = r;
        await app.close().catch(() => {});
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      } catch (e) { results[674] = { blocked: true, reason: e.message }; }
    } else {
      results[674] = { blocked: true, reason: 'No alternate writable drive letter available.' };
      console.log('#674 BLOCKED: no alternate drive letter');
    }
  }

  // #675 directory-traversal segments
  {
    const dir = await makeCleanRepo('corrupt-traversal-base');
    await corruptHead(dir);
    const traversalPath = path.join(dir, 'sub', '..', '..', path.basename(dir));
    const { app, win } = await launchApp([traversalPath]);
    const r = await openFolderAndCapture(win);
    console.log('#675', r, 'traversalPath:', traversalPath);
    results[675] = r;
    await app.close().catch(() => {});
  }

  // #676 symlink/junction pointing elsewhere
  {
    const realDir = await makeCleanRepo('corrupt-symlink-target');
    await corruptHead(realDir);
    const linkDir = path.join(BASE, 'corrupt-symlink-link');
    let symlinkErr = null;
    try { await fs.symlink(realDir, linkDir, 'junction'); } catch (e) { symlinkErr = e.message; }
    const target = symlinkErr ? realDir : linkDir;
    const { app, win } = await launchApp([target]);
    const r = await openFolderAndCapture(win);
    console.log('#676', r, 'symlinkErr:', symlinkErr);
    results[676] = { ...r, symlinkErr };
    await app.close().catch(() => {});
  }

  // #677 path becomes invalid between validation and use: delete .git/HEAD mid-flight
  {
    const dir = await makeCleanRepo('corrupt-vanishing');
    const { app, win } = await launchApp([dir]);
    let clickErr = null;
    const clickPromise = win.locator('#file-tree-open-btn').click({ timeout: 15000 }).catch((e) => { clickErr = e.message.split('\n')[0]; });
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(path.join(dir, '.git'), { recursive: true, force: true }).catch(() => {});
    await clickPromise;
    await win.waitForTimeout(1800);
    const statusMsg = await win.locator('#git-status-msg').textContent().catch(() => null);
    const appAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
    console.log('#677', { clickErr, statusMsg, appAlive });
    results[677] = { clickErr, statusMsg, appAlive };
    await app.close().catch(() => {});
  }

  await fs.writeFile(path.join(__dirname, 'sweep-GitCorruption-results-partial2.json'), JSON.stringify(results, null, 2));
  console.log('\n=== Part 2 (corrupted .git dir scenarios) complete, results saved. ===');
})().catch((e) => { console.error('FATAL ERR part 2', e); process.exit(1); });
