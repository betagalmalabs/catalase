import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalase, launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { setLastOpenedRoot } from '../fixtures/preferences';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * New Project and Close Folder.
 *
 * Both arrived between 1.0.10 and 1.0.12 (main-process handlers `workspace:newProject`,
 * `workspace:pickParentDir` and `workspace:closeFolder`, with matching preload methods and
 * File-menu entries), and neither appears in FEATURE_SUMMARY_1.0.12.md, USER_GUIDE_1.0.12.md
 * or RELEASE_NOTES_1.0.12.md. Tested because they ship, not because they were announced.
 *
 * Driven through the preload API rather than the native directory dialog: `pickParentDir`
 * opens a real OS dialog that a test cannot answer, but it only chooses the PARENT path,
 * which is the part a test can supply itself. What is under test is what happens after that
 * choice -- the folder being created and opened -- so nothing meaningful is stubbed away.
 *
 * Everything is created under a fresh temp directory and removed afterwards.
 */

let scratch: string;

test.beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-newproject-'));
});

/**
 * Cleanup must never fail the test.
 *
 * Opening a folder makes the backend index it and keep `.catalase/repomap.db` open, and the
 * backend is shared and outlives the app, so removing the directory straight after a quit
 * hits EPERM on Windows. That is housekeeping, not a defect in the app -- reporting it as a
 * test failure hid three passing assertions behind a red result. Retry briefly, then leave
 * it for the OS temp sweep and say so.
 */
test.afterEach(async () => {
  // Clear the remembered folder immediately, rather than leaving it to global teardown.
  // This file is the only one that opens a folder under the OS temp directory, and on
  // 1.0.12 a run that ended without teardown left that temp path in the tester's real
  // preferences -- and then poisoned the sidecar meant to repair exactly that. The fixture
  // now refuses temp paths too, but not persisting one in the first place is cheaper.
  setLastOpenedRoot(null);

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  console.warn(`[new-project] could not remove ${scratch} (still held); left for the temp sweep`);
});

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#global-toolbar')).toBeVisible({ timeout: 30_000 });
}

test('New Project creates the folder on disk and opens it', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    const result = await window.evaluate(
      ([parent, name]) => (window as any).catalase.workspace.newProject(parent, name),
      [scratch, 'harbour-demo'] as const
    );

    expect(result?.error, `newProject reported: ${JSON.stringify(result?.error)}`).toBeFalsy();
    const created = path.join(scratch, 'harbour-demo');
    expect(fs.existsSync(created), 'the project folder should exist on disk').toBe(true);
    expect(
      path.resolve(String(result.root)),
      'it should hand back the folder it made, so the caller can open it'
    ).toBe(path.resolve(created));
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Creating over something that already exists is the case most likely to lose work, so it is
 * asserted explicitly rather than left to the happy path. The Explorer already refuses to
 * overwrite on create/rename; New Project should not be a way around that.
 */
test('New Project refuses a name that is already taken instead of overwriting it', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const occupied = path.join(scratch, 'taken');
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'keep.txt'), 'must survive');

  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    const result = await window.evaluate(
      ([parent, name]) => (window as any).catalase.workspace.newProject(parent, name),
      [scratch, 'taken'] as const
    );

    testInfo.annotations.push({
      type: 'measured',
      description: `newProject onto an existing folder returned: ${JSON.stringify(result)}`,
    });
    expect(result?.error, 'creating onto an existing folder should be refused').toBeTruthy();
    expect(
      fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8'),
      'and the existing contents must be untouched'
    ).toBe('must survive');
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The folder is opened with the CLI argument, not `workspace.openFolder()`.
 *
 * `openFolder()` takes no arguments and opens the native directory dialog, which a test
 * cannot answer -- calling it with a path does not "open that path", it just blocks until
 * the test times out, which is exactly what happened when this was first written. The CLI
 * argument is the supported way to start on a known folder.
 *
 * The assertion is on the observable state (the tree's root label and the git panel), since
 * the preload exposes no `getRoot()` to ask directly.
 */
test('Close Folder returns the app to the no-folder state', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const project = path.join(scratch, 'to-close');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'hello.txt'), 'hi');

  const { app, window } = await launchCatalaseWithFolder(project);
  try {
    await ready(window);
    await expect(
      window.locator('#file-tree-root-label'),
      'precondition: the folder should be open'
    ).toContainText('to-close', { timeout: 30_000 });

    await window.evaluate(() => (window as any).catalase.workspace.closeFolder());

    await expect(
      window.locator('#file-tree-root-label'),
      'Close Folder should clear the open project from the tree'
    ).not.toContainText('to-close', { timeout: 15_000 });

    const gitAfter = await window.evaluate(() => (window as any).catalase.workspace.gitStatus());
    testInfo.annotations.push({
      type: 'measured',
      description: `gitStatus() after Close Folder: ${JSON.stringify(gitAfter)?.slice(0, 200)}`,
    });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The About data behind Settings > About. Worth an assertion because it is the one place a
 * user can confirm which build they are running, and a wrong number there is the kind of
 * thing that derails every later bug report.
 */
test('About reports the running version', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    const info = await window.evaluate(() => (window as any).catalase.getAppInfo());
    testInfo.annotations.push({ type: 'measured', description: `getAppInfo: ${JSON.stringify(info)}` });

    // Semver with an OPTIONAL prerelease suffix. This was /^\d+\.\d+\.\d+$/ and rejected
    // "0.0.1-alpha", the version line this release resets to. Same change as
    // backend-api.spec.ts's /health assertion; what is being protected is that About reports
    // a version at all, not its exact shape.
    expect(String(info.version), 'About should report a version').toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(info.electron, 'and the Electron runtime it is on').toBeTruthy();
  } finally {
    await closeCatalaseWithin(app);
  }
});
