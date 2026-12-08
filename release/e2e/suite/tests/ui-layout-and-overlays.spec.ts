import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { clearLayoutState, readLayoutState, restoreLayoutState, type LayoutState } from '../fixtures/layout';

/**
 * Window layout and overlay behaviour — the three UI defects 1.0.2 fixed from user
 * screenshots, plus the layout change that came with them.
 *
 *   - Settings / Marketplace / Conversations / Agent Office used to stack on top of each
 *     other; they now close one another.
 *   - Toolbar buttons were pushed off-screen at narrow widths; the toolbar now wraps.
 *   - Chat was a 320px strip at the right edge; it is now the large, centred panel, and
 *     "Move chat" swaps it with the file tree.
 *
 * These are asserted on what a user can actually reach — is the panel visible, is the
 * button inside the window, is chat wider than the file tree — rather than on CSS values,
 * so a future re-layout that keeps the behaviour keeps these tests.
 */

const PANELS = [
  { name: 'Settings', toggle: '#settings-toggle', panel: '#settings-panel' },
  { name: 'Marketplace', toggle: '#marketplace-toggle', panel: '#marketplace-panel' },
  { name: 'Conversations', toggle: '#session-history-toggle', panel: '#session-history-panel' },
  { name: 'Agent Office', toggle: '#agent-office-toggle', panel: '#agent-office-panel' },
] as const;

/**
 * Opens or closes one of the overlay panels the way a user currently can.
 *
 * Settings is activated by focusing its toolbar button and pressing Enter rather than by
 * clicking it, because on 1.0.27 that button cannot be clicked: #zen-exit-btn is laid out
 * over the top-right corner of the window and intercepts the pointer (B14, guarded in
 * tests/view-modes-1-0-27.spec.ts). The native menu item is not an alternative here - it
 * sends a channel the renderer never handles (B16) - so focus-then-Enter is the route that
 * works. See SettingsPanel.openForTest for the full route table.
 *
 * This test is about overlays closing ONE ANOTHER, not about how each one is opened, so
 * routing around the blocked pointer keeps it measuring its own subject instead of failing
 * on an unrelated defect. Every panel here toggles, so the same call closes what it opened.
 */
async function togglePanel(window: Page, p: (typeof PANELS)[number]): Promise<void> {
  if (p.name === 'Settings') {
    await window.locator(p.toggle).focus();
    await window.keyboard.press('Enter');
    return;
  }
  await window.locator(p.toggle).click();
}


/**
 * Saved panel sizes, which live in localStorage alongside the panel order.
 *
 * `catalase.panelSize.*` and `catalase.chatPosition` persist whatever width the user (or an
 * earlier interactive session) last dragged a panel to. That is real user state the suite
 * must not silently discard -- but it also pins the layout, so a test about DEFAULT
 * proportions has to start without it. The layout test below therefore saves these keys,
 * clears them, asserts against the defaults, and writes them back.
 *
 * Found the hard way on 1.0.10: a stored chat width of 360px failed an assertion that chat is
 * the dominant panel, which looked like a layout regression until the stored value turned up.
 */
/**
 * Saved-layout handling lives in fixtures/layout.ts now. The local helpers that used to sit
 * here cleared only the localStorage width keys, NOT `ui.panelOrder` in the preferences
 * file -- and that omission is what broke the dominance assertion below once the 15:51 build
 * fixed B17.
 *
 * The mechanism is worth keeping written down: the layout engine stretches the LAST panel in
 * the order. An earlier test had dragged `left-sidebar` to the end, applying a layout no
 * longer overwrites a saved order, and so the file tree was the stretched panel -- 680px
 * against chat's 551px. Nothing about panel WIDTHS was wrong; the ORDER was stale, and the
 * old helper could not see it.
 */
async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#global-toolbar')).toBeVisible({ timeout: 30_000 });
}

/**
 * The exact reported repro is Settings then Conversations, but the bug was in how all four
 * overlays managed each other, so every ordered pair is checked.
 */
test('opening any overlay panel closes the one already open', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    for (const first of PANELS) {
      for (const second of PANELS) {
        if (first.name === second.name) continue;

        await togglePanel(window, first);
        await expect(window.locator(first.panel), `${first.name} should open`).toBeVisible({ timeout: 10_000 });

        await togglePanel(window, second);
        await expect(window.locator(second.panel), `${second.name} should open`).toBeVisible({ timeout: 10_000 });
        await expect(
          window.locator(first.panel),
          `${first.name} must close when ${second.name} opens — they used to stack`
        ).toBeHidden();

        await togglePanel(window, second);
        await expect(window.locator(second.panel)).toBeHidden();
      }
    }
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * At 900px and below, the old fixed-row toolbar pushed Marketplace and Settings out of the
 * window with no way to reach them. Each button is checked for being inside the viewport,
 * not merely present in the DOM: a clipped button is visible to Playwright but not to a
 * user.
 */
test('every toolbar button stays inside the window at narrow widths', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);

    for (const width of [1920, 1280, 900, 760, 640]) {
      await window.setViewportSize({ width, height: 800 });
      await window.waitForTimeout(300); // let the wrap settle

      for (const { name, toggle } of PANELS) {
        const box = await window.locator(toggle).boundingBox();
        expect(box, `${name} button should have a box at ${width}px`).not.toBeNull();
        expect(box!.x, `${name} button starts off-screen at ${width}px`).toBeGreaterThanOrEqual(0);
        expect(
          box!.x + box!.width,
          `${name} button runs past the right edge at ${width}px (this is the 1.0.2 toolbar fix)`
        ).toBeLessThanOrEqual(width + 1);
        expect(box!.y, `${name} button is above the window at ${width}px`).toBeGreaterThanOrEqual(0);
      }
    }

    await testInfo.attach('toolbar-at-640', { body: await window.screenshot(), contentType: 'image/png' });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * 1.0.2 made chat the primary panel. The user-visible contract: chat is the widest of the
 * three columns by default, and "Move chat" repositions it without shrinking it.
 */
test('chat is the dominant panel, and Move chat repositions it', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);

  // Clear any saved panel sizes first, in a throwaway launch, and remember them so the
  // tester's own layout can be put back afterwards. Without this the test measures whatever
  // width someone last dragged chat to, not the shipped default.
  const first = await launchCatalase();
  let savedLayout: LayoutState = { storage: {}, panelOrder: null };
  try {
    await ready(first.window);
    savedLayout = await readLayoutState(first.window);
    await clearLayoutState(first.window);
  } finally {
    await closeCatalaseWithin(first.app);
  }

  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await window.setViewportSize({ width: 1600, height: 900 });
    await window.waitForTimeout(300);

    const widthOf = async (selector: string) => (await window.locator(selector).boundingBox())?.width ?? 0;

    // Report the ORDER alongside the widths. The layout engine stretches the LAST panel, so
    // "which panel is widest" is decided by the order, not by any width setting -- and a
    // failure here that only prints two numbers sends you looking at the wrong store.
    const diagnostics = await window.evaluate(() => {
      const ids = ['left-sidebar', 'main-column', 'chat-sidebar'];
      const panels = ids
        .map((id) => {
          const el = document.getElementById(id);
          return {
            id,
            order: el ? getComputedStyle(el).order : null,
            width: el ? Math.round(el.getBoundingClientRect().width) : 0,
            display: el ? getComputedStyle(el).display : null,
          };
        })
        .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
      let saved: Record<string, string> = {};
      try {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('catalase.panel') || k === 'catalase.chatPosition') saved[k] = localStorage.getItem(k) ?? '';
        }
      } catch {
        /* storage unavailable */
      }
      return { panels, saved };
    });
    testInfo.annotations.push({ type: 'layout', description: JSON.stringify(diagnostics) });
    console.log('--- panel order and widths ---');
    for (const p of diagnostics.panels) console.log(`  order=${p.order}  ${p.id.padEnd(14)} ${p.width}px  display=${p.display}`);
    console.log('  saved layout keys:', JSON.stringify(diagnostics.saved));

    const chat = await widthOf('#chat-sidebar');
    const files = await widthOf('#left-sidebar');
    expect(
      chat,
      'chat should be wider than the file tree by default. The engine stretches the LAST ' +
        'panel in the order, so if the file tree is wider, check the saved ORDER (both ' +
        'localStorage catalase.panelOrder and preferences ui.panelOrder) before the widths'
    ).toBeGreaterThan(files);
    expect(chat, 'chat should be the large panel, not a 320px strip').toBeGreaterThan(500);

    const before = await window.locator('#chat-sidebar').boundingBox();
    await window.locator('#chat-position-toggle').click();
    await window.waitForTimeout(400);
    const after = await window.locator('#chat-sidebar').boundingBox();

    expect(after, 'chat should still be visible after moving it').not.toBeNull();
    expect(after!.x, 'Move chat should change where chat sits').not.toBe(before!.x);
    expect(after!.width, 'moving chat should not shrink it back to a strip').toBeGreaterThan(500);
  } finally {
    // Put the tester's own layout back -- both stores, including the panel order this
    // test's Move chat changed. restoreLayoutState clears before writing, so the order this
    // test created does not survive alongside the restored one.
    await restoreLayoutState(window, savedLayout).catch(() => {
      /* window may already be closing */
    });
    await closeCatalaseWithin(app);
  }
});
