import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  launchCatalase,
  launchCatalaseWithFolder,
  closeCatalaseWithin,
  stubOpenFolderDialog,
} from '../fixtures/electron-app';
import { getLastOpenedRoot, setLastOpenedRoot } from '../fixtures/preferences';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * Reopening the last folder on launch — new in 1.0.0 (workspace.js rememberLastOpenedRoot /
 * getLastOpenedRoot, main.js openWorkspaceFromArgvOrLastSession), persisted as
 * workspace.lastOpenedRoot in catalase-preferences.json.
 *
 * The release notes list it as a bug fix ("Catalase never remembered which folder you had
 * open"). It also changed the ground under this whole suite: see fixtures/preferences.ts
 * for why every other launch now clears the remembered folder first. These tests are the
 * only ones that opt out of that, with keepLastOpenedFolder.
 *
 * The contract the source sets out, and what each test pins:
 *   - a folder opened by EITHER route (argv or the Open Folder dialog) is remembered;
 *   - a plain launch reopens it;
 *   - an explicit folder argument beats the remembered one;
 *   - a remembered folder that no longer exists falls back to the ordinary no-folder
 *     start, rather than surfacing an error before the user has done anything.
 *
 * Folders are throwaway temp dirs with a uniquely named marker file, so a tree row can only
 * be visible if THAT folder is the one open.
 */

function tempWorkspace(name: string): { dir: string; marker: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `catalase-persist-${name}-`)));
  const marker = `${name}-marker.txt`;
  fs.writeFileSync(path.join(dir, marker), `${name}\n`, 'utf-8');
  return { dir, marker };
}

/** Best effort: ai-backend can hold handles on a folder it indexed (see git-error-mapping). */
function rmBestEffort(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for the OS temp sweep; cleanup must never decide a result.
  }
}

const samePath = (a: string | null, b: string) =>
  a !== null && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

test('a folder opened via argv is reopened on the next plain launch', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const ws = tempWorkspace('argv-remembered');
  try {
    const first = await launchCatalaseWithFolder(ws.dir);
    try {
      await new OnboardingModal(first.window).dismissIfPresent();
      await expect(new WorkspacePanel(first.window).fileTreeItem(ws.marker)).toBeVisible({ timeout: 30_000 });
    } finally {
      await closeCatalaseWithin(first.app);
    }

    expect(samePath(getLastOpenedRoot(), ws.dir), `lastOpenedRoot was ${getLastOpenedRoot()}`).toBe(true);

    const second = await launchCatalase({ keepLastOpenedFolder: true });
    try {
      await new OnboardingModal(second.window).dismissIfPresent();
      await expect(
        new WorkspacePanel(second.window).fileTreeItem(ws.marker),
        'a launch with no argument should reopen the remembered folder'
      ).toBeVisible({ timeout: 30_000 });
    } finally {
      await closeCatalaseWithin(second.app);
    }
  } finally {
    rmBestEffort(ws.dir);
  }
});

/**
 * The dialog route is a separate call site (pickWorkspaceFolder) from the argv route
 * (setWorkspaceRoot), and each calls rememberLastOpenedRoot independently — so each needs
 * its own check. This is the route real users take.
 */
test('a folder opened via the Open Folder dialog is remembered too', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const ws = tempWorkspace('dialog-remembered');
  try {
    const { app, window } = await launchCatalase();
    try {
      await new OnboardingModal(window).dismissIfPresent();
      await stubOpenFolderDialog(app, ws.dir);
      const workspace = new WorkspacePanel(window);
      await workspace.openFolderButton.click();
      await expect(workspace.fileTreeItem(ws.marker)).toBeVisible({ timeout: 30_000 });
    } finally {
      await closeCatalaseWithin(app);
    }
    expect(samePath(getLastOpenedRoot(), ws.dir), `lastOpenedRoot was ${getLastOpenedRoot()}`).toBe(true);
  } finally {
    rmBestEffort(ws.dir);
  }
});

test('an explicit folder argument wins over the remembered folder', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const remembered = tempWorkspace('remembered');
  const explicit = tempWorkspace('explicit');
  try {
    setLastOpenedRoot(remembered.dir);
    const { app, window } = await launchCatalaseWithFolder(explicit.dir, { keepLastOpenedFolder: true });
    try {
      await new OnboardingModal(window).dismissIfPresent();
      const tree = new WorkspacePanel(window);
      await expect(tree.fileTreeItem(explicit.marker)).toBeVisible({ timeout: 30_000 });
      await expect(tree.fileTreeItem(remembered.marker)).toBeHidden();
    } finally {
      await closeCatalaseWithin(app);
    }
    // ...and the explicit folder becomes the new remembered one.
    expect(samePath(getLastOpenedRoot(), explicit.dir), `lastOpenedRoot was ${getLastOpenedRoot()}`).toBe(true);
  } finally {
    rmBestEffort(remembered.dir);
    rmBestEffort(explicit.dir);
  }
});

/**
 * Set directly in the preferences file rather than by deleting a folder the app had open:
 * on Windows the backend can keep handles on an indexed folder after the app quits, so
 * "delete it, then relaunch" is not reliably achievable. What is under test is the startup
 * validation, and a path that does not exist exercises exactly that.
 */
test('a remembered folder that no longer exists falls back to the no-folder start', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const gone = path.join(os.tmpdir(), `catalase-persist-gone-${Date.now()}`);
  setLastOpenedRoot(gone);

  const { app, window } = await launchCatalase({ keepLastOpenedFolder: true });
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toBeVisible({ timeout: 30_000 });
    await expect(new WorkspacePanel(window).openFolderButton).toBeVisible({ timeout: 15_000 });
    // The Open Folder button is visible whether or not a folder is open, so it cannot prove
    // the fallback on its own. An empty tree does -- checked after the app has had time to
    // push a root to the renderer (it re-sends on did-finish-load), so this is not a
    // negative assertion passing merely because it ran early.
    await window.waitForTimeout(5_000);
    await expect(
      window.locator('li.file-tree-entry'),
      'a stale remembered folder should leave the app at its ordinary no-folder start'
    ).toHaveCount(0);
  } finally {
    await closeCatalaseWithin(app);
  }
});
