import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { launchCatalase, closeCatalaseWithin, stubOpenFolderDialog } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SourceControlPanel } from '../page-objects/SourceControlPanel';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

test('opening a folder shows its files in the explorer', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('opening a file loads its content into the editor', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();
    await workspace.fileTreeItem('README.txt').click();
    await expect(workspace.editorContent).toContainText('Sample fixture project', { timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: FIXTURE_FOLDER, encoding: 'utf-8' }).trim();
}

async function editReadmeAndSave(window: import('@playwright/test').Page, workspace: WorkspacePanel, marker: string) {
  await workspace.fileTreeItem('README.txt').click();
  await expect(workspace.editorContent).toContainText('Sample fixture project', { timeout: 10_000 });
  // Monaco's hidden input textarea (editorInput) is literally covered by its own
  // rendered text layer, so a direct .click() fails Playwright's pointer-interception
  // check (confirmed by running this). Click the visible content area instead — Monaco
  // routes keyboard focus to the hidden textarea internally either way.
  await workspace.editorContent.click();
  await window.keyboard.press('Control+End');
  await window.keyboard.type(`\n${marker}`);
  await window.keyboard.press('Control+s');
  await expect(workspace.editorContent).toContainText(marker, { timeout: 10_000 });
}

test('staging and committing a file updates git state on disk', async ({}, testInfo) => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    const sourceControl = new SourceControlPanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();

    const marker = `Edited by workspace.spec.ts at ${Date.now()}`;
    await editReadmeAndSave(window, workspace, marker);

    // Explicit refresh: the panel does not populate on folder-open in 0.0.4 (see
    // tests/git-panel.spec.ts's dedicated guard). Saving happens to trigger a refresh
    // too, but relying on that made this test race the panel and flake.
    await sourceControl.refresh();

    // CONFIRMED BUG (see documents/Findings.md and SourceControlPanel.ts): commit does
    // NOT auto-stage — this stageFile() call is required, skipping it makes commit fail
    // every time regardless of message content.
    await sourceControl.stageFile('README.txt');
    await sourceControl.commit(`Test commit: ${marker}`);
    await window.waitForTimeout(2000); // let the commit round-trip to disk

    await testInfo.attach('source-control-after-commit', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });

    // Verify on disk BEFORE the reset below — resetting first would erase the evidence.
    const newSha = git(['rev-parse', 'HEAD']);
    expect(newSha, 'a new commit should have landed on top of the baseline').not.toBe(baselineSha);
    const committedContent = git(['show', `${newSha}:README.txt`]);
    expect(committedContent).toContain('Edited by workspace.spec.ts');
  } finally {
    await closeCatalaseWithin(app);
    // Reset the fixture repo so re-runs start from the same baseline.
    git(['reset', '--hard', baselineSha]);
  }
});

test('@live-ai "Generate" produces a usable AI commit message from the staged diff', async ({}, testInfo) => {
  testInfo.setTimeout(90_000); // model inference headroom, same pattern as chat.spec.ts
  const baselineSha = git(['rev-parse', 'HEAD']);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    const sourceControl = new SourceControlPanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();

    const marker = `Edited by workspace.spec.ts at ${Date.now()}`;
    await editReadmeAndSave(window, workspace, marker);
    // Same folder-open refresh workaround as above (see tests/git-panel.spec.ts).
    await sourceControl.refresh();
    await sourceControl.stageFile('README.txt');

    await sourceControl.generateCommitMessage();
    await expect
      .poll(async () => (await sourceControl.commitMessageBox.inputValue()).trim().length, {
        message: 'Generate should populate the commit message box with non-empty text',
        timeout: 60_000,
      })
      .toBeGreaterThan(0);

    const generatedMessage = (await sourceControl.commitMessageBox.inputValue()).trim();
    await testInfo.attach('generated-commit-message', { body: generatedMessage });

    await sourceControl.commit(); // no message arg - commit whatever Generate produced
    await window.waitForTimeout(2000);

    const newSha = git(['rev-parse', 'HEAD']);
    expect(newSha, 'a new commit should have landed').not.toBe(baselineSha);
    const actualCommitMessage = git(['log', '-1', '--format=%s', newSha]).trim();
    expect(actualCommitMessage).toBe(generatedMessage);
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});

// Regression guard for a confirmed bug, STILL PRESENT IN 0.0.4 — but the reason it is
// still present is now precisely known, which it was not in 0.0.1.
//
// Committing with nothing staged still fails every time, and the user still sees only
// "Command failed: git commit -m <message>". 0.0.4 clearly TRIED to fix this: main/
// gitPanel.js added a `describeGitError()` mapper with a dedicated NOTHING_TO_COMMIT case
// ("There are no staged changes to commit." / "Stage at least one file first."). It never
// fires, for two compounding reasons:
//
//   1. `describeGitError()` only inspects git's STDERR, and git prints "no changes added
//      to commit" to STDOUT. Verified directly against the fixture repo: `git commit -m x`
//      with nothing staged exits 1, writes the explanation to stdout, and leaves stderr
//      completely empty. `runGit()` discards stdout entirely on the error path.
//   2. With stderr empty, the mapper falls back to Node's generic exec wrapper message,
//      so the string it pattern-matches against is literally
//      "Command failed: git commit -m ..." — which of course matches none of its cases,
//      and is then shown to the user verbatim.
//
// Its own regex would also miss this case even if it read stdout: git says "no changes
// added to commit" here, while the pattern looks for "nothing to commit".
//
// FIXED IN 0.1.0, by addressing both halves: runGit() now keeps stdout on the error path,
// describeGitError() matches against stdout and stderr combined, and the NOTHING_TO_COMMIT
// pattern covers all three of git's wordings ("nothing to commit", "no changes added to
// commit", "nothing added to commit but untracked files present"). 0.1.0 also adds a
// git:stageAll IPC behind a "No staged changes. Stage all and commit?" prompt, so the user
// has a way forward rather than only a clearer refusal.
//
// Live regression guard now. Still do not "fix" this test by pre-staging the file — the
// unstaged state is the whole point.
test('committing with nothing staged either succeeds or shows an actionable error', async () => {
  const baselineSha = git(['rev-parse', 'HEAD']);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    const sourceControl = new SourceControlPanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();

    const marker = `Edited by workspace.spec.ts at ${Date.now()}`;
    await editReadmeAndSave(window, workspace, marker);

    await sourceControl.commit(`Test commit: ${marker}`);
    await window.waitForTimeout(2000);

    const newSha = git(['rev-parse', 'HEAD']);
    if (newSha !== baselineSha) {
      return; // auto-staged and committed — acceptable, nothing more to check
    }
    // Read the panel's own status line — that is the only place a user is told why.
    const shown = (await sourceControl.statusMessage.textContent()) ?? '';
    expect(
      shown,
      `commit failed with no actionable reason shown to the user (UI said: "${shown}")`
    ).toMatch(/staged|nothing to commit|no changes/i);
  } finally {
    await closeCatalaseWithin(app);
    git(['reset', '--hard', baselineSha]);
  }
});
