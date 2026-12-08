import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { clickMenuItem, menuAccelerator } from '../fixtures/menu';

/**
 * 1.0.27's tab work: the new "Reopen last closed tab" button, and the fix for closing a
 * preview tab as the only open tab.
 *
 * WHAT "FILE-BACKED" MEANS HERE, because it is the whole contract of the reopen button. The
 * build records a reopenable path only for tabs that map to a real file: untitled buffers
 * and the Browser preview tab (which has a URL, not a path) are deliberately excluded, and
 * a `preview:md:`/`preview:pdf:`/`preview:docx:` style key has its prefix stripped back to
 * the underlying file path. Reopening a remembered file also clears the memory, so the
 * button is a one-shot, not a stack. These tests assert all of that, because "the button
 * exists and is clickable" would pass on a button that reopened the wrong thing.
 */

test.describe.configure({ timeout: 240_000 });

let workspace: string;

test.beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-tabs-'));
  fs.writeFileSync(path.join(workspace, 'alpha.py'), 'print("alpha")\n', 'utf-8');
  fs.writeFileSync(path.join(workspace, 'beta.py'), 'print("beta")\n', 'utf-8');
  fs.writeFileSync(
    path.join(workspace, 'notes.md'),
    '# Notes heading\n\nSome **body** text for the preview.\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(workspace, 'page.html'),
    '<!doctype html><title>Fixture</title><h1>Fixture page</h1>\n',
    'utf-8'
  );
});

test.afterAll(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    /* %TEMP% gets reclaimed by the OS */
  }
});

interface TabState {
  tabs: string[];
  previewVisible: boolean;
  editorVisible: boolean;
  previewContentLength: number;
  reopenHidden: boolean;
}

/**
 * Reads visibility from rendered geometry, not just from the class attribute.
 *
 * The 1.0.26 defect was precisely that the tab disappeared from the model while the preview
 * panel stayed painted on screen, so "is the class set" and "can the user see it" came
 * apart. Measuring the box is what distinguishes them.
 */
async function tabState(window: Page): Promise<TabState> {
  return window.evaluate(() => {
    const box = (id: string) => {
      const el = document.getElementById(id);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return {
      tabs: Array.from(document.querySelectorAll('.editor-tab')).map((t) =>
        ((t as HTMLElement).innerText || '').replace(/\s*×\s*$/, '').trim()
      ),
      previewVisible: box('preview-host'),
      editorVisible: box('editor'),
      previewContentLength: document.getElementById('preview-content')?.innerHTML.length ?? -1,
      reopenHidden: (document.getElementById('reopen-last-tab-btn') as HTMLElement | null)?.hidden ?? true,
    };
  });
}

async function openApp(folder: string) {
  const launched = await launchCatalaseWithFolder(folder);
  await new OnboardingModal(launched.window).dismissIfPresent();
  await expect(
    launched.window.locator('li.file-tree-entry').filter({ hasText: 'alpha.py' })
  ).toBeVisible({ timeout: 90_000 });
  return launched;
}

/** Closes tabs via each tab's own × until only the one matching `keep` is left. */
async function closeAllTabsExcept(window: Page, keep: RegExp): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const state = await tabState(window);
    if (state.tabs.length <= 1) return;
    const victim = state.tabs.findIndex((t) => !keep.test(t));
    if (victim === -1) return;
    await window.locator('.editor-tab').nth(victim).locator('.editor-tab-close').click();
    await expect
      .poll(async () => (await tabState(window)).tabs.length, { timeout: 15_000 })
      .toBeLessThan(state.tabs.length);
  }
}

test('the reopen button appears only once something file-backed has been closed', async ({}, testInfo) => {
  const { app, window } = await openApp(workspace);
  try {
    const panel = new WorkspacePanel(window);
    const reopen = window.locator('#reopen-last-tab-btn');

    await expect(reopen, 'nothing has been closed yet, so there is nothing to reopen').toBeHidden();

    await panel.fileTreeItem('alpha.py').click();
    await expect.poll(async () => (await tabState(window)).tabs.join('|'), { timeout: 30_000 })
      .toContain('alpha.py');
    // Still nothing CLOSED — merely opening a tab must not arm the button.
    await expect(reopen, 'opening a tab is not closing one').toBeHidden();

    await panel.fileTreeItem('beta.py').click();
    await expect.poll(async () => (await tabState(window)).tabs.join('|'), { timeout: 30_000 })
      .toContain('beta.py');

    // Close alpha.py specifically, then check the button reopens THAT file.
    const idx = (await tabState(window)).tabs.findIndex((t) => t.includes('alpha.py'));
    expect(idx, 'precondition: alpha.py should have a tab').toBeGreaterThanOrEqual(0);
    await window.locator('.editor-tab').nth(idx).locator('.editor-tab-close').click();

    await expect(reopen, 'closing a file-backed tab arms the reopen button').toBeVisible({
      timeout: 15_000,
    });
    await expect.poll(async () => (await tabState(window)).tabs.join('|'), { timeout: 15_000 })
      .not.toContain('alpha.py');

    await reopen.click();
    await expect
      .poll(async () => (await tabState(window)).tabs.join('|'), { timeout: 30_000 })
      .toContain('alpha.py');

    const after = await tabState(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `after reopen: tabs=[${after.tabs.join(', ')}], reopenHidden=${after.reopenHidden}`,
    });

    await expect(
      reopen,
      'the memory is one-shot: once the file is back, there is nothing left to reopen'
    ).toBeHidden({ timeout: 15_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * The reopen button is documented as bringing back a "file-backed tab (a regular file, or a
 * Word/Excel/PowerPoint/PDF/image/Markdown preview)". The Browser preview is not in that
 * list and has no path, so closing it must leave the button alone rather than arming it
 * with something it cannot reopen.
 */
test('closing the Browser preview does not arm the reopen button', async ({}, testInfo) => {
  const { app, window } = await openApp(workspace);
  try {
    const reopen = window.locator('#reopen-last-tab-btn');
    await expect(reopen).toBeHidden();

    await window.locator('#open-browser-tab-btn').click();
    await expect
      .poll(async () => (await tabState(window)).tabs.join('|').toLowerCase(), { timeout: 60_000 })
      .toContain('browser');

    await closeAllTabsExcept(window, /browser/i);
    const before = await tabState(window);
    expect(before.tabs.length, 'precondition: the Browser tab is the only tab').toBe(1);

    await window.locator('.editor-tab').first().locator('.editor-tab-close').click();
    await expect.poll(async () => (await tabState(window)).tabs.length, { timeout: 15_000 }).toBe(0);

    const after = await tabState(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `after closing Browser: tabs=${after.tabs.length}, reopenHidden=${after.reopenHidden}`,
    });
    await expect(
      reopen,
      'the Browser preview has a URL rather than a file path, so it is not reopenable'
    ).toBeHidden();
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * 1.0.27's headline tab fix, and the most clearly user-visible one.
 *
 * MEASURED SIDE BY SIDE, same temporary workspace, same actions, driving File > Close Tab
 * (the real Ctrl+W accelerator path) with the preview as the only open tab:
 *
 *                              tabs   preview panel   editor      preview content
 *   1.0.26  markdown preview    []     VISIBLE         hidden      93 chars still there
 *   1.0.26  browser preview     []     VISIBLE         hidden      127 chars still there
 *   1.0.27  markdown preview    []     hidden          VISIBLE     cleared
 *   1.0.27  browser preview     []     hidden          VISIBLE     cleared
 *
 * So on 1.0.26 the tab really did close and the panel really did stay on screen, frozen,
 * with the editor never coming back — "a dead, frozen preview with nothing else reachable",
 * exactly as the 1.0.27 notes describe it.
 *
 * The fix is three lines in the "that was the last tab" branch of closeTab, which previously
 * nulled the active key and cleared the editor model but never re-hid the preview host,
 * never un-hid the editor and never cleared the preview content.
 *
 * Note it is BROADER than documented: the release notes and feature summary both describe
 * this as the Browser preview tab only, but the same branch (and the same fix) covers the
 * Markdown, PDF, image and Office previews, which were equally affected.
 */
test('closing a preview tab as the only tab brings the editor back', async ({}, testInfo) => {
  const { app, window } = await openApp(workspace);
  try {
    // Case 1: the Markdown preview.
    await new WorkspacePanel(window).fileTreeItem('notes.md').click();
    await expect(window.locator('#open-md-preview-btn')).toBeVisible({ timeout: 30_000 });
    await window.locator('#open-md-preview-btn').click();
    await expect
      .poll(async () => (await tabState(window)).previewVisible, { timeout: 60_000 })
      .toBe(true);

    await closeAllTabsExcept(window, /md:/i);
    expect((await tabState(window)).tabs.length, 'precondition: preview is the only tab').toBe(1);

    await window.locator('.editor-tab').first().locator('.editor-tab-close').click();
    await expect.poll(async () => (await tabState(window)).tabs.length, { timeout: 15_000 }).toBe(0);

    const afterMd = await tabState(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `markdown preview closed: previewVisible=${afterMd.previewVisible}, editorVisible=${afterMd.editorVisible}, previewContentLength=${afterMd.previewContentLength}`,
    });
    expect(afterMd.previewVisible, 'the preview panel must not stay on screen').toBe(false);
    expect(afterMd.editorVisible, 'the editor must come back').toBe(true);
    expect(afterMd.previewContentLength, 'the stale preview content must be cleared').toBe(0);

    // Case 2: the Browser preview, which is the case the release notes name.
    await window.locator('#open-browser-tab-btn').click();
    await expect
      .poll(async () => (await tabState(window)).previewVisible, { timeout: 60_000 })
      .toBe(true);
    await closeAllTabsExcept(window, /browser/i);
    expect((await tabState(window)).tabs.length).toBe(1);

    await window.locator('.editor-tab').first().locator('.editor-tab-close').click();
    await expect.poll(async () => (await tabState(window)).tabs.length, { timeout: 15_000 }).toBe(0);

    const afterBrowser = await tabState(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `browser preview closed: previewVisible=${afterBrowser.previewVisible}, editorVisible=${afterBrowser.editorVisible}, previewContentLength=${afterBrowser.previewContentLength}`,
    });
    expect(afterBrowser.previewVisible).toBe(false);
    expect(afterBrowser.editorVisible).toBe(true);
    expect(afterBrowser.previewContentLength).toBe(0);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Ctrl+W on a preview tab.
 *
 * Driven as the MenuItem rather than as a keypress, and that is not a shortcut taken for
 * convenience — it is the only honest way to test this. Ctrl+W's sole registration outside
 * Monaco is `accelerator: 'CmdOrCtrl+W'` on File > Close Tab, and Electron resolves menu
 * accelerators itself, before and independently of the renderer. A CDP-injected key event
 * never reaches that table, so `window.keyboard.press('Control+w')` would report a failure
 * that no user can experience. See fixtures/menu.ts.
 *
 * The accelerator's presence is asserted explicitly, so that removing it — which WOULD break
 * Ctrl+W for every tab, since 1.0.27's renderer has no window-level Ctrl+W handler of its
 * own, only Monaco's editor-scoped `addCommand` — fails here rather than silently.
 */
test('Ctrl+W is registered app-wide and closes a preview tab', async ({}, testInfo) => {
  const { app, window } = await openApp(workspace);
  try {
    const accel = await menuAccelerator(app, 'File', 'Close Tab');
    testInfo.annotations.push({
      type: 'measured',
      description: `File > Close Tab accelerator = ${JSON.stringify(accel)}`,
    });
    expect(
      accel,
      'Ctrl+W reaches preview tabs only through this menu accelerator — the renderer has no ' +
        'window-level handler for it'
    ).toBe('CmdOrCtrl+W');

    // Open a preview tab and give it focus, so the code editor is demonstrably not focused.
    await new WorkspacePanel(window).fileTreeItem('notes.md').click();
    await expect(window.locator('#open-md-preview-btn')).toBeVisible({ timeout: 30_000 });
    await window.locator('#open-md-preview-btn').click();
    await expect
      .poll(async () => (await tabState(window)).previewVisible, { timeout: 60_000 })
      .toBe(true);

    const before = await tabState(window);
    const previewTabs = before.tabs.filter((t) => /md:/i.test(t)).length;
    expect(previewTabs, 'precondition: a markdown preview tab is open').toBe(1);

    expect(await clickMenuItem(app, 'File', 'Close Tab')).toMatchObject({ ok: true });

    await expect
      .poll(async () => (await tabState(window)).tabs.filter((t) => /md:/i.test(t)).length, {
        timeout: 20_000,
        message: 'Close Tab (Ctrl+W) should close the active preview tab',
      })
      .toBe(0);
  } finally {
    await closeCatalaseWithin(app);
  }
});
