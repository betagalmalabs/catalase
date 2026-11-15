// Single, isolated repro: does clicking to view the diff of a conflicted (UU) file crash
// the renderer, on a completely fresh single-launch process?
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
  const dir = path.join(os.tmpdir(), `catalase-conflict-iso2-${Date.now()}`);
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
  console.log('conflict repo ready at', dir);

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
  win.on('console', (msg) => console.log('PAGE:', msg.type(), msg.text().slice(0, 500)));
  win.on('pageerror', (err) => console.log('PAGEERROR:', err.message, err.stack ? err.stack.slice(0, 1000) : ''));
  win.on('crash', () => console.log('*** PAGE CRASH EVENT ***'));
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(2000);

  console.log('git panel state before click:');
  const state = await win.evaluate(() => {
    const grab = (id) => {
      const el = document.getElementById(id);
      return el ? Array.from(el.querySelectorAll('.git-file-entry .git-file-name')).map((n) => n.title) : null;
    };
    return { staged: grab('git-staged-list'), unstaged: grab('git-unstaged-list') };
  }).catch((e) => `EVAL FAILED: ${e.message}`);
  console.log(JSON.stringify(state));

  console.log('Clicking unstaged shared.txt diff...');
  let clickErr = null;
  try {
    await win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]').first().click();
    await win.waitForTimeout(2000);
  } catch (e) { clickErr = e.message; }
  console.log('clickErr:', clickErr);

  const stillAlive = await win.evaluate(() => document.readyState).catch((e) => `DEAD: ${e.message}`);
  console.log('page still alive:', stillAlive);

  await app.close().catch(() => {});
  console.log('DONE');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
