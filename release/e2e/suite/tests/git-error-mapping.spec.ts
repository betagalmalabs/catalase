import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { stopBackendGracefully, ensureSharedBackend } from '../fixtures/backend';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

/**
 * Git error mapping and `stageAll` — the parts of 0.1.0's gitPanel.js rewrite that a UI
 * test cannot reach.
 *
 * 0.1.0 added four new mapped error codes (WORKSPACE_UNREADABLE, BARE_REPOSITORY,
 * UNMERGED_PATH, DISCARD_NO_OP), fixed NOTHING_TO_COMMIT, and added a stageAll IPC. Each
 * exists to replace a raw git dump or a false success with something a user can act on, so
 * each is asserted on its CODE — the stable contract — rather than on toast copy.
 *
 * These run against throwaway repositories created per test rather than the shared
 * fixture, because the states involved (bare repo, deleted working directory, an unmerged
 * conflict) are ones you cannot leave lying around in a fixture other specs depend on.
 *
 * Opening those throwaway repos is only practical because 0.1.0 added the CLI workspace
 * argument — with the native dialog these cases were effectively untestable.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function tempRepo(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `catalase-${name}-`));
  return fs.realpathSync(dir);
}

/**
 * Removing a workspace the app has had open is NOT reliable on Windows: ai-backend indexes
 * the folder and keeps handles on it, so an immediate rmSync throws EPERM even after the
 * app has quit (this is the 0.0.1 "ai-backend holds file locks on closed workspaces"
 * finding, still visible in 0.1.0 whenever a backend outlives the app).
 *
 * Cleanup must never decide whether a test passes. An earlier version of this file let
 * rmSync throw straight out of `finally`, which replaced every real assertion result with
 * an EPERM stack — all five tests "failed" without a single assertion being reported.
 * Retry briefly, then give up and leave the directory to the OS temp sweep.
 */
function rmBestEffort(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500']);
    }
  }
}

type GitApi = {
  getChanges: () => Promise<any>;
  commit: (message: string) => Promise<any>;
  stageAll: () => Promise<any>;
  discardFile: (relPath: string) => Promise<any>;
};

function gitApi(window: Page): GitApi {
  return {
    getChanges: () => window.evaluate(() => (window as any).catalase.git.getChanges()),
    commit: (message: string) =>
      window.evaluate((m) => (window as any).catalase.git.commit(m), message),
    stageAll: () => window.evaluate(() => (window as any).catalase.git.stageAll()),
    discardFile: (relPath: string) =>
      window.evaluate((p) => (window as any).catalase.git.discardFile(p), relPath),
  };
}

/**
 * Committing with nothing staged has THREE different git wordings depending on what else
 * is in the tree, all printed to stdout, all exiting 1. 0.0.4 matched one of them, against
 * stderr only, so the branch could never fire; 0.1.0 matches all three against both
 * streams. Each state is set up explicitly here because "nothing staged" alone does not
 * determine which message git chooses.
 */
test('all three "nothing staged" git wordings map to NOTHING_TO_COMMIT', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const repo = tempRepo('nothing-to-commit');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n', 'utf-8');
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@catalase.local'], repo);
  git(['config', 'user.name', 'Catalase Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);

  const { app, window } = await launchCatalaseWithFolder(repo);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new WorkspacePanel(window).fileTreeItem('tracked.txt')).toBeVisible({ timeout: 30_000 });
    const api = gitApi(window);

    // 1. completely clean tree -> "nothing to commit, working tree clean"
    expect((await api.commit('clean tree')).error?.code, 'clean tree').toBe('NOTHING_TO_COMMIT');

    // 2. tracked edits, nothing staged -> "no changes added to commit"
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v2\n', 'utf-8');
    expect((await api.commit('unstaged edit')).error?.code, 'unstaged tracked edit').toBe(
      'NOTHING_TO_COMMIT'
    );

    // 3. untracked files only -> "nothing added to commit but untracked files present"
    git(['checkout', '--', 'tracked.txt'], repo);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n', 'utf-8');
    expect((await api.commit('untracked only')).error?.code, 'untracked only').toBe(
      'NOTHING_TO_COMMIT'
    );
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

/**
 * `stageAll` must use `add -A`, not `add .`, so a DELETION is staged too. With `add .` a
 * user who agreed to "stage all and commit" would silently commit less than they just
 * approved — the file they deleted would stay in the repo.
 */
test('stageAll stages deletions, not just modifications and additions', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const repo = tempRepo('stage-all');
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'keep\n', 'utf-8');
  fs.writeFileSync(path.join(repo, 'doomed.txt'), 'doomed\n', 'utf-8');
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@catalase.local'], repo);
  git(['config', 'user.name', 'Catalase Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);

  // one modification, one addition, one deletion
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'modified\n', 'utf-8');
  fs.writeFileSync(path.join(repo, 'added.txt'), 'added\n', 'utf-8');
  fs.rmSync(path.join(repo, 'doomed.txt'));

  const { app, window } = await launchCatalaseWithFolder(repo);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new WorkspacePanel(window).fileTreeItem('keep.txt')).toBeVisible({ timeout: 30_000 });

    expect(await gitApi(window).stageAll()).toMatchObject({ ok: true });

    const staged = git(['diff', '--cached', '--name-status'], repo);
    expect(staged, 'the modification should be staged').toMatch(/M\s+keep\.txt/);
    expect(staged, 'the addition should be staged').toMatch(/A\s+added\.txt/);
    expect(staged, 'the DELETION should be staged too — add -A, not add .').toMatch(/D\s+doomed\.txt/);
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

/**
 * A bare repository has no working tree, so every worktree git command fails. 0.1.0 maps
 * that to BARE_REPOSITORY instead of dumping git's raw "fatal: this operation must be run
 * in a work tree" at the user.
 */
test('opening a bare repository reports BARE_REPOSITORY, not a raw git fatal', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const repo = tempRepo('bare');
  git(['init', '-q', '--bare'], repo);

  const { app, window } = await launchCatalaseWithFolder(repo);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toBeVisible({ timeout: 30_000 });

    const result = await gitApi(window).getChanges();
    expect(result.error?.code, `got: ${JSON.stringify(result).slice(0, 300)}`).toBe('BARE_REPOSITORY');
    expect(result.error?.message, 'the message should explain it in the user’s terms').toMatch(
      /bare repository/i
    );
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});

/**
 * A workspace whose directory has gone away yields ENOENT from Node's execFile, which is
 * indistinguishable at spawn level from "git is not installed". 0.1.0 maps both to
 * WORKSPACE_UNREADABLE, which is what they mean to the user either way.
 *
 * The folder is deleted while the app holds it open, which is exactly how a user hits this
 * (a removed USB drive, a deleted or moved project folder).
 */
test('a workspace whose folder disappeared reports WORKSPACE_GONE (0.0.4; was WORKSPACE_UNREADABLE)', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const repo = tempRepo('vanishing');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'hello\n', 'utf-8');
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@catalase.local'], repo);
  git(['config', 'user.name', 'Catalase Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);

  const { app, window } = await launchCatalaseWithFolder(repo);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new WorkspacePanel(window).fileTreeItem('file.txt')).toBeVisible({ timeout: 30_000 });

    // The folder cannot be deleted while ai-backend holds handles on it after indexing
    // (Windows EPERM), so stop the backend first. git itself is spawned by the MAIN
    // process, not the backend, so the code path under test is unaffected -- this removes
    // the file lock, nothing else.
    await stopBackendGracefully();
    rmBestEffort(repo);
    test.skip(
      fs.existsSync(repo),
      'could not delete the open workspace (Windows file lock), so the vanished-folder ' +
        'state could not be produced'
    );

    const result = await gitApi(window).getChanges();
    expect(
      result.error?.code,
      `got: ${JSON.stringify(result).slice(0, 300)}`
    ).toBe('WORKSPACE_GONE'); // 0.0.4: requireRoot() probes the folder first and names the cause
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
    // This test stopped the shared backend to release its file lock; put it back.
    await ensureSharedBackend();
  }
});

/**
 * Discarding a conflicted ("UU") path used to report success while doing nothing:
 * `git restore` refuses an unmerged path, and the `git clean -f` fallback only touches
 * UNTRACKED files, so it exited 0 having changed nothing and the conflict markers stayed
 * in the file. 0.1.0 detects the unmerged case explicitly.
 *
 * The assertion accepts either of the two codes 0.1.0 introduced for this: UNMERGED_PATH
 * (recognised up front) or DISCARD_NO_OP (caught by the post-discard status re-check).
 * Both are correct outcomes; what must never happen again is a silent ok:true.
 */
test('discarding a conflicted file reports failure instead of falsely succeeding', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const repo = tempRepo('conflict');
  const file = path.join(repo, 'conflict.txt');
  fs.writeFileSync(file, 'base\n', 'utf-8');
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@catalase.local'], repo);
  git(['config', 'user.name', 'Catalase Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'base'], repo);

  git(['checkout', '-q', '-b', 'other'], repo);
  fs.writeFileSync(file, 'from other branch\n', 'utf-8');
  git(['commit', '-q', '-am', 'other'], repo);

  git(['checkout', '-q', 'master'], repo);
  fs.writeFileSync(file, 'from master\n', 'utf-8');
  git(['commit', '-q', '-am', 'master'], repo);

  // Produces a conflict; merge exits non-zero, which is the point.
  try {
    git(['merge', 'other'], repo);
  } catch {
    /* expected: this is how we get an unmerged path */
  }
  expect(git(['status', '--porcelain'], repo), 'precondition: an unmerged path').toMatch(/^UU /m);

  const { app, window } = await launchCatalaseWithFolder(repo);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new WorkspacePanel(window).fileTreeItem('conflict.txt')).toBeVisible({ timeout: 30_000 });

    const result = await gitApi(window).discardFile('conflict.txt');
    expect(
      result.ok,
      'discarding a conflicted file must not report success while leaving the conflict in place'
    ).not.toBe(true);
    expect(['UNMERGED_PATH', 'DISCARD_NO_OP']).toContain(result.error?.code);

    expect(
      fs.readFileSync(file, 'utf-8'),
      'the conflict markers should still be there — nothing was actually discarded'
    ).toMatch(/<<<<<<</);
  } finally {
    await closeCatalaseWithin(app);
    rmBestEffort(repo);
  }
});
