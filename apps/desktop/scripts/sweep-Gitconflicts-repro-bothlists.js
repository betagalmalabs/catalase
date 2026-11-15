// Focused repro: click the SAME conflicted (UU) file's diff link concurrently from BOTH
// the staged list AND the unstaged list (Promise.all). Does this crash the renderer?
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
  const dir = path.join(os.tmpdir(), `catalase-conflict-both-${Date.now()}`);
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
  win.on('pageerror', (err) => console.log('PAGEERROR:', err.message, '\n', err.stack));
  win.on('crash', () => console.log('*** PAGE CRASH EVENT ***'));
  win.on('console', (msg) => { if (msg.type() === 'error' && !/ERR_CONNECTION_REFUSED|404|WebSocket/.test(msg.text())) console.log('PAGE ERR:', msg.text()); });
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2000);

  console.log('Clicking staged+unstaged diff of shared.txt CONCURRENTLY...');
  try {
    const stagedName = win.locator('#git-staged-list .git-file-name[title="shared.txt"]');
    const unstagedName = win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]');
    await Promise.all([stagedName.first().click(), unstagedName.first().click()]);
    await win.waitForTimeout(2000);
    const overlayVisible = await win.locator('#git-diff-overlay').isVisible().catch(() => 'CRASHED');
    console.log('overlay visible:', overlayVisible);
    console.log('SURVIVED');
  } catch (e) {
    console.log('CRASHED WITH:', e.message);
  }

  await app.close().catch(() => {});
  console.log('DONE');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
