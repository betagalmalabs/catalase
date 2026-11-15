// Isolate the crash: does viewing the diff of a UU (conflicted) file crash on its own
// (single click), or only when triggered from both staged+unstaged lists concurrently?
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');

const git = (args, cwd) => new Promise((res, rej) => {
  execFile('git', args, { cwd }, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; return rej(err); }
    res({ stdout, stderr });
  });
});
const gitAllowFail = (args, cwd) => git(args, cwd).catch((e) => ({ error: e, stdout: e.stdout, stderr: e.stderr }));

async function setupConflictRepo() {
  const dir = path.join(os.tmpdir(), `catalase-conflict-iso-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await git(['init'], dir);
  await git(['config', 'user.email', 'test@test.local'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2\nline3\n', 'utf8');
  await git(['add', '-A'], dir);
  await git(['commit', '-m', 'base'], dir);
  await git(['checkout', '-b', 'branch-a'], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2-A\nline3\n', 'utf8');
  await git(['commit', '-am', 'change on A'], dir);
  const branchList = await git(['branch', '--list', '--format=%(refname:short)'], dir);
  const defaultBranch = branchList.stdout.split('\n').map((s) => s.trim()).find((b) => b && b !== 'branch-a') || 'master';
  await git(['checkout', defaultBranch], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2-B\nline3\n', 'utf8');
  await git(['commit', '-am', 'change on default'], dir);
  await gitAllowFail(['merge', 'branch-a', '--no-edit'], dir);
  return dir;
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
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, dir);
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept());
  win.on('console', (msg) => console.log('PAGE:', msg.type(), msg.text()));
  win.on('pageerror', (err) => console.log('PAGEERROR:', err.message));
  win.on('crash', () => console.log('*** PAGE CRASH EVENT ***'));
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(1800);
  return { app, win };
}

(async () => {
  const dir = await setupConflictRepo();
  console.log('=== TEST 1: single click on diff from STAGED list only ===');
  {
    const { app, win } = await launchApp(dir);
    let err = null;
    try {
      await win.locator('#git-staged-list .git-file-name[title="shared.txt"]').first().click();
      await win.waitForTimeout(1500);
      const visible = await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED');
      console.log('overlay visible:', visible);
    } catch (e) { err = e.message; }
    console.log('TEST1 err:', err);
    await app.close().catch(() => {});
  }

  console.log('=== TEST 2: single click on diff from UNSTAGED list only ===');
  {
    const { app, win } = await launchApp(dir);
    let err = null;
    try {
      await win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]').first().click();
      await win.waitForTimeout(1500);
      const visible = await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED');
      console.log('overlay visible:', visible);
    } catch (e) { err = e.message; }
    console.log('TEST2 err:', err);
    await app.close().catch(() => {});
  }

  console.log('=== TEST 3: click staged diff, wait, THEN click unstaged diff (sequential, not concurrent) ===');
  {
    const { app, win } = await launchApp(dir);
    let err = null;
    try {
      await win.locator('#git-staged-list .git-file-name[title="shared.txt"]').first().click();
      await win.waitForTimeout(1000);
      console.log('after staged click, overlay visible:', await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED'));
      await win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]').first().click();
      await win.waitForTimeout(1000);
      console.log('after unstaged click, overlay visible:', await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED'));
    } catch (e) { err = e.message; }
    console.log('TEST3 err:', err);
    await app.close().catch(() => {});
  }

  console.log('=== TEST 4: concurrent click on staged + unstaged diff (Promise.all, matches original repro) ===');
  {
    const { app, win } = await launchApp(dir);
    let err = null;
    try {
      const stagedName = win.locator('#git-staged-list .git-file-name[title="shared.txt"]');
      const unstagedName = win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]');
      await Promise.all([stagedName.first().click(), unstagedName.first().click()]);
      await win.waitForTimeout(1500);
      const visible = await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED');
      console.log('overlay visible:', visible);
    } catch (e) { err = e.message; }
    console.log('TEST4 err:', err);
    await app.close().catch(() => {});
  }

  console.log('ALL TESTS DONE');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
