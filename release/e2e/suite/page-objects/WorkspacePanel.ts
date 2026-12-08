import type { Page } from '@playwright/test';

/** Left explorer panel: Open Folder + center editor. Selectors from aria-snapshot.yaml (2026-09-03). */
export class WorkspacePanel {
  constructor(private readonly window: Page) {}

  get openFolderButton() {
    return this.window.getByRole('button', { name: 'Open Folder' });
  }

  /**
   * Monaco's hidden input-capture element (accessible name "Editor content...").
   * DON'T `.click()` this directly — it's literally covered by its own rendered text
   * layer, so Playwright's pointer-interception check fails (confirmed by trying). To
   * type: click `editorContent` instead (focuses this element internally), then use
   * `window.keyboard`. Its own `.value`/text is always empty either way — it's not where
   * rendered content lives (see `editorContent` for that).
   */
  get editorInput() {
    return this.window.getByRole('textbox', { name: /Editor content/i });
  }

  /** Monaco's actual rendered text (`.view-lines`). Read it, and click it to focus for
   * typing (see `editorInput` above) — don't `.fill()` it. */
  get editorContent() {
    return this.window.locator('.view-lines');
  }

  /**
   * A row in the FILE TREE specifically, scoped to `li.file-tree-entry`.
   *
   * It used to be a bare `getByRole('listitem')` filtered by text, which was unambiguous
   * only because of a bug: in 0.0.4 the Source Control panel stayed empty on folder-open,
   * so a changed file appeared in exactly one list. 0.1.0 fixed that, and the same
   * filename now legitimately matches twice — once as `li.file-tree-entry` in the
   * explorer and once as `li.git-file-entry` in Source Control — which Playwright
   * correctly reports as a strict-mode violation.
   *
   * Scoping by class rather than by ancestor because both lists are `<ul>`s of `<li>`s and
   * the class is what actually distinguishes them.
   */
  fileTreeItem(fileName: string) {
    return this.window.locator('li.file-tree-entry').filter({ hasText: fileName });
  }

  /** Call fixtures/electron-app.ts#stubOpenFolderDialog(app, folderPath) before this. */
  async openFolder(): Promise<void> {
    await this.openFolderButton.click();
  }
}
