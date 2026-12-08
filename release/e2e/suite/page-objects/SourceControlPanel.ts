import type { Page } from '@playwright/test';

/**
 * Left-panel Source Control section.
 *
 * Rewritten for Catalase 0.0.4 (2026-09-09). 0.0.1 exposed only a commit message box,
 * "Generate" and "Commit"; 0.0.4's git panel adds per-file Stage/Unstage/Discard actions,
 * a branch switcher, a diff overlay with an AI "Explain this diff" action, and a status
 * message line. Selector ids and button titles come from the 0.0.4 renderer bundle and
 * were confirmed against the running app.
 *
 * FOUR CONFIRMED BUGS live here — see documents/Findings.md, "0.0.4 assessment":
 *
 * 1. Commit STILL does not auto-stage (`gitPanel.commit()` runs a plain `git commit -m`).
 *    `stageFile()` must be called first, exactly as in 0.0.1.
 * 2. The "nothing staged" error is still unactionable, but for a NEW and more specific
 *    reason than in 0.0.1: 0.0.4 added a `describeGitError()` mapper with a dedicated
 *    NOTHING_TO_COMMIT case, but it only inspects git's STDERR — and git prints
 *    "no changes added to commit" to STDOUT. So the branch never fires and the user still
 *    sees Node's generic "Command failed: git commit -m <message>" wrapper.
 * 3. The panel does not populate when a folder is opened — branch picker and all three
 *    file lists stay empty until the user clicks ⟳ manually, even though the main process
 *    already has the data (direct IPC returns the branch and changed files immediately).
 *    Every method here that needs populated lists therefore needs `refresh()` first; see
 *    `openAndRefresh()`.
 * 4. `statusMessage` still reads "No folder is open." even after a refresh has
 *    successfully populated the branch picker and file lists.
 */
export class SourceControlPanel {
  constructor(private readonly window: Page) {}

  get commitMessageBox() {
    return this.window.locator('#git-commit-message');
  }

  get generateButton() {
    return this.window.locator('#git-generate-msg-btn');
  }

  get commitButton() {
    return this.window.locator('#git-commit-btn');
  }

  /** Single-line status/error text under the commit box (`#git-status-msg`). */
  get statusMessage() {
    return this.window.locator('#git-status-msg');
  }

  // --- 1.0.0: session branch / push / create PR (each opens a text prompt first) ---

  get newSessionBranchButton() {
    return this.window.locator('#git-new-session-branch-btn');
  }

  get pushButton() {
    return this.window.locator('#git-push-btn');
  }

  get createPrButton() {
    return this.window.locator('#git-create-pr-btn');
  }

  get refreshButton() {
    return this.window.locator('#git-refresh-btn');
  }

  /** Branch `<select>` — new in 0.0.4 (git:listBranches / git:checkoutBranch). */
  get branchSelect() {
    return this.window.locator('#git-branch-select');
  }

  get stagedList() {
    return this.window.locator('#git-staged-list');
  }

  get unstagedList() {
    return this.window.locator('#git-unstaged-list');
  }

  get untrackedList() {
    return this.window.locator('#git-untracked-list');
  }

  // --- diff overlay (new in 0.0.4) ---

  get diffOverlay() {
    return this.window.locator('#git-diff-overlay');
  }

  get diffTitle() {
    return this.window.locator('#git-diff-title');
  }

  get diffCloseButton() {
    return this.window.locator('#git-diff-close');
  }

  get explainDiffButton() {
    return this.window.locator('#git-diff-explain-btn');
  }

  get diffExplanation() {
    return this.window.locator('#git-diff-explanation');
  }

  unstagedFileRow(fileName: string) {
    return this.unstagedList.locator('li').filter({ hasText: fileName });
  }

  stagedFileRow(fileName: string) {
    return this.stagedList.locator('li').filter({ hasText: fileName });
  }

  untrackedFileRow(fileName: string) {
    return this.untrackedList.locator('li').filter({ hasText: fileName });
  }

  /**
   * Must be called before `commit()` — see the class-level bug note. 0.0.4 gives each row
   * button a real `title`, so this no longer has to guess by DOM order the way the 0.0.1
   * version did (`.getByRole('button').first()`).
   */
  async stageFile(fileName: string): Promise<void> {
    await this.unstagedFileRow(fileName).getByTitle('Stage').click();
  }

  async unstageFile(fileName: string): Promise<void> {
    await this.stagedFileRow(fileName).getByTitle('Unstage').click();
  }

  /** Discard is destructive and confirms via a native `window.confirm` — the caller must
   * install a dialog handler (`window.on('dialog', d => d.accept())`) before calling. */
  async discardFile(fileName: string): Promise<void> {
    await this.unstagedFileRow(fileName).getByTitle('Discard changes').click();
  }

  async openDiff(fileName: string): Promise<void> {
    await this.unstagedFileRow(fileName).click();
  }

  async switchBranch(branch: string): Promise<void> {
    await this.branchSelect.selectOption(branch);
  }

  /**
   * Clicks ⟳ and waits for the panel to actually populate.
   *
   * Needed by every test that reads the file lists, because of bug 3 above: opening a
   * folder leaves this panel empty until refreshed by hand. Tests that are ABOUT that bug
   * (rather than about some other feature) must not call this — see
   * tests/git-panel.spec.ts.
   */
  async refresh(): Promise<void> {
    await this.refreshButton.click();
    await this.branchSelect.locator('option').first().waitFor({ state: 'attached' });
  }

  async generateCommitMessage(): Promise<void> {
    await this.generateButton.click();
  }

  /** Does NOT stage files — call `stageFile()` first (see class-level bug note). */
  async commit(message?: string): Promise<void> {
    if (message) {
      await this.commitMessageBox.fill(message);
    }
    await this.commitButton.click();
  }
}
