import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATALASE_EXE,
  launchCatalase,
  launchCatalaseWithFolder,
  closeCatalaseWithin,
} from '../fixtures/electron-app';
import { setLastOpenedRoot } from '../fixtures/preferences';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { SourceControlPanel } from '../page-objects/SourceControlPanel';
import { OnboardingModal } from '../page-objects/OnboardingModal';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

/**
 * `Catalase.exe <folder>` — new in 0.1.0 (main/main.js, openWorkspaceFromArgv).
 *
 * Worth its own spec for two reasons.
 *
 * First, it is now this suite's main way of opening a workspace. Every other spec used to
 * reach into the main process with app.evaluate() and monkey-patch Electron's `dialog`
 * module, because a native folder dialog is not clickable from Playwright. That stub
 * works, but it is grey-box and exercises a path no user has. The CLI argument is a real,
 * supported entry point — and the app's own comment names automation harnesses as the
 * motivation for adding it. If it breaks, a large part of this suite quietly stops
 * testing what it claims to, so it gets its own direct coverage rather than being trusted
 * implicitly.
 *
 * Second, the argument parsing has edge cases the app chose deliberately: Electron's own
 * switches (leading "--") are skipped, and the first argument that exists on disk as a
 * directory wins. Those choices are only safe if they hold.
 */

test('a folder passed on the command line opens without the native dialog', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await new OnboardingModal(window).dismissIfPresent();

    await expect(
      new WorkspacePanel(window).fileTreeItem('README.txt'),
      'the workspace passed on argv should be open, with no Open Folder click'
    ).toBeVisible({ timeout: 30_000 });

    await testInfo.attach('argv-opened-workspace', {
      body: await window.screenshot(),
      contentType: 'image/png',
    });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The CLI path must reach the same state the dialog does, not a half-open one.
 *
 * `openWorkspaceFromArgv` sets the root through `workspace.setWorkspaceRoot()` and then
 * pushes `workspace:root-changed` to the renderer, which is a different route into the
 * app's state than `pickWorkspaceFolder()`. A root that the file tree honours but the git
 * layer does not would be a genuinely confusing half-open workspace — and the Source
 * Control panel failing to populate on folder-open was a real 0.0.4 bug, so this is the
 * exact combination worth pinning.
 */
test('a workspace opened via argv is fully open, including git', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(new WorkspacePanel(window).fileTreeItem('README.txt')).toBeVisible({ timeout: 30_000 });

    const sc = new SourceControlPanel(window);
    await expect(sc.branchSelect, 'git should see the same root the tree does').toHaveValue('master', {
      timeout: 30_000,
    });
    await expect(sc.statusMessage).not.toHaveText(/No folder is open/i, { timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * A path that is not a usable folder must leave the app running and workspace-less, not
 * half-open and not crashed. The app logs WORKSPACE_ARGV_REJECTED and carries on; the
 * observable contract is simply that it still starts normally.
 */
test('a non-directory argument is ignored and the app still starts', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const notADir = path.join(os.tmpdir(), `catalase-argv-not-a-dir-${Date.now()}.txt`);
  fs.writeFileSync(notADir, 'not a folder\n', 'utf-8');

  // Launched directly (not via the fixture), so clear the remembered folder by hand. In
  // 1.0.0 a rejected argument falls back to the LAST folder opened, so without this the
  // previous test's fixture reopens and the assertion below fails for the wrong reason.
  setLastOpenedRoot(null);
  const app = await electron.launch({ executablePath: CATALASE_EXE, args: [notADir] });
  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    await new OnboardingModal(window).dismissIfPresent();

    // It should start cleanly...
    await expect(window.locator('#chat-status')).toBeVisible({ timeout: 30_000 });
    // ...and not have pretended the file was a workspace.
    await expect(
      new WorkspacePanel(window).fileTreeItem('README.txt'),
      'a file passed as a workspace must not open the fixture tree'
    ).toBeHidden();
  } finally {
    fs.rmSync(notADir, { force: true });
    await closeCatalaseWithin(app);
  }
});

/**
 * Launching with no argument at all must still be the ordinary no-workspace start — the
 * argv scan walks `process.argv.slice(1)`, which under Playwright contains Electron's own
 * switches, so "skip anything starting with --" is load-bearing. If that check regressed,
 * the app would try to treat a switch as a folder on every single launch.
 */
test('launching with no folder argument leaves the app in its normal no-workspace state', async ({}, testInfo) => {
  testInfo.setTimeout(180_000);
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toBeVisible({ timeout: 30_000 });
    await expect(new WorkspacePanel(window).openFolderButton).toBeVisible({ timeout: 15_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});
