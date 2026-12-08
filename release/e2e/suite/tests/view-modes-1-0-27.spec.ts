import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  launchCatalaseWithFolder,
  closeCatalaseWithin,
  stubOpenFolderDialog,
} from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { SettingsPanel } from '../page-objects/SettingsPanel';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import {
  clearLayoutState,
  readLayoutState,
  restoreLayoutState,
  type LayoutState,
} from '../fixtures/layout';

/**
 * Three switchable layouts — Editor-first, Chat-first and Zen — new in 1.0.27, saved
 * per-project rather than globally.
 *
 * THE CONTRACT UNDER TEST, as the build itself defines it (main/workspace.js and the
 * renderer's layout table). Each mode is a panel ORDER plus a set of panels to hide:
 *
 *   editor-first  order [left-sidebar, chat-sidebar, main-column]   hide nothing
 *   chat-first    order [left-sidebar, main-column, chat-sidebar]   hide nothing
 *   zen           order [left-sidebar, main-column, chat-sidebar]   hide left-sidebar,
 *                                                                    main-column,
 *                                                                    global-toolbar
 *
 * The dominant panel is the LAST one in the order, because 1.0.5's layout engine stretches
 * the final panel to fill the remaining width. That is why "editor-first" ends with
 * main-column and "chat-first" ends with chat-sidebar: the mode names describe which panel
 * ends up dominant, not which one sits leftmost. Asserting on order is therefore the real
 * check, and it is what these tests assert — a screenshot or a width comparison would pass
 * just as happily on a layout that merely looks plausible.
 *
 * Persistence is per-project, in that project's own `.catalase/view-mode.json`. These tests
 * use their own temporary workspaces: the mode is written into the workspace directory, so
 * running them against `fixtures/sample-project` would mutate a fixture other specs assert
 * on, and against the tester's real folder would mutate their project.
 */

/**
 * 1.0.27's backend is a 149MB PyInstaller onefile again (it was 403MB in 1.0.26), and a
 * measured cold start to backend-ready is ~26s rather than ~42s. These tests do not wait
 * for the backend at all — layout is pure renderer — but each one launches the real app,
 * so the default 60s per-test budget is still too tight to be dependable.
 */
test.describe.configure({ timeout: 180_000 });

const PANELS = ['left-sidebar', 'main-column', 'chat-sidebar'] as const;
type ViewMode = 'editor-first' | 'chat-first' | 'zen';

const EXPECTED_ORDER: Record<ViewMode, string[]> = {
  'editor-first': ['left-sidebar', 'chat-sidebar', 'main-column'],
  'chat-first': ['left-sidebar', 'main-column', 'chat-sidebar'],
  zen: ['left-sidebar', 'main-column', 'chat-sidebar'],
};

const workspaces: string[] = [];

/**
 * Each workspace gets a file named after it, not a shared `main.py`.
 *
 * Learned here the hard way: with both projects containing `main.py`, "wait for main.py in
 * the tree" is already satisfied by the project that is still open, so the wait returns
 * before the new root has been adopted and the test reads the old project's layout. A
 * per-workspace marker file makes the wait mean what it says.
 */
function makeWorkspace(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `catalase-viewmode-${label}-`));
  fs.writeFileSync(path.join(dir, markerFile(label)), 'print("hello")\n', 'utf-8');
  workspaces.push(dir);
  return dir;
}

function markerFile(label: string): string {
  return `${label}-marker.py`;
}

test.afterAll(() => {
  for (const dir of workspaces) {
    // Tolerant on purpose: a failed temp cleanup must never turn passing assertions red.
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* %TEMP% gets reclaimed by the OS */
    }
  }
});

/** The mode the toolbar is actually advertising, read from aria-checked. */
async function checkedMode(window: Page): Promise<ViewMode | null> {
  return window.evaluate(() => {
    const modes = ['editor-first', 'chat-first', 'zen'];
    const found = modes.find(
      (m) => document.getElementById(`view-mode-${m}`)?.getAttribute('aria-checked') === 'true'
    );
    return (found ?? null) as 'editor-first' | 'chat-first' | 'zen' | null;
  });
}

/**
 * Left-to-right order of the panels that are actually on screen.
 *
 * Read from each panel's rendered x position rather than from DOM child order: the layout
 * engine reorders panels with CSS `order`, so DOM order and visual order are not the same
 * thing, and the visual one is what the user gets.
 */
async function visibleOrder(window: Page): Promise<string[]> {
  return window.evaluate((ids) => {
    return ids
      .map((id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { id, x: r.left };
      })
      .filter((p): p is { id: string; x: number } => p !== null)
      .sort((a, b) => a.x - b.x)
      .map((p) => p.id);
  }, PANELS as unknown as string[]);
}

function savedMode(workspace: string): unknown {
  const file = path.join(workspace, '.catalase', 'view-mode.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf-8')).mode;
}

async function settle(window: Page): Promise<void> {
  // The layout engine applies order, sizes and the hidden set in one synchronous pass, then
  // re-clamps panel widths on the next frame. Waiting for two frames is enough and keeps
  // this from being a sleep that happens to work.
  await window.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  );
}

async function openApp(folder: string): Promise<{ app: ElectronApplication; window: Page }> {
  const launched = await launchCatalaseWithFolder(folder);
  await new OnboardingModal(launched.window).dismissIfPresent();
  await expect(launched.window.locator('#view-mode-chat-first')).toBeVisible({ timeout: 60_000 });
  await settle(launched.window);
  return launched;
}

/**
 * "No saved layout" has to mean BOTH stores, not just the project's mode file.
 *
 * The panel ORDER is global (`ui.panelOrder` in preferences), not per project, so a fresh
 * workspace can still inherit an order some earlier test dragged. That did not matter until
 * the 15:51 build fixed B17: applying a layout used to overwrite the saved order on every
 * launch, which silently guaranteed a clean slate. Now that the saved order is correctly
 * preferred, this test got [main-column, chat-sidebar, left-sidebar] -- panel-reorder's drag,
 * faithfully restored. Clearing the layout state BEFORE the launch is what makes the
 * precondition true. See fixtures/layout.ts.
 */
test('a project with no saved layout opens in Chat-first, the new 1.0.27 default', async ({}, testInfo) => {
  const workspace = makeWorkspace('default');
  expect(savedMode(workspace), 'precondition: a fresh workspace has no saved mode').toBeNull();

  // A first launch purely to clear the global layout state, then a second to observe the
  // default. The renderer reads these keys at start-up, so clearing them in the same launch
  // would not change what is already on screen.
  const prep = await openApp(workspace);
  let savedLayout: LayoutState;
  try {
    savedLayout = await readLayoutState(prep.window);
    await clearLayoutState(prep.window);
  } finally {
    await closeCatalaseWithin(prep.app);
  }

  const { app, window } = await openApp(workspace);
  try {
    const mode = await checkedMode(window);
    const order = await visibleOrder(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `mode=${mode}, visible order=${order.join(' | ')}`,
    });

    // Distinguish the two possible causes of a wrong order here, because they have very
    // different meanings:
    //   (a) something re-persisted an order after clearLayoutState -> test isolation
    //   (b) nothing is saved and the mode's canonical order still did not win -> a product
    //       defect in B17's fix, since loadSavedOrder() would be returning the module's
    //       default instead of null and so always beating the mode
    const stores = await window.evaluate(async () => {
      let ls: string | null = null;
      try {
        ls = localStorage.getItem('catalase.panelOrder.custom');
      } catch {
        /* storage unavailable */
      }
      let prefs: unknown = null;
      try {
        const all = await (window as unknown as { catalase: { preferences: { getAll(): Promise<{ ui?: { customPanelOrder?: unknown } }> } } })
          .catalase.preferences.getAll();
        prefs = all.ui?.customPanelOrder ?? null;
      } catch {
        /* preferences unavailable */
      }
      return { localStoragePanelOrder: ls, prefsPanelOrder: prefs };
    });
    testInfo.annotations.push({ type: 'stores', description: JSON.stringify(stores) });
    console.log('--- saved order after clearing, as seen by the measured launch ---');
    console.log('  localStorage catalase.panelOrder.custom :', JSON.stringify(stores.localStoragePanelOrder));
    console.log('  preferences  ui.customPanelOrder :', JSON.stringify(stores.prefsPanelOrder));
    console.log('  mode reported                    :', mode);
    console.log('  visible order                    :', order.join(' | '));

    expect(mode, 'a brand-new project should default to Chat-first in 1.0.27').toBe('chat-first');
    expect(
      order,
      'Chat-first puts chat last so the layout engine stretches it to dominate'
    ).toEqual(EXPECTED_ORDER['chat-first']);
  } finally {
    await restoreLayoutState(window, savedLayout).catch(() => {
      /* window may already be closing */
    });
    await closeCatalaseWithin(app);
  }
});

test('each of the three layouts rearranges the panels it promises', async ({}, testInfo) => {
  const workspace = makeWorkspace('switch');
  const { app, window } = await openApp(workspace);
  try {
    // Editor-first: everything visible, editor last (therefore dominant).
    await window.locator('#view-mode-editor-first').click();
    await settle(window);
    expect(await checkedMode(window)).toBe('editor-first');
    const editorOrder = await visibleOrder(window);
    expect(editorOrder, 'Editor-first should end with the editor column').toEqual(
      EXPECTED_ORDER['editor-first']
    );
    await expect(window.locator('#global-toolbar')).toBeVisible();

    // Chat-first: everything visible, chat last.
    await window.locator('#view-mode-chat-first').click();
    await settle(window);
    expect(await checkedMode(window)).toBe('chat-first');
    expect(await visibleOrder(window), 'Chat-first should end with the chat panel').toEqual(
      EXPECTED_ORDER['chat-first']
    );
    await expect(window.locator('#global-toolbar')).toBeVisible();

    // Zen: chat only. Explorer, editor column and the toolbar itself all go.
    await window.locator('#view-mode-zen').click();
    await settle(window);
    expect(await checkedMode(window)).toBe('zen');
    const zenOrder = await visibleOrder(window);
    testInfo.annotations.push({
      type: 'measured',
      description: `editor-first=${editorOrder.join(' | ')}; zen visible=${zenOrder.join(' | ') || '(chat only)'}`,
    });
    expect(zenOrder, 'Zen should leave the chat panel as the only visible panel').toEqual([
      'chat-sidebar',
    ]);
    await expect(
      window.locator('#global-toolbar'),
      'Zen hides the toolbar that hosts the layout switcher itself'
    ).toBeHidden();
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('Zen can always be left again, by its exit button and by Escape', async () => {
  const workspace = makeWorkspace('zen-exit');
  const { app, window } = await openApp(workspace);
  try {
    const exit = window.locator('#zen-exit-btn');

    await window.locator('#view-mode-zen').click();
    await settle(window);
    await expect(exit, 'Zen needs a visible way out, with the toolbar gone').toBeVisible();

    await exit.click();
    await settle(window);
    expect(await checkedMode(window), 'the exit button returns to Chat-first').toBe('chat-first');
    await expect(window.locator('#global-toolbar')).toBeVisible();

    // And again, this time leaving via the keyboard.
    await window.locator('#view-mode-zen').click();
    await settle(window);
    expect(await checkedMode(window)).toBe('zen');
    await window.keyboard.press('Escape');
    await settle(window);
    expect(await checkedMode(window), 'Escape also leaves Zen').toBe('chat-first');
    await expect(window.locator('#global-toolbar')).toBeVisible();
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('a chosen layout is written to the project and restored on the next launch', async ({}, testInfo) => {
  const workspace = makeWorkspace('persist');

  const first = await openApp(workspace);
  try {
    await first.window.locator('#view-mode-editor-first').click();
    await settle(first.window);
    expect(await checkedMode(first.window)).toBe('editor-first');
  } finally {
    await closeCatalaseWithin(first.app);
  }

  const onDisk = savedMode(workspace);
  testInfo.annotations.push({
    type: 'measured',
    description: `.catalase/view-mode.json -> ${JSON.stringify(onDisk)}`,
  });
  expect(onDisk, 'the mode belongs to the project, in its own .catalase/view-mode.json').toBe(
    'editor-first'
  );

  const second = await openApp(workspace);
  try {
    expect(
      await checkedMode(second.window),
      'reopening the project should restore its own saved layout, not the default'
    ).toBe('editor-first');
    expect(await visibleOrder(second.window)).toEqual(EXPECTED_ORDER['editor-first']);
  } finally {
    await closeCatalaseWithin(second.app);
  }
});

/**
 * The per-project claim is specifically that one project's choice does NOT leak into
 * another's. A single-project test cannot tell "saved per project" apart from "saved
 * globally", so this uses two.
 */
test('two projects remember their own layouts independently', async ({}, testInfo) => {
  const alpha = makeWorkspace('alpha');
  const beta = makeWorkspace('beta');

  const a = await openApp(alpha);
  try {
    await a.window.locator('#view-mode-editor-first').click();
    await settle(a.window);
  } finally {
    await closeCatalaseWithin(a.app);
  }

  const b = await openApp(beta);
  try {
    await b.window.locator('#view-mode-zen').click();
    await settle(b.window);
  } finally {
    await closeCatalaseWithin(b.app);
  }

  testInfo.annotations.push({
    type: 'measured',
    description: `alpha=${JSON.stringify(savedMode(alpha))}, beta=${JSON.stringify(savedMode(beta))}`,
  });
  expect(savedMode(alpha)).toBe('editor-first');
  expect(savedMode(beta)).toBe('zen');

  const reopened = await openApp(alpha);
  try {
    expect(
      await checkedMode(reopened.window),
      "the other project's Zen choice must not bleed into this one"
    ).toBe('editor-first');
  } finally {
    await closeCatalaseWithin(reopened.app);
  }
});

/**
 * 1.0.27's fifth listed fix: the restore logic used to run only on the CLI-launch and
 * Close-Folder paths, not on the Open Folder button most people actually use — so switching
 * projects could leave the toggle showing the previous project's layout, and clicking it
 * then overwrote the new project's saved preference with the wrong one.
 *
 * This drives the real Open Folder button (with the native dialog stubbed, the only way to
 * get past a dialog that lives outside the DOM) rather than relaunching, because the button
 * path IS the regression.
 */
test('switching projects with the Open Folder button loads the new project’s layout', async ({}, testInfo) => {
  const origin = makeWorkspace('origin');
  const target = makeWorkspace('target');

  // Give the two projects deliberately different saved layouts.
  fs.mkdirSync(path.join(origin, '.catalase'), { recursive: true });
  fs.writeFileSync(
    path.join(origin, '.catalase', 'view-mode.json'),
    JSON.stringify({ mode: 'chat-first' }, null, 2),
    'utf-8'
  );
  fs.mkdirSync(path.join(target, '.catalase'), { recursive: true });
  fs.writeFileSync(
    path.join(target, '.catalase', 'view-mode.json'),
    JSON.stringify({ mode: 'editor-first' }, null, 2),
    'utf-8'
  );

  const { app, window } = await openApp(origin);
  try {
    expect(await checkedMode(window), 'precondition: the first project opens in its own mode').toBe(
      'chat-first'
    );

    await stubOpenFolderDialog(app, target);
    await new WorkspacePanel(window).openFolder();

    // Wait for the TARGET's own marker file, which only the new root can produce.
    await expect(
      window.locator('li.file-tree-entry').filter({ hasText: markerFile('target') })
    ).toBeVisible({ timeout: 60_000 });

    // Both restore paths (onRootChanged and setOnFolderOpened) read the mode over async
    // IPC, so the toggle updates a beat after the tree does. Poll rather than sampling
    // once: measured, the correct value lands inside 1s, and a fixed wait here would be
    // either flaky or needlessly slow.
    await expect
      .poll(() => checkedMode(window), {
        timeout: 30_000,
        message:
          "after Open Folder the toggle should show the NEW project's saved layout " +
          '(Editor-first), not the previous one',
      })
      .toBe('editor-first');

    testInfo.annotations.push({
      type: 'measured',
      description: `after Open Folder: toggle=${await checkedMode(window)}, target file=${JSON.stringify(savedMode(target))}`,
    });
    expect(await visibleOrder(window)).toEqual(EXPECTED_ORDER['editor-first']);

    // The other half of the 1.0.27 fix: the stale toggle used to overwrite the new
    // project's real preference. Nothing was clicked here, so the file must be untouched.
    expect(
      savedMode(target),
      "merely opening a project must not rewrite that project's saved layout"
    ).toBe('editor-first');
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * B14 — the Zen exit button is never actually hidden, and it covers the Settings button.
 *
 * MEASURED on 1.0.27, in Chat-first (the new default) and again in Editor-first, at both
 * the default window size and maximized:
 *
 *   #zen-exit-btn   hidden attribute: present    .hidden property: true
 *                   computed display: flex       visibility: visible    opacity: 1
 *                   rect @1084px wide: x=975 y=8 w=90 h=28   text: "Exit focus"
 *                   rect @2560px wide: x=2462 y=8 w=90 h=28
 *   #settings-toggle rect @2560px wide: x=2469 y=7 w=83 h=28
 *   document.elementFromPoint(centre of #settings-toggle) -> inside #zen-exit-btn
 *
 * ROOT CAUSE, from the build's own renderer/dist/index.html:
 *
 *   line 1090  <button id="zen-exit-btn" class="icon-btn zen-exit-btn" hidden ...>
 *   line  153  .icon-btn { display: inline-flex; ... }
 *   line  171  .zen-exit-btn { position: fixed; top: 8px; right: 8px; z-index: 21; }
 *
 * `[hidden] { display: none }` comes from the UA stylesheet, so any author rule that sets
 * `display` outranks it. `.icon-btn`'s `display: inline-flex` does exactly that, which means
 * `el.hidden = true` has no visual effect on this one button: the property and the attribute
 * both read as hidden while the button stays laid out and painted. Because it is also
 * `position: fixed; top: 8px; right: 8px; z-index: 21`, it sits permanently over the
 * top-right corner of the window — which is where the toolbar's rightmost button, Settings,
 * lives — in every layout mode, at every window size.
 *
 * The z-index was added deliberately, and the source comment says why: "Zen's one
 * guaranteed way out ... so it stays clickable even if an overlay somehow renders at the
 * same time". The guarantee works; it just is not scoped to Zen.
 *
 * WHAT IT COSTS. Clicking Settings does not open Settings. It activates the exit button,
 * whose handler is `setViewMode('chat-first')` — so the click silently discards whatever
 * layout that project had saved and writes Chat-first in its place. Measured: starting in
 * Editor-first, one click at the centre of #settings-toggle left the toggle on Chat-first
 * with the Settings panel still hidden.
 *
 * Settings is still reachable: Preferences > Settings in the native menu, its real
 * Ctrl+Shift+, accelerator (registered on the menu, so it is unaffected), and `/config` in
 * chat. The mouse path is the broken one.
 *
 * Tagged @known-bug: a reported, open defect, kept out of `test:ci` and run by
 * `npm run test:known-bugs`.
 */
test('@known-bug the Zen exit button stays out of the way outside Zen', async ({}, testInfo) => {
  const workspace = makeWorkspace('b14');
  const { app, window } = await openApp(workspace);
  try {
    await window.locator('#view-mode-editor-first').click();
    await settle(window);
    expect(await checkedMode(window), 'precondition: not in Zen').toBe('editor-first');

    const probe = await window.evaluate(() => {
      const zen = document.getElementById('zen-exit-btn') as HTMLElement;
      const settings = document.getElementById('settings-toggle') as HTMLElement;
      const cs = getComputedStyle(zen);
      const r = settings.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const zr = zen.getBoundingClientRect();
      return {
        hiddenProp: zen.hidden,
        display: cs.display,
        visibility: cs.visibility,
        zenRect: [Math.round(zr.x), Math.round(zr.y), Math.round(zr.width), Math.round(zr.height)],
        settingsRect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        settingsClickLandsInZenButton: !!hit && (hit === zen || zen.contains(hit)),
      };
    });
    testInfo.annotations.push({
      type: 'measured',
      description: JSON.stringify(probe),
    });

    expect(
      probe.hiddenProp,
      'precondition: outside Zen the app does set this button hidden'
    ).toBe(true);

    expect(
      probe.display,
      'a button the app has marked hidden should not be laid out — .icon-btn’s ' +
        'display: inline-flex outranks the UA stylesheet’s [hidden] { display: none }'
    ).toBe('none');

    expect(
      probe.settingsClickLandsInZenButton,
      'clicking Settings should reach Settings, not the fixed-position Zen exit button ' +
        'parked over the top-right corner (which instead resets the layout to Chat-first)'
    ).toBe(false);

    // The user-visible half: the click should open Settings and leave the layout alone.
    await window.locator('#settings-toggle').click({ timeout: 15_000 });
    const settings = new SettingsPanel(window);
    await expect(settings.panel, 'the Settings panel should open on click').toBeVisible({
      timeout: 20_000,
    });
    expect(
      await checkedMode(window),
      'opening Settings must not rewrite the project’s saved layout'
    ).toBe('editor-first');
  } finally {
    await closeCatalaseWithin(app);
  }
});
