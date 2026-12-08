import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  launchCatalase,
  launchCatalaseWithFolder,
  stubOpenFolderDialog,
  closeCatalaseWithin,
} from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { CONNECTED_TEXT, CONNECT_TIMEOUT_MS } from '../fixtures/status';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_FOLDER = path.resolve(__dirname, '../fixtures/sample-project');

/**
 * Default (global) chat context — new in 1.0.23, first delivered here in 1.0.26.
 *
 * The feature summary's claim, in full: "switch chat between your open project's context
 * and a folder-independent 'Default' context without closing the project or disturbing the
 * Explorer; auto-resets to Project context whenever a new folder opens, and always reflects
 * which context is actually in effect."
 *
 * That is four separate promises, and they are tested separately below, because three of
 * them could hold while the fourth silently did not:
 *   1. the toggle switches context,
 *   2. the Explorer and the open project are left alone when it does,
 *   3. opening a folder resets it to Project,
 *   4. the control always shows the context actually in effect.
 *
 * SELECTOR NOTE. The button carries no id — it is built in the renderer as
 * `button.chat-context-toggle` and appended to the chat header. Its state is readable
 * three ways, and this suite asserts on all three rather than just the label, because the
 * label is the part most likely to be "fixed" cosmetically if it ever drifts from the real
 * context: `.chat-context-global` is present only in Default context,
 * `.chat-context-forced` only when Default is forced by there being no folder open, and
 * `disabled` only in that same forced state.
 */

const TOGGLE = 'button.chat-context-toggle';

interface ToggleState {
  text: string;
  global: boolean;
  forced: boolean;
  disabled: boolean;
  title: string;
}

async function readToggle(window: import('@playwright/test').Page): Promise<ToggleState> {
  return window.locator(TOGGLE).evaluate((el) => ({
    text: el.textContent?.trim() ?? '',
    global: el.classList.contains('chat-context-global'),
    forced: el.classList.contains('chat-context-forced'),
    disabled: (el as HTMLButtonElement).disabled,
    title: el.getAttribute('title') ?? '',
  }));
}

test('with no folder open, chat is forced into the Default context and says so', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator(TOGGLE)).toBeVisible({ timeout: 20_000 });

    const state = await readToggle(window);

    // Forced, not merely selected: with no folder there is no project context to offer, so
    // the control must not pretend switching back is available.
    expect(state.global, 'no folder open should mean the Default context is in effect').toBe(true);
    expect(state.forced, 'Default should be marked as forced when no folder is open').toBe(true);
    expect(state.disabled, 'the toggle should not offer a switch it cannot perform').toBe(true);
    expect(state.text).toMatch(/default/i);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('with a folder open, chat starts in Project context and the toggle switches it', async () => {
  const { app, window } = await launchCatalaseWithFolder(FIXTURE_FOLDER);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const workspace = new WorkspacePanel(window);
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 20_000 });

    // Project is the default when a folder IS open.
    await expect
      .poll(async () => (await readToggle(window)).global, {
        message: 'a launch with a folder should start in Project context',
        timeout: 15_000,
      })
      .toBe(false);

    const before = await readToggle(window);
    expect(before.text).toMatch(/project/i);
    expect(before.disabled, 'with a folder open the switch is available').toBe(false);

    await window.locator(TOGGLE).click();

    const after = await readToggle(window);
    expect(after.global, 'clicking should move chat into the Default context').toBe(true);
    expect(after.text).toMatch(/default/i);
    // Switched by choice, not forced by a missing folder - the distinction the
    // `chat-context-forced` class exists to carry.
    expect(after.forced, 'a deliberate switch is not a forced one').toBe(false);
    expect(after.disabled, 'switching back must stay available').toBe(false);

    // Promise 2: the project is untouched. This is the part that would make the feature
    // actively harmful rather than merely broken, so it is asserted explicitly.
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible();

    // And back again, so the control is a toggle rather than a one-way door.
    await window.locator(TOGGLE).click();
    const returned = await readToggle(window);
    expect(returned.global, 'the toggle should switch back to Project context').toBe(false);
    expect(returned.text).toMatch(/project/i);
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible();
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('opening a folder resets chat to Project context', async () => {
  // Start with no folder, so the app is in the forced-Default state, then open one.
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await expect(window.locator('#chat-status')).toContainText(CONNECTED_TEXT, { timeout: CONNECT_TIMEOUT_MS });
    await expect(window.locator(TOGGLE)).toBeVisible({ timeout: 20_000 });
    expect((await readToggle(window)).global).toBe(true);

    // The folder has to be opened AT RUNTIME for the reset to be observable at all, so this
    // is the one test here that cannot use `launchCatalaseWithFolder` — launching with a
    // folder already open would mean never seeing the transition. Hence the dialog stub,
    // which is the suite's supported way to drive a real Open Folder from a test.
    //
    // An earlier version of this test sent `workspace:root-changed` to the renderer directly
    // instead. It failed, and correctly: that event announces a root the main process has
    // already adopted, so injecting it skips actually opening anything and the file tree
    // never populates. The failure was this test's, not the build's.
    const workspace = new WorkspacePanel(window);
    await stubOpenFolderDialog(app, FIXTURE_FOLDER);
    await workspace.openFolder();
    await expect(workspace.fileTreeItem('README.txt')).toBeVisible({ timeout: 25_000 });

    await expect
      .poll(async () => (await readToggle(window)).global, {
        message: 'opening a folder should auto-reset chat to Project context (1.0.23 claim)',
        timeout: 15_000,
      })
      .toBe(false);
  } finally {
    await closeCatalaseWithin(app);
  }
});
