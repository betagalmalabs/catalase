// Repro attempt 3: replicate the exact sequence from sweep-Gitconflicts-01.js that crashed --
// open diff, close, open again (double-click), close, then open from staged+unstaged concurrently.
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

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-conflict-iso3-${Date.now()}`);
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
  win.on('console', (msg) => { if (msg.type() === 'error') console.log('PAGE ERR:', msg.text().slice(0, 300)); });
  win.on('pageerror', (err) => console.log('PAGEERROR:', err.message));
  win.on('crash', () => console.log('*** PAGE CRASH EVENT ***'));
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2000);

  const clickUnstagedDiff = () => win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]').first().click();
  const clickStagedDiff = () => win.locator('#git-staged-list .git-file-name[title="shared.txt"]').first().click();

  async function step(label, fn) {
    console.log(`--- ${label} ---`);
    try {
      await fn();
      const alive = await win.evaluate(() => document.readyState).catch((e) => `DEAD: ${e.message}`);
      console.log(`  alive after: ${alive}`);
      return alive === 'complete';
    } catch (e) {
      console.log(`  ERROR: ${e.message}`);
      return false;
    }
  }

  let ok = true;
  ok = ok && await step('1: open diff (unstaged) single click', async () => {
    await clickUnstagedDiff();
    await win.waitForTimeout(1000);
  });
  if (!ok) { console.log('CRASHED AT STEP 1'); await app.close().catch(() => {}); process.exit(0); }

  ok = ok && await step('2: close overlay', async () => {
    await win.locator('#git-diff-close').click();
    await win.waitForTimeout(300);
  });
  if (!ok) { console.log('CRASHED AT STEP 2'); await app.close().catch(() => {}); process.exit(0); }

  ok = ok && await step('3: rapid double-click (Promise.all) unstaged diff', async () => {
    await Promise.all([clickUnstagedDiff(), clickUnstagedDiff()]);
    await win.waitForTimeout(1000);
  });
  if (!ok) { console.log('CRASHED AT STEP 3'); await app.close().catch(() => {}); process.exit(0); }

  ok = ok && await step('4: close overlay', async () => {
    await win.locator('#git-diff-close').click();
    await win.waitForTimeout(300);
  });
  if (!ok) { console.log('CRASHED AT STEP 4'); await app.close().catch(() => {}); process.exit(0); }

  ok = ok && await step('5: concurrent click staged+unstaged diff (Promise.all)', async () => {
    await Promise.all([clickStagedDiff(), clickUnstagedDiff()]);
    await win.waitForTimeout(1500);
  });
  if (!ok) { console.log('CRASHED AT STEP 5 <-- matches original repro'); await app.close().catch(() => {}); process.exit(0); }

  console.log('All steps survived.');
  await app.close().catch(() => {});
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
