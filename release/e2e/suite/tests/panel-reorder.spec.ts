import { test, expect, type Page } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';

/**
 * Drag-to-reorder panels — new in 1.0.5, replacing the binary "Move chat" swap.
 *
 * The three top-level panels (Explorer `#left-sidebar`, Chat `#chat-sidebar`, Editor
 * `#main-column`) each carry a ⠿ grip in their header. Dragging one reorders the layout,
 * and the order is remembered across restarts.
 *
 * ORDER IS READ FROM THE SCREEN, not from CSS or storage: left-to-right by bounding box is
 * what a user sees, and it stays true if the implementation changes again (1.0.5 already
 * replaced 1.0.2's `data-chat-layout` attributes with direct `style.order` writes).
 *
 * CLEANING UP MATTERS HERE. The order lives in localStorage (`catalase.panelOrder`), which
 * is NOT covered by the preferences backup in global-setup, so a reorder would leak into
 * every later spec in the run and into the tester's own app. Every test here restores the
 * default before it closes.
 */

const ORDER_KEY = 'catalase.panelOrder';
const PANELS = ['#left-sidebar', '#chat-sidebar', '#main-column'] as const;

async function visualOrder(window: Page): Promise<string[]> {
  const boxes = await Promise.all(
    PANELS.map(async (sel) => ({ sel, box: await window.locator(sel).boundingBox() }))
  );
  return boxes
    .filter((b) => b.box)
    .sort((a, b) => a.box!.x - b.box!.x)
    .map((b) => b.sel);
}

/**
 * Clears the saved order from BOTH places it has lived.
 *
 * 1.0.5 kept it in localStorage; 1.0.8 moved it into the main-process preferences file
 * (`ui.panelOrder`) precisely because localStorage was not durable enough (bug B8). Clearing
 * only localStorage silently stopped cleaning up on 1.0.8, which would leak a reorder into
 * every later spec in the run, so both are cleared here.
 */
async function clearSavedOrder(window: Page): Promise<void> {
  await window.evaluate((key) => {
    try {
      localStorage.removeItem(key);
      // 15:06 build: the user's dragged order is stored under `.custom`.
      localStorage.removeItem(key + '.custom');
    } catch {
      /* storage can be unavailable; nothing to clean up then */
    }
  }, ORDER_KEY);
  await window
    .evaluate(() => (window as any).catalase?.preferences?.setSection('ui', { panelOrder: null, customPanelOrder: null }))
    .catch(() => {
      /* builds before 1.0.8 have no ui section */
    });
}

async function ready(window: Page): Promise<void> {
  await new OnboardingModal(window).dismissIfPresent();
  await expect(window.locator('#chat-sidebar')).toBeVisible({ timeout: 30_000 });
}

/** Drags a panel's grip to an x position, using real mouse events (the app listens for them). */
async function dragGripTo(window: Page, panel: string, targetX: number): Promise<void> {
  const grip = window.locator(`${panel} .panel-drag-grip`);
  const box = await grip.boundingBox();
  expect(box, `${panel} should have a drag grip`).not.toBeNull();

  await window.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await window.mouse.down();
  // Several steps: the app tracks mousemove to pick the drop position.
  await window.mouse.move(targetX, box!.y + box!.height / 2, { steps: 12 });
  await window.mouse.up();
  await window.waitForTimeout(300);
}

/**
 * B17 — every launch overwrites the saved panel order with the active layout's canonical
 * order, so a dragged arrangement does not survive a restart. New in 1.0.27, and a
 * regression: this test passed on 1.0.26.
 *
 * MEASURED. Drag the editor column to the far left, wait out the localStorage flush, quit,
 * relaunch:
 *
 *   after the drag   [#main-column, #left-sidebar, #chat-sidebar]
 *   after a restart  [#left-sidebar, #main-column, #chat-sidebar]
 *
 * The value that comes back is not a stale order or a default — it is exactly `chat-first`'s
 * canonical order from the 1.0.27 layout table, which is the mode a launch with no saved
 * mode falls back to.
 *
 * ROOT CAUSE. Applying a view mode does not merely arrange the panels, it PERSISTS the
 * arrangement over whatever the user had:
 *
 *   applyOrder(mode.order, panels);
 *   saveOrder(mode.order);                                  // <- overwrites catalase.panelOrder
 *   for (const [panel, key] of Object.entries(sizeKeys)) {
 *     const px = mode.sizes[key];
 *     if (px == null) continue;
 *     localStorage.setItem('catalase.panelSize.' + key, String(px));   // <- and the widths
 *   }
 *
 * and a view mode was applied on every launch, by both restore paths (`onRootChanged` and
 * the folder-opened handler), whether or not a folder was open — with no folder the mode
 * fell back to `chat-first` and that order was written anyway.
 *
 * So two kinds of saved user state were discarded on every start: the dragged panel ORDER,
 * and the dragged panel WIDTHS for whichever panels the active mode specified a size for.
 *
 * That contradicted the shipped feature summary, which claimed the opposite in the same
 * sentence that introduced the layouts: "your arrangement is remembered across restarts
 * within whichever of the three layout modes above is active".
 *
 * Note the interaction with B14: clicking Settings activated the covering Zen button, which
 * called setViewMode('chat-first') and therefore ran this same code — so that stray click
 * discarded the project's layout mode, the panel order AND the panel widths at once. Both
 * defects are now fixed.
 *
 * ---------------------------------------------------------------------------------------
 * FIXED in the 0.0.1-alpha build of 2026-10-24 15:51. The @known-bug tag is removed and this
 * is a live regression test again. The body is unchanged throughout — it asserted the right
 * contract before 1.0.27 and still does, which is the whole reason it was kept rather than
 * deleted.
 *
 * THE FIX. The mode-apply function's contract changed from writing to reading: `saveOrder`
 * is gone, replaced by `loadSavedOrder`, with an explicit `reset` flag for the one case
 * where overwriting the user's arrangement IS what was asked for.
 *
 *     function jDt(n,{panelEls:e,toolbarEl:t,applyOrder:i,
 *                     loadSavedOrder:s,clearSavedOrder:r,
 *                     reclampAllHorizontalPanels:o,reset:a=!1}){
 *       const l=TMe[n]; if(!l)return null;
 *       a&&(r==null||r());                               // reset -> clearSavedOrder()
 *       const c=!a&&(s==null?void 0:s())||l.order;        // the SAVED order wins
 *       i(c,e);
 *       for(const[d,h] of Object.entries(IMe)){
 *         const u=l.sizes[h]; if(u==null)continue;
 *         if(!a){ let g=localStorage.getItem("catalase.panelSize."+h);
 *                 if(g!=null)continue; }                  // a saved width -> leave it alone
 *         localStorage.setItem("catalase.panelSize."+h,String(u)); ... }
 *
 * So applying a layout on launch now READS the stored arrangement and prefers it, and writes
 * a width only when none is stored (first run) or when a reset is requested. A new helper
 * also detects which layout the current arrangement matches, by reading computed order,
 * display and widths, so the toggle state stays honest when the arrangement is custom.
 */
test('dragging a panel grip reorders the layout, and the order survives a restart', async ({}, testInfo) => {
  testInfo.setTimeout(300_000);

  let moved: string[] = [];
  const first = await launchCatalase();
  try {
    await ready(first.window);
    await clearSavedOrder(first.window); // start from the shipped default
    const before = await visualOrder(first.window);
    expect(before, 'all three panels should be laid out').toHaveLength(3);

    // Drag the editor panel to the far left.
    await dragGripTo(first.window, '#main-column', 5);
    moved = await visualOrder(first.window);

    expect(moved, 'dragging should change the left-to-right order').not.toEqual(before);
    expect(moved[0], 'the dragged panel should now be leftmost').toBe('#main-column');
    await testInfo.attach('after-drag', { body: await first.window.screenshot(), contentType: 'image/png' });

    // Settle before quitting. The order is written to localStorage, which Chromium flushes
    // to disk asynchronously, and a quit within a few hundred ms of the drag can lose the
    // write: measured 2 losses in ~6 quick-quit attempts, where the NEXT launch came back
    // with a stale order from an earlier session. That race is a real (minor) defect in its
    // own right -- recorded in Findings.md as B8 -- but this test is about whether the
    // feature persists at all, so it does not quit into the race.
    await first.window.waitForTimeout(2_000);
  } finally {
    await closeCatalaseWithin(first.app);
  }

  const second = await launchCatalase();
  try {
    await ready(second.window);
    expect(
      await visualOrder(second.window),
      'the order chosen by dragging should still be there after a restart'
    ).toEqual(moved);
  } finally {
    // Put the default back before anything else runs, and before handing the machine back.
    await clearSavedOrder(second.window);
    await closeCatalaseWithin(second.app);
  }
});

/**
 * The old one-click shortcut is kept, now built on the same mechanism. It moves chat one
 * position left (or to position 2 when it is already leftmost), rather than toggling between
 * two fixed layouts.
 */
test('the Move chat shortcut still moves the chat panel', async ({}, testInfo) => {
  testInfo.setTimeout(240_000);
  const { app, window } = await launchCatalase();
  try {
    await ready(window);
    await clearSavedOrder(window);

    const before = await visualOrder(window);
    const chatBefore = before.indexOf('#chat-sidebar');

    await window.locator('#chat-position-toggle').click();
    await window.waitForTimeout(400);

    const after = await visualOrder(window);
    expect(after.indexOf('#chat-sidebar'), 'Move chat should move the chat panel').not.toBe(chatBefore);
    expect(after, 'all three panels should still be present').toHaveLength(3);
    await expect(window.locator('#chat-sidebar'), 'chat should stay visible after moving').toBeVisible();
  } finally {
    await clearSavedOrder(window);
    await closeCatalaseWithin(app);
  }
});
