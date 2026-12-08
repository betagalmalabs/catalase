import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SourceControlPanel } from '../page-objects/SourceControlPanel';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');
const README = path.join(FIXTURE_FOLDER, 'README.txt');

/**
 * Source Control panel features that did not exist (or were not reachable) in 0.0.1:
 * per-file Unstage and Discard, the branch switcher, and the diff overlay. 0.0.1 only
 * ever exercised Stage + Commit + Generate, because that was all the panel offered.
 *
 * Each test drives the UI and then verifies against real git state on disk — the panel
 * agreeing with itself proves nothing.
 */

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: FIXTURE_FOLDER, encoding: 'utf-8' }).trim();
}

async function openFixture(app: Awaited<ReturnType<typeof launchCatalase>>['app'], window: Page) {
  await new OnboardingModal(window).dismissIfPresent();
  const workspace = new WorkspacePanel(window);
  await stubOpenFolderDialog(app, FIXTURE_FOLDER);
  await workspace.openFolder();
  await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 15_000 });
  return workspace;
}

/**
 * Opens the fixture AND clicks ⟳, because of the confirmed 0.0.4 bug that leaves the
 * Source Control panel empty until manually refreshed (see the dedicated regression test
 * at the bottom of this file, and SourceControlPanel.ts bug 3). Tests below are about
 * stage/unstage/discard/branch/diff, so they take the workaround rather than each
 * re-failing on the same known bug.
 */
async function openFixtureWithPopulatedGitPanel(
  app: Awaited<ReturnType<typeof launchCatalase>>['app'],
  window: Page
) {
  const workspace = await openFixture(app, window);
  await new SourceControlPanel(window).refresh();
  return workspace;
}

function dirtyReadme(marker: string): void {
  fs.appendFileSync(README, `\n${marker}\n`, 'utf-8');
}

test('a modified file appears under Changes and moves to Staged when staged', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  dirtyReadme(`git-panel.spec.ts stage ${Date.now()}`);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });
    await sc.stageFile('README.txt');
    await expect(sc.stagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });

    // Verify against git itself, not just the panel's own rendering.
    expect(git(['diff', '--staged', '--name-only'])).toContain('README.txt');
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

test('Unstage moves a staged file back to Changes and clears the git index entry', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  dirtyReadme(`git-panel.spec.ts unstage ${Date.now()}`);
  git(['add', 'README.txt']); // start already staged, so this test is only about unstaging

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.stagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });
    await sc.unstageFile('README.txt');
    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });

    expect(git(['diff', '--staged', '--name-only'])).toBe('');
    // Unstaging must not throw the edit away — that is what Discard is for.
    expect(git(['diff', '--name-only'])).toContain('README.txt');
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

test('Discard reverts the working-tree change on disk', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const marker = `git-panel.spec.ts discard ${Date.now()}`;
  dirtyReadme(marker);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    // Discard is destructive and asks for confirmation via a native confirm() dialog,
    // which blocks the renderer until answered.
    window.on('dialog', (d) => d.accept());

    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });
    await sc.discardFile('README.txt');

    await expect
      .poll(() => fs.readFileSync(README, 'utf-8').includes(marker), {
        message: 'Discard should have reverted the file on disk',
        timeout: 15_000,
      })
      .toBe(false);
    expect(git(['status', '--porcelain'])).toBe('');
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

test('the branch switcher lists real branches and checks one out', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const originalBranch = git(['branch', '--show-current']);
  const scratchBranch = `test-branch-${Date.now()}`;
  git(['branch', scratchBranch]);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.branchSelect).toBeVisible({ timeout: 15_000 });
    await expect(sc.branchSelect).toHaveValue(originalBranch);
    const options = await sc.branchSelect.locator('option').allTextContents();
    expect(options).toContain(scratchBranch);

    await sc.switchBranch(scratchBranch);

    await expect
      .poll(() => git(['branch', '--show-current']), {
        message: 'selecting a branch should check it out on disk',
        timeout: 15_000,
      })
      .toBe(scratchBranch);
  } finally {
    await closeCatalaseWithin(app);
    git(['checkout', '-q', originalBranch]);
    git(['branch', '-D', scratchBranch]);
    git(['reset', '--hard', baselineSha]);
  }
});

test('clicking a changed file opens a diff overlay containing the real diff', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const marker = `git-panel.spec.ts diff ${Date.now()}`;
  dirtyReadme(marker);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });
    await sc.openDiff('README.txt');

    await expect(sc.diffOverlay).toBeVisible({ timeout: 15_000 });
    await expect(sc.diffTitle).toContainText('README.txt');
    // A side-by-side Monaco diff editor: two `.view-lines` layers, original on the left
    // and modified on the right. The new line only exists in the modified pane, so assert
    // against the overlay as a whole rather than picking a pane by index.
    await expect(sc.diffOverlay).toContainText(marker, { timeout: 15_000 });
    await expect(
      sc.diffOverlay.locator('.view-lines'),
      'expected a side-by-side diff (original + modified panes)'
    ).toHaveCount(2);

    await sc.diffCloseButton.click();
    await expect(sc.diffOverlay).toBeHidden();
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — git index.lock contention.
 *
 * Observed for real during the 0.0.4 assessment run: a commit that had worked moments
 * earlier failed with
 *
 *   fatal: Unable to create '<root>/.git/index.lock': File exists. Another git process
 *   seems to be running in this repository, or the lock file may be stale
 *
 * (screenshot: the `workspace-staging-and-comm-...` folder under test-results/ from the
 * 0.0.4 baseline run — it made `staging and committing a file updates git state on disk`
 * flaky, passing only on Playwright's retry).
 *
 * Mechanism: a single Source Control refresh fans out into FOUR concurrent `git` child
 * processes with no serialisation between them — `git:getChanges`, `git:getCurrentBranch`
 * and `git:listBranches` from the panel, plus `workspace:gitStatus` for the file-tree
 * overlay (main/main.js + main/gitPanel.js + main/workspace.js, each calling execFile
 * independently). `git status` opportunistically rewrites the index stat-cache and takes
 * index.lock to do it, so a user-initiated `git commit` overlapping any in-flight refresh
 * can lose the race and fail outright.
 *
 * This drives that collision on purpose rather than waiting for it to show up as flake.
 *
 * FIXED IN 0.1.0, and this is now a live regression guard rather than a tagged guard.
 * workspace.js's runGit() serialises every git invocation this process makes through a
 * promise queue, so the fan-out can no longer collide with a user commit. The fix note
 * there cites this exact failure ("Unable to create index.lock: File exists").
 *
 * Kept, and kept aggressive, because the bug was a RACE: a green run never proved much on
 * its own, and the only thing that makes this trustworthy now is that the serialisation is
 * structural. The test still drives the collision on purpose, so losing the queue would
 * show up here.
 */
test('committing while the panel refreshes does not lose a race for git index.lock', async ({}, testInfo) => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const marker = `git-panel.spec.ts lockrace ${Date.now()}`;
  dirtyReadme(marker);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });
    await sc.stageFile('README.txt');
    await expect(sc.stagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });

    await sc.commitMessageBox.fill(`Commit under refresh: ${marker}`);

    // Kick off refreshes and commit into the middle of them. Deliberately not awaited in
    // sequence — the point is to have git subprocesses in flight when commit starts.
    const refreshes = Promise.all([
      sc.refreshButton.click(),
      sc.refreshButton.click(),
      sc.refreshButton.click(),
    ]);
    await sc.commitButton.click();
    await refreshes;

    await window.waitForTimeout(3000);
    await testInfo.attach('after-commit-under-refresh', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });

    const status = (await sc.statusMessage.textContent()) ?? '';
    expect(status, 'commit must not fail on an index.lock collision with the app own refresh')
      .not.toMatch(/index\.lock|Another git process/i);
    expect(git(['rev-parse', 'HEAD']), 'the commit should have landed').not.toBe(baselineSha);
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — the Source Control panel does not
 * populate when a folder is opened.
 *
 * After Open Folder the file explorer renders the tree correctly, but the Source Control
 * panel stays completely empty: no branch in the picker, nothing in Staged/Changes/
 * Untracked. Clicking ⟳ populates it immediately, so this is purely a missing refresh on
 * the folder-open path, not a data problem — the main process already has everything.
 * Confirmed by calling the IPC directly from the renderer at the moment the panel showed
 * nothing:
 *
 *   git.getCurrentBranch()      -> { branch: "master" }
 *   git.getChanges()            -> { unstaged: [{ relPath: "README.txt", code: " M" }], ... }
 *   workspace.gitStatus()       -> { available: true, statuses: { ...README.txt: "modified" } }
 *
 * A user opening a git repo therefore sees an empty, apparently-broken Source Control
 * panel until they happen to click the refresh arrow. In 0.0.1 the same symptom was seen
 * once and written off as "the fixture probably isn't a git repo yet"
 * (documents/Findings.md, folder-open discovery pass) — that explanation is now ruled
 * out: the fixture is a real repo and git is installed.
 *
 * FIXED IN 0.1.0 — opening a folder now populates the panel with no manual refresh, so
 * this is a live regression guard. It deliberately still uses the NON-refreshing open
 * helper: the moment it starts clicking ⟳ it stops testing the thing that was broken.
 */
test('opening a folder populates the Source Control panel without a manual refresh', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  dirtyReadme(`git-panel.spec.ts autorefresh ${Date.now()}`);

  const { app, window } = await launchCatalase();
  try {
    // Deliberately the non-refreshing helper — a manual ⟳ is the very thing under test.
    await openFixture(app, window);
    const sc = new SourceControlPanel(window);

    await expect(sc.branchSelect, 'branch picker should show the checked-out branch')
      .toHaveValue('master', { timeout: 20_000 });
    await expect(sc.unstagedFileRow('README.txt'), 'the modified file should be listed')
      .toBeVisible({ timeout: 20_000 });
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — the "No folder is open." status line is
 * never cleared.
 *
 * Even after a successful ⟳ that populates the branch picker and every file list, the
 * status line under the commit box still reads "No folder is open." The panel therefore
 * contradicts itself: it lists the branch and the changed files while simultaneously
 * claiming no folder is open.
 *
 * FIXED IN 0.1.0 — live regression guard now. The value of keeping it is that the panel
 * used to contradict itself (listing a branch and changed files while claiming no folder
 * was open), which is the kind of detail that silently regresses.
 */
test('the Source Control status line stops saying "No folder is open" once one is', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  dirtyReadme(`git-panel.spec.ts statusmsg ${Date.now()}`);

  const { app, window } = await launchCatalase();
  try {
    await openFixtureWithPopulatedGitPanel(app, window);
    const sc = new SourceControlPanel(window);

    // Precondition: the panel really did load, so this is about the message alone.
    await expect(sc.unstagedFileRow('README.txt')).toBeVisible({ timeout: 15_000 });

    await expect(sc.statusMessage).not.toHaveText(/No folder is open/i, { timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});
