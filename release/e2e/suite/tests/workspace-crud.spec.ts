import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

/**
 * File-tree create / rename / delete — new in 0.1.0 (main/workspace.js plus the four
 * workspace:* IPC handlers added in main/main.js, surfaced in the tree's right-click menu).
 *
 * The source calls this out as a spec gap: before 0.1.0 the tree could browse and open
 * files but never create, rename or delete one.
 *
 * WHAT IS TESTED WHERE, AND WHY
 *
 * The happy path is driven through the real UI (right-click, then the context menu),
 * because menu wiring is exactly the kind of thing that breaks silently — 0.0.4 shipped a
 * Marketplace menu item that did nothing for precisely that reason and nothing failed.
 *
 * The negative paths go through the preload API (window.catalase.workspace.*) instead.
 * That is the same contract the renderer itself consumes, and it is the only way to assert
 * on the app's own error CODES (ALREADY_EXISTS, NOT_FOUND, ...) rather than on whatever
 * toast text happens to be rendered this release. The codes are the stable interface here;
 * toast copy is not.
 *
 * Every test cleans up its own files in `finally`, because the fixture repo is shared with
 * the git specs and a stray untracked file changes what THEY see.
 */

type WorkspaceApi = {
  createFile: (dirPath: string, name: string) => Promise<{ path?: string; error?: { code: string } }>;
  createFolder: (dirPath: string, name: string) => Promise<{ path?: string; error?: { code: string } }>;
  renameEntry: (oldPath: string, newPath: string) => Promise<{ path?: string; error?: { code: string } }>;
  deleteEntry: (targetPath: string, isDirectory: boolean) => Promise<{ ok?: boolean; error?: { code: string } }>;
};

function ws(window: Page): WorkspaceApi {
  return {
    createFile: (dir, name) =>
      window.evaluate(([d, n]) => (window as any).catalase.workspace.createFile(d, n), [dir, name]),
    createFolder: (dir, name) =>
      window.evaluate(([d, n]) => (window as any).catalase.workspace.createFolder(d, n), [dir, name]),
    renameEntry: (oldPath, newPath) =>
      window.evaluate(([o, n]) => (window as any).catalase.workspace.renameEntry(o, n), [oldPath, newPath]),
    deleteEntry: (target, isDir) =>
      window.evaluate(
        ([t, d]) => (window as any).catalase.workspace.deleteEntry(t, d),
        [target, isDir] as [string, boolean]
      ),
  };
}

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  // Launched with the folder as a CLI argument, so the tree should populate on its own.
  await expect(new WorkspacePanel(window).fileTreeItem('README.txt')).toBeVisible({ timeout: 30_000 });
}

/**
 * The right-click menu is SPLIT by target, which is worth pinning because it is easy to
 * assume one menu serves both cases:
 *   - a FILE row offers Rename… / Delete
 *   - the tree BACKGROUND (the explorer panel itself) offers New File… / New Folder…
 * A directory row offers all four.
 *
 * Driven through the real UI on purpose. Menu wiring is the classic silent failure in this
 * app — 0.0.4 shipped a Marketplace menu item that did nothing because a channel was
 * missing from an allow-list, and absolutely nothing errored.
 */
test('right-clicking a file offers Rename and Delete', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);

    await new WorkspacePanel(window).fileTreeItem('README.txt').click({ button: 'right' });

    const menu = window.locator('.file-tree-context-menu');
    await expect(menu, 'right-clicking a file should open the tree context menu').toBeVisible({
      timeout: 10_000,
    });
    await testInfo.attach('file-context-menu', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });
    await expect(menu).toContainText('Rename');
    await expect(menu).toContainText('Delete');
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('right-clicking the tree background offers New File and New Folder', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);

    // Right-click empty space BELOW the last row, inside #file-tree-body -- that container
    // carries the create-only menu, while the rows inside it carry Rename/Delete.
    // Computed rather than hardcoded: a fixed offset would silently start landing on a row
    // as soon as the fixture gains a file.
    const target = await window.evaluate(() => {
      const body = document.querySelector('#file-tree-body') as HTMLElement | null;
      if (!body) return null;
      const bodyRect = body.getBoundingClientRect();
      const rows = Array.from(body.querySelectorAll('li.file-tree-entry')) as HTMLElement[];
      const lastBottom = rows.length
        ? rows[rows.length - 1].getBoundingClientRect().bottom
        : bodyRect.top;
      // The container hugs its content, so the only empty space is its bottom padding --
      // aim at the middle of whatever gap actually exists rather than a fixed offset.
      const gap = bodyRect.bottom - lastBottom;
      if (gap < 3) return null;
      return { x: bodyRect.width / 2, y: lastBottom + gap / 2 - bodyRect.top };
    });
    test.skip(
      target === null,
      'no empty space below the last row in #file-tree-body to right-click'
    );

    await window.locator('#file-tree-body').click({ button: 'right', position: target! });

    const menu = window.locator('.file-tree-context-menu');
    await expect(menu, 'right-clicking empty tree space should open a create menu').toBeVisible({
      timeout: 10_000,
    });
    await testInfo.attach('background-context-menu', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });
    await expect(menu).toContainText('New File');
    await expect(menu).toContainText('New Folder');
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('creating, renaming and deleting a file is reflected on disk', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const created = path.join(FIXTURE_FOLDER, 'crud-created.txt');
  const renamed = path.join(FIXTURE_FOLDER, 'crud-renamed.txt');
  for (const f of [created, renamed]) fs.rmSync(f, { force: true });

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    const api = ws(window);

    expect(await api.createFile(FIXTURE_FOLDER, 'crud-created.txt')).toMatchObject({ path: created });
    expect(fs.existsSync(created), 'created file should exist on disk').toBe(true);

    expect(await api.renameEntry(created, renamed)).toMatchObject({ path: renamed });
    expect(fs.existsSync(created), 'old name should be gone after rename').toBe(false);
    expect(fs.existsSync(renamed), 'new name should exist after rename').toBe(true);

    expect(await api.deleteEntry(renamed, false)).toMatchObject({ ok: true });
    expect(fs.existsSync(renamed), 'deleted file should be gone from disk').toBe(false);
  } finally {
    for (const f of [created, renamed]) fs.rmSync(f, { force: true });
    await closeCatalaseWithin(app);
  }
});

/**
 * Renaming ONTO an existing file must not silently destroy it.
 *
 * The OS rename() syscall overwrites the destination without complaint on both Windows and
 * POSIX, so the guard has to be in the app. 0.1.0 added an explicit existence check ahead
 * of fs.rename for exactly this reason, and its comment records the live repro: renaming
 * a.txt onto an existing b.txt succeeded and b.txt's content silently became a.txt's.
 *
 * This asserts BOTH halves — the refusal AND that the victim file's contents are untouched.
 * Checking only the error code would still pass if the write happened first and the error
 * came afterwards.
 */
test('renaming onto an existing file is refused instead of silently overwriting it', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const source = path.join(FIXTURE_FOLDER, 'crud-source.txt');
  const victim = path.join(FIXTURE_FOLDER, 'crud-victim.txt');
  fs.writeFileSync(source, 'source content\n', 'utf-8');
  fs.writeFileSync(victim, 'VICTIM CONTENT MUST SURVIVE\n', 'utf-8');

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);

    const result = await ws(window).renameEntry(source, victim);
    expect(result.error?.code, 'renaming onto an existing file must be refused').toBe('ALREADY_EXISTS');

    expect(
      fs.readFileSync(victim, 'utf-8'),
      'the existing file must not have been overwritten — that would be silent data loss'
    ).toBe('VICTIM CONTENT MUST SURVIVE\n');
    expect(fs.existsSync(source), 'the source file should still be there, un-renamed').toBe(true);
  } finally {
    for (const f of [source, victim]) fs.rmSync(f, { force: true });
    await closeCatalaseWithin(app);
  }
});

test('create/rename/delete report actionable error codes rather than raw errno strings', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const existing = path.join(FIXTURE_FOLDER, 'crud-existing.txt');
  fs.writeFileSync(existing, 'already here\n', 'utf-8');

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    const api = ws(window);

    expect(
      (await api.createFile(FIXTURE_FOLDER, 'crud-existing.txt')).error?.code,
      'creating over an existing file must not silently truncate it'
    ).toBe('ALREADY_EXISTS');
    expect(fs.readFileSync(existing, 'utf-8'), 'the existing file must be untouched').toBe(
      'already here\n'
    );

    expect(
      (await api.deleteEntry(path.join(FIXTURE_FOLDER, 'crud-does-not-exist.txt'), false)).error?.code
    ).toBe('NOT_FOUND');

    expect(
      (
        await api.renameEntry(
          path.join(FIXTURE_FOLDER, 'crud-missing.txt'),
          path.join(FIXTURE_FOLDER, 'crud-x.txt')
        )
      ).error?.code
    ).toBe('NOT_FOUND');
  } finally {
    fs.rmSync(existing, { force: true });
    await closeCatalaseWithin(app);
  }
});

test('a created folder can be deleted recursively with its contents', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const dir = path.join(FIXTURE_FOLDER, 'crud-dir');
  fs.rmSync(dir, { recursive: true, force: true });

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    const api = ws(window);

    expect(await api.createFolder(FIXTURE_FOLDER, 'crud-dir')).toMatchObject({ path: dir });
    expect(fs.statSync(dir).isDirectory()).toBe(true);

    // A non-empty directory is the case a plain rmdir would refuse.
    await api.createFile(dir, 'inner.txt');
    expect(fs.existsSync(path.join(dir, 'inner.txt'))).toBe(true);

    expect(await api.deleteEntry(dir, true)).toMatchObject({ ok: true });
    expect(fs.existsSync(dir), 'the folder and its contents should be gone').toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await closeCatalaseWithin(app);
  }
});

/**
 * 1.0.0 fix: the app's own `.catalase/` metadata folder (VCM snapshots, decision logs) is
 * no longer shown in the Explorer. Before, it rendered like a project folder and, with its
 * leading dot, sorted FIRST -- ahead of the user's actual files.
 *
 * Uses its own temp folder with a hand-made `.catalase/` rather than the shared fixture, so
 * the result does not depend on whether a VCM test happened to run first. A sibling
 * `.hidden-but-not-ours/` checks the filter is specific to `.catalase`, not "every
 * dot-folder": hiding the user's own dot-folders would be a different bug.
 */
test('the .catalase metadata folder is hidden from the file tree, other dot-folders are not', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-dotfolder-')));
  fs.mkdirSync(path.join(root, '.catalase', 'vcm'), { recursive: true });
  fs.writeFileSync(path.join(root, '.catalase', 'vcm', 'snapshot.json'), '{}', 'utf-8');
  fs.mkdirSync(path.join(root, '.hidden-but-not-ours'));
  fs.writeFileSync(path.join(root, 'visible.txt'), 'hello\n', 'utf-8');

  const { app, window } = await launchCatalaseWithFolder(root);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const tree = new WorkspacePanel(window);
    await expect(tree.fileTreeItem('visible.txt')).toBeVisible({ timeout: 30_000 });
    await expect(tree.fileTreeItem('.hidden-but-not-ours')).toBeVisible();
    await expect(
      window.locator('li.file-tree-entry').filter({ hasText: /^\s*\.catalase(?![\w-])/ }),
      'the app-internal .catalase folder should not be listed'
    ).toHaveCount(0);
  } finally {
    await closeCatalaseWithin(app);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ai-backend may still hold handles; leave it to the OS temp sweep.
    }
  }
});

/**
 * 1.0.0 fix: saving into a folder that does not exist used to report "File not found ...
 * The file may have been moved or deleted" -- backwards for a save, since nothing was ever
 * there. It now has its own FOLDER_NOT_FOUND code. Driven through the preload API because
 * the in-app Save As goes through a native dialog; the code is the contract.
 *
 * Also checks the READ side kept its original wording, since both share one mapper and the
 * fix is a flag on it: "opening a file that vanished" should still say FILE_NOT_FOUND.
 */
test('saving into a missing folder reports FOLDER_NOT_FOUND, not "file was moved or deleted"', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const missingDir = path.join(os.tmpdir(), `catalase-no-such-dir-${Date.now()}`);
  const target = path.join(missingDir, 'new-file.txt');

  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await ready(window);
    const result = await window.evaluate(
      (p) => (window as any).catalase.saveFile({ filePath: p, content: 'x' }),
      target
    );
    expect(result.saved).toBe(false);
    expect(result.error?.code).toBe('FOLDER_NOT_FOUND');
    expect(result.error?.message).not.toMatch(/moved or deleted/i);
    expect(fs.existsSync(missingDir), 'a failed save must not create the folder').toBe(false);

    const read = await window.evaluate(
      (p) => (window as any).catalase.openPath(p),
      path.join(FIXTURE_FOLDER, 'crud-never-existed.txt')
    );
    expect(read.error?.code, JSON.stringify(read)).toBe('FILE_NOT_FOUND');
  } finally {
    await closeCatalaseWithin(app);
  }
});
