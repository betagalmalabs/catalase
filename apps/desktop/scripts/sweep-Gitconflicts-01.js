// Sweep: "Git — conflicts" area (18 scenarios, #640-#657).
// Sets up a REAL merge conflict via git CLI, opens the workspace in Catalase,
// and drives the Commit / Discard / Diff-view buttons against the conflicted
// file to see how the app behaves with an unmerged (UU) path in play.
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
  const dir = path.join(os.tmpdir(), `catalase-conflict-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await git(['init'], dir);
  await git(['config', 'user.email', 'test@test.local'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2\nline3\n', 'utf8');
  await git(['add', '-A'], dir);
  await git(['commit', '-m', 'base'], dir);

  // Branch A: change line2 -> A
  await git(['checkout', '-b', 'branch-a'], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2-A\nline3\n', 'utf8');
  await git(['commit', '-am', 'change on A'], dir);

  // Branch B off main: change line2 -> B
  await git(['checkout', 'master', '-B', 'master'], dir).catch(() => {});
  // figure out default branch name actually created by init
  const branchList = await git(['branch', '--list', '--format=%(refname:short)'], dir);
  const defaultBranch = branchList.stdout.split('\n').map((s) => s.trim()).find((b) => b && b !== 'branch-a') || 'master';
  await git(['checkout', defaultBranch], dir);
  await fs.writeFile(path.join(dir, 'shared.txt'), 'line1\nline2-B\nline3\n', 'utf8');
  await git(['commit', '-am', 'change on default'], dir);

  // Merge branch-a into default -> real conflict
  const mergeResult = await gitAllowFail(['merge', 'branch-a', '--no-edit'], dir);
  const statusAfter = await git(['status', '--porcelain'], dir);
  return { dir, mergeResult, statusAfter: statusAfter.stdout, defaultBranch };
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
  await win.waitForTimeout(2500);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) { await skipBtn.click(); await win.waitForTimeout(500); }
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(1800);
  return { app, win };
}

async function dumpGitPanelState(win) {
  return win.evaluate(() => {
    const grab = (id) => {
      const el = document.getElementById(id);
      return el ? Array.from(el.querySelectorAll('.git-file-entry .git-file-name')).map((n) => n.title) : null;
    };
    return {
      staged: grab('git-staged-list'),
      unstaged: grab('git-unstaged-list'),
      untracked: grab('git-untracked-list'),
      statusMsg: document.getElementById('git-status-msg')?.textContent || '',
    };
  });
}

(async () => {
  const results = {};
  console.log('=== Setting up real merge conflict repo ===');
  const { dir, mergeResult, statusAfter, defaultBranch } = await setupConflictRepo();
  console.log('merge result error?', Boolean(mergeResult.error));
  console.log('git status --porcelain after merge:\n', statusAfter);

  if (!/^UU /m.test(statusAfter)) {
    console.error('FATAL: did not produce an unmerged (UU) file as expected. Aborting.');
    process.exit(1);
  }

  console.log('=== Launching Catalase against the conflicted repo ===');
  const { app, win } = await launchApp(dir);

  const initialPanelState = await dumpGitPanelState(win);
  console.log('Initial git panel state:', JSON.stringify(initialPanelState));
  results.initialPanelState = initialPanelState;

  // Which list does the UU (conflicted) file land in? Per gitPanel.js parseStatusEntries:
  // indexCode='U' (not ' ' or '?') -> pushed to staged. worktreeCode='U' (not ' ' or '?') -> pushed to unstaged.
  // So it should appear in BOTH "Staged Changes" and "Changes" -- misleading (it's neither
  // properly staged nor a normal unstaged edit; it's unmerged).
  const inStaged = initialPanelState.staged.includes('shared.txt');
  const inUnstaged = initialPanelState.unstaged.includes('shared.txt');
  console.log(`shared.txt (conflicted) appears in staged=${inStaged} unstaged=${inUnstaged}`);
  results.conflictedFileListing = { inStaged, inUnstaged };

  // ---- diff view against the conflicted file (#652-#657) ----
  console.log('=== Testing diff view against conflicted file ===');
  win.on('crash', () => console.log('*** PAGE CRASH EVENT ***'));
  // Click the file name wherever it appears (try unstaged list first, since that's the
  // "Changes" section a user would look at for an unresolved conflict).
  const clickDiffOnce = async () => {
    const nameEl = win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]');
    if (await nameEl.count() > 0) {
      await nameEl.first().click();
    } else {
      await win.locator('#git-staged-list .git-file-name[title="shared.txt"]').first().click();
    }
  };
  let diffErr = null;
  try {
    await clickDiffOnce();
    await win.waitForTimeout(1000);
  } catch (e) { diffErr = e.message; }
  const diffOverlayVisible = await win.locator('#git-diff-overlay').isVisible().catch(() => false);
  const diffTitle = await win.locator('#git-diff-title').textContent().catch(() => '');
  console.log('Diff overlay visible after single click:', diffOverlayVisible, 'title:', diffTitle, 'err:', diffErr);
  results.scenario652_diffSingleClick = { diffOverlayVisible, diffTitle, diffErr };

  // #653 rapid double-click (double-submit) on diff open
  await win.locator('#git-diff-close').click().catch(() => {});
  await win.waitForTimeout(300);
  let doubleClickErr = null;
  try {
    await Promise.all([clickDiffOnce(), clickDiffOnce()]);
    await win.waitForTimeout(1000);
  } catch (e) { doubleClickErr = e.message; }
  const overlayAfterDouble = await win.locator('#git-diff-overlay').isVisible().catch(() => false);
  const consoleCrash = await win.evaluate(() => window.__catalaseCrashed || false).catch(() => 'eval-failed');
  console.log('Diff overlay visible after rapid double-click:', overlayAfterDouble, 'err:', doubleClickErr);
  results.scenario653_diffDoubleClick = { overlayAfterDouble, doubleClickErr };

  // #654 clicking while a prior diff-load is "in flight" -- getDiff is a fast local
  // execFile call so genuine mid-flight overlap is hard to force; approximate by firing
  // two showDiff calls back-to-back on different section entries (staged vs unstaged
  // copy of the same conflicted file) and checking the final state is coherent.
  await win.locator('#git-diff-close').click().catch(() => {});
  await win.waitForTimeout(300);
  let inFlightErr = null;
  try {
    const stagedName = win.locator('#git-staged-list .git-file-name[title="shared.txt"]');
    const unstagedName = win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]');
    const clicks = [];
    if (await stagedName.count() > 0) clicks.push(stagedName.first().click());
    if (await unstagedName.count() > 0) clicks.push(unstagedName.first().click());
    await Promise.all(clicks);
    await win.waitForTimeout(1000);
  } catch (e) { inFlightErr = e.message; }
  const overlayAfterInFlight = await win.locator('#git-diff-overlay').isVisible().catch(() => false);
  const diffTextLen = await win.evaluate(() => {
    const editor = document.getElementById('git-diff-editor');
    return editor ? editor.innerText.length : -1;
  }).catch(() => -1);
  console.log('Diff overlay after overlapping clicks from both lists:', overlayAfterInFlight, 'inFlightErr:', inFlightErr, 'diffTextLen:', diffTextLen);
  results.scenario654_diffInFlight = { overlayAfterInFlight, inFlightErr, diffTextLen };

  // #655 clicking then immediately closing the panel/overlay before it completes
  await win.locator('#git-diff-close').click().catch(() => {});
  await win.waitForTimeout(300);
  let closeRaceErr = null;
  try {
    await clickDiffOnce();
    // Immediately close without waiting for load to finish
    await win.locator('#git-diff-close').click();
    await win.waitForTimeout(800);
  } catch (e) { closeRaceErr = e.message; }
  const overlayAfterCloseRace = await win.locator('#git-diff-overlay').isVisible().catch(() => false);
  const appStillAlive = await win.evaluate(() => document.readyState).catch(() => 'DEAD');
  console.log('Overlay hidden after immediate-close race:', !overlayAfterCloseRace, 'closeRaceErr:', closeRaceErr, 'appAlive:', appStillAlive);
  results.scenario655_closeRace = { overlayHiddenAsExpected: !overlayAfterCloseRace, closeRaceErr, appStillAlive };

  // #656 keyboard-activation (Enter/Space) instead of mouse click on diff-related control
  // The file name is a <span> with a click listener, not a semantic button -- Enter/Space
  // on it (when focused) do nothing because spans aren't natively focusable/keyboard-activable.
  let keyboardActivationOpened = false;
  let keyboardErr = null;
  try {
    await win.locator('#git-diff-close').click().catch(() => {});
    await win.waitForTimeout(300);
    const nameEl = win.locator('#git-unstaged-list .git-file-name[title="shared.txt"]').first();
    await nameEl.focus().catch(() => {});
    await win.keyboard.press('Enter');
    await win.waitForTimeout(600);
    keyboardActivationOpened = await win.locator('#git-diff-overlay').isVisible().catch(() => false);
  } catch (e) { keyboardErr = e.message; }
  console.log('Diff overlay opened via keyboard Enter on file name span:', keyboardActivationOpened, 'err:', keyboardErr);
  results.scenario656_keyboardActivation = { keyboardActivationOpened, keyboardErr };

  // #657 "offline / backend unreachable" for diff view: the diff view itself (getDiff) is
  // pure local git via IPC, no network/backend involved. Only the "Explain" button inside
  // the diff overlay calls the local ai-backend (127.0.0.1:7432). Test that path with the
  // backend unreachable (nothing is listening there / kill via evaluate is not needed --
  // 7432 is only started by a separate ai-backend process which we have NOT started here).
  await win.locator('#git-diff-close').click().catch(() => {});
  await win.waitForTimeout(300);
  let explainOfflineErr = null;
  let explainOfflineText = '';
  try {
    await clickDiffOnce();
    await win.waitForTimeout(800);
    await win.locator('#git-diff-explain-btn').click();
    await win.waitForTimeout(2500);
    explainOfflineText = await win.locator('#git-diff-explanation').textContent().catch(() => '');
  } catch (e) { explainOfflineErr = e.message; }
  console.log('Explain-diff result with backend unreachable:', explainOfflineText, 'err:', explainOfflineErr);
  results.scenario657_explainOffline = { explainOfflineText, explainOfflineErr };

  // ---- commit against the conflicted state (#640-#645) ----
  console.log('=== Testing Commit against conflicted repo ===');
  await win.locator('#git-diff-close').click().catch(() => {});
  await win.waitForTimeout(300);

  // #640 precondition not met: nothing staged is not quite it here -- the real precondition
  // gap is "there's an unresolved conflict", which the app has ZERO awareness of. Try
  // committing with an empty message first (analogous "precondition not met").
  let commitEmptyMsgResult = null;
  try {
    await win.locator('#git-commit-message').fill('');
    await win.locator('#git-commit-btn').click();
    await win.waitForTimeout(800);
    commitEmptyMsgResult = await win.locator('#git-status-msg').textContent();
  } catch (e) { commitEmptyMsgResult = `ERR: ${e.message}`; }
  console.log('#640 commit with empty message (precondition not met):', commitEmptyMsgResult);
  results.scenario640 = commitEmptyMsgResult;

  // #641 rapid double-submit of commit with a real message, while shared.txt is STILL
  // conflicted (unresolved <<<<<<< markers in the file) -- this is the core conflict-commit test.
  await win.locator('#git-commit-message').fill('attempt commit while conflicted');
  let commitDoubleResults = [];
  try {
    const [r1, r2] = await Promise.all([
      win.locator('#git-commit-btn').click(),
      win.locator('#git-commit-btn').click(),
    ]);
    await win.waitForTimeout(1200);
    const msg = await win.locator('#git-status-msg').textContent();
    commitDoubleResults.push(msg);
  } catch (e) { commitDoubleResults.push(`ERR: ${e.message}`); }
  console.log('#641 rapid double-submit commit while conflicted:', commitDoubleResults);
  results.scenario641 = commitDoubleResults;

  // Check actual git state after that commit attempt: did git actually create a commit
  // despite unresolved conflict markers still being in the file?
  const logAfterCommitAttempt = await gitAllowFail(['log', '--oneline', '-5'], dir);
  const statusAfterCommitAttempt = await gitAllowFail(['status', '--porcelain'], dir);
  const fileContentAfterCommitAttempt = await fs.readFile(path.join(dir, 'shared.txt'), 'utf8');
  console.log('git log after commit attempt:\n', logAfterCommitAttempt.stdout);
  console.log('git status after commit attempt:\n', statusAfterCommitAttempt.stdout);
  console.log('shared.txt content after commit attempt:\n', fileContentAfterCommitAttempt);
  results.gitStateAfterCommitAttempt = {
    log: logAfterCommitAttempt.stdout,
    status: statusAfterCommitAttempt.stdout,
    fileHasConflictMarkers: fileContentAfterCommitAttempt.includes('<<<<<<<'),
  };

  // #642 clicking while a prior click's async action is in flight (commit again immediately)
  let commitInFlightMsg = null;
  try {
    await win.locator('#git-commit-message').fill('second attempt in flight');
    const clickPromise = win.locator('#git-commit-btn').click();
    await win.waitForTimeout(50); // don't await full completion
    await win.locator('#git-commit-btn').click().catch(() => {});
    await clickPromise;
    await win.waitForTimeout(1000);
    commitInFlightMsg = await win.locator('#git-status-msg').textContent();
  } catch (e) { commitInFlightMsg = `ERR: ${e.message}`; }
  console.log('#642 commit while prior action in flight:', commitInFlightMsg);
  results.scenario642 = commitInFlightMsg;

  // #643 clicking then immediately navigating away / closing panel before action completes
  let navAwayOk = true;
  let navAwayErr = null;
  try {
    await win.locator('#git-commit-message').fill('nav away attempt');
    await win.locator('#git-commit-btn').click();
    // Immediately switch away from the git panel (open file tree / another view) without waiting
    await win.locator('#file-tree-sidebar').click({ trial: true }).catch(() => {});
    await win.waitForTimeout(1200);
    navAwayOk = await win.evaluate(() => document.readyState === 'complete').catch(() => false);
  } catch (e) { navAwayErr = e.message; navAwayOk = false; }
  console.log('#643 app still responsive after nav-away race:', navAwayOk, 'err:', navAwayErr);
  results.scenario643 = { navAwayOk, navAwayErr };

  // #644 keyboard-activating commit via Enter/Space instead of mouse click
  let keyboardCommitMsg = null;
  try {
    await win.locator('#git-commit-message').fill('keyboard activation attempt');
    const commitBtnEl = win.locator('#git-commit-btn');
    await commitBtnEl.focus();
    await win.keyboard.press('Enter');
    await win.waitForTimeout(1000);
    keyboardCommitMsg = await win.locator('#git-status-msg').textContent();
  } catch (e) { keyboardCommitMsg = `ERR: ${e.message}`; }
  console.log('#644 keyboard-activated commit result:', keyboardCommitMsg);
  results.scenario644 = keyboardCommitMsg;

  // #645 clicking commit while "offline / backend unreachable" -- commit is pure local git
  // via IPC (no network dependency at all). Verify it still works identically with no
  // network path involved (there is nothing to go "offline" for this specific action).
  let offlineCommitMsg = null;
  try {
    await win.locator('#git-commit-message').fill('offline commit attempt');
    await win.locator('#git-commit-btn').click();
    await win.waitForTimeout(1000);
    offlineCommitMsg = await win.locator('#git-status-msg').textContent();
  } catch (e) { offlineCommitMsg = `ERR: ${e.message}`; }
  console.log('#645 commit result (no backend involved in this action at all):', offlineCommitMsg);
  results.scenario645 = offlineCommitMsg;

  // ---- discard against the conflicted state (#646-#651) ----
  console.log('=== Testing Discard against conflicted repo ===');
  const clickDiscardOnce = async () => {
    win.once('dialog', (d) => d.accept());
    const btn = win.locator('#git-unstaged-list .git-file-actions button[title="Discard changes"]');
    if (await btn.count() > 0) { await btn.first().click(); return true; }
    return false;
  };

  // #646 precondition not met: try discard on a file with NO pending changes at all (create
  // a second, clean tracked file with zero modifications, and verify no discard button/no-op).
  await fs.writeFile(path.join(dir, 'clean.txt'), 'unchanged\n', 'utf8');
  await git(['add', '-A'], dir);
  await git(['commit', '-m', 'add clean file', '--allow-empty'], dir).catch(() => {});
  await win.locator('#git-refresh-btn').click();
  await win.waitForTimeout(1000);
  const panelAfterCleanAdd = await dumpGitPanelState(win);
  const cleanFileHasDiscardBtn = await win.evaluate(() => {
    const list = document.getElementById('git-unstaged-list');
    if (!list) return null;
    const entries = Array.from(list.querySelectorAll('.git-file-entry'));
    const entry = entries.find((e) => e.querySelector('.git-file-name')?.title === 'clean.txt');
    return entry ? Boolean(entry.querySelector('button[title="Discard changes"]')) : 'NOT_LISTED';
  });
  console.log('#646 clean (unmodified, precondition-not-met) file discard-button state:', cleanFileHasDiscardBtn, 'panel:', JSON.stringify(panelAfterCleanAdd));
  results.scenario646 = { cleanFileHasDiscardBtn, panelAfterCleanAdd };

  // #647 rapid double-submit discard on the actual conflicted file
  let discardDoubleErr = null;
  let discardDoubleOk = false;
  try {
    win.on('dialog', (d) => d.accept());
    const btn = win.locator('#git-unstaged-list .git-file-actions button[title="Discard changes"]').first();
    await Promise.all([btn.click(), btn.click().catch(() => {})]);
    await win.waitForTimeout(1200);
    discardDoubleOk = true;
  } catch (e) { discardDoubleErr = e.message; }
  const statusAfterDiscardAttempt = await gitAllowFail(['status', '--porcelain'], dir);
  const fileContentAfterDiscard = await fs.readFile(path.join(dir, 'shared.txt'), 'utf8').catch((e) => `READ_ERR: ${e.message}`);
  console.log('#647 double-discard on conflicted file -- ok:', discardDoubleOk, 'err:', discardDoubleErr);
  console.log('git status after discard attempt:\n', statusAfterDiscardAttempt.stdout);
  console.log('shared.txt content after discard attempt:\n', fileContentAfterDiscard);
  results.scenario647 = {
    discardDoubleOk, discardDoubleErr,
    statusAfterDiscardAttempt: statusAfterDiscardAttempt.stdout,
    fileStillHasConflictMarkers: typeof fileContentAfterDiscard === 'string' && fileContentAfterDiscard.includes('<<<<<<<'),
  };

  await app.close().catch(() => {});
  console.log('=== First session closed. Results so far: ===');
  console.log(JSON.stringify(results, null, 2));

  await fs.writeFile(path.join(__dirname, 'sweep-Gitconflicts-results-1.json'), JSON.stringify({ results, dir }, null, 2));
})().catch((e) => { console.error('FATAL ERR', e); process.exit(1); });
