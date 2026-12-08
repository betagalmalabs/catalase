import { test, expect } from '@playwright/test';
import { launchCatalase, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { clickMenuItem } from '../fixtures/menu';

/**
 * Native application menu — new in 0.0.4 (main/menu.js).
 *
 * 0.0.1 had no menu bar at all; 0.0.4 adds File/Edit/Selection/View/Go/Run/Marketplace.
 * Each item sends an IPC channel that the renderer maps to the same command function its
 * keyboard shortcuts use, so the wiring between the three layers (menu template ->
 * preload channel allow-list -> renderer dispatch map) is exactly the kind of thing that
 * breaks silently: a menu item whose channel is missing from the preload list simply does
 * nothing, with no error anywhere.
 *
 * Native menus live outside the DOM, so these click the real MenuItem in the main process
 * via `app.evaluate` (fixtures/menu.ts) — the same code path a user's click runs.
 */


test('the application menu is installed with the expected top-level menus', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const labels = await app.evaluate(({ Menu }) =>
      (Menu.getApplicationMenu()?.items ?? []).map((i) => i.label)
    );
    expect(labels).toEqual(
      expect.arrayContaining(['File', 'Edit', 'Selection', 'View', 'Go', 'Run', 'Marketplace'])
    );
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('View > Toggle Terminal reaches the renderer and toggles the terminal panel', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const terminal = window.locator('#terminal-panel');
    await expect(terminal).toBeVisible({ timeout: 30_000 });

    expect(await clickMenuItem(app, 'View', 'Toggle Terminal')).toMatchObject({ ok: true });
    await expect(terminal).toBeHidden({ timeout: 10_000 });

    expect(await clickMenuItem(app, 'View', 'Toggle Terminal')).toMatchObject({ ok: true });
    await expect(terminal).toBeVisible({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('View > Toggle Chat Panel reaches the renderer', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = window.locator('#chat-sidebar');
    await expect(chat).toBeVisible({ timeout: 30_000 });

    expect(await clickMenuItem(app, 'View', 'Toggle Chat Panel')).toMatchObject({ ok: true });
    await expect(chat).toBeHidden({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * REGRESSION GUARD for a confirmed 0.0.4 bug — the Marketplace menu item does nothing.
 *
 * `main/menu.js` builds a Marketplace menu whose item sends `menu:toggleMarketplace`, and
 * the renderer has a handler for exactly that channel in its menu dispatch map
 * (`"menu:toggleMarketplace": () => FE.toggle()`). But `main/preload.js`'s
 * `onMenuCommand` subscribes to a hard-coded channel allow-list which omits
 * `menu:toggleMarketplace` — every other menu channel is listed. So the main process
 * sends the message, nothing is subscribed to it, and the click is silently swallowed.
 *
 * The toolbar button is unaffected (it has its own click listener, see the test below),
 * which is why this is easy to miss.
 *
 * FIXED IN 0.1.0 — `menu:toggleMarketplace` is in the preload allow-list, and the list
 * now carries a comment warning that a channel missing from it fails silently. Live
 * regression guard from here on: this whole class of bug is invisible by construction
 * (the menu item looks fine and simply does nothing), so it needs a test, not review.
 */
test('Marketplace > Show Marketplace opens the marketplace overlay', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const panel = window.locator('#marketplace-panel');
    await expect(panel).toBeHidden();

    expect(await clickMenuItem(app, 'Marketplace', 'Show Marketplace')).toMatchObject({ ok: true });

    await expect(
      panel,
      'the Marketplace menu item should open the marketplace overlay'
    ).toBeVisible({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('the Marketplace toolbar button does open the overlay (contrast to the menu item)', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const panel = window.locator('#marketplace-panel');
    await expect(panel).toBeHidden();

    await window.locator('#marketplace-toggle').click();
    await expect(panel).toBeVisible({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});


/**
 * B16 — Preferences > Settings, and its Ctrl+Shift+, accelerator, do nothing.
 *
 * This is the exact failure this file's header warns about: a menu item whose channel is
 * missing from the renderer's dispatch map "simply does nothing, with no error anywhere".
 *
 * FIXED in 0.0.1-alpha. The release notes claim it ("Preferences > Settings menu item now
 * opens Settings (it did nothing before)") and the claim holds: the renderer's dispatch map
 * gained the missing entry, verified in the 0.0.1-alpha bundle --
 *     "menu:toggleSettings":()=>Su("settings"),
 * where 1.0.27's bundle did not contain that string at all. The @known-bug tag is therefore
 * dropped and this is a live regression test again (see README, "Known-bug guards").
 *
 * The test body is UNCHANGED from the version that failed on 1.0.27 and 1.0.26, which is
 * what makes it worth keeping: it fails if the dispatch entry is ever dropped again.
 *
 * HISTORICAL, as measured on 1.0.27: the MenuItem existed, `item.click()` reported ok, and
 * `#settings-panel` stayed `hidden` with `display: none`. Ctrl+Shift+, did nothing either.
 *
 * THE CHAIN, inspected across both builds:
 *   main/menu.js:105   { label: 'Settings', accelerator: 'CmdOrCtrl+Shift+,',
 *                        click: () => send(getWindow(), 'menu:toggleSettings') }     present
 *   main/preload.js    'menu:toggleSettings' is in the allow-list                    present
 *   renderer bundle    the dispatch map has 22 `menu:*` keys and this is NOT one of
 *                      them - the string does not occur in the bundle at all         MISSING
 *
 * Identical in 1.0.26, so it was pre-existing rather than a 1.0.27 regression. It was
 * latent while the toolbar button worked; B14 blocked that button too, which is what made
 * it worth its own guard. B14 is STILL open on 0.0.1-alpha, so this path mattering again
 * is one dropped line away.
 *
 * There was a second, independent reason the chord could not work. The renderer also registers
 * `window.addEventListener('keydown', e => e.ctrlKey && e.shiftKey && e.key === ',' ...)`,
 * and with Shift held `event.key` is '<', not ',' — measured on this machine:
 *   Control+Shift+Comma -> { key: '<', code: 'Comma', ctrl: true, shift: true }
 *   Control+Comma       -> { key: ',', code: 'Comma', ctrl: true, shift: false }
 * So even if the accelerator did not consume the chord first, that listener would not fire.
 * Matching on `event.code` rather than `event.key` is the usual fix for that half.
 *
 */
test('Preferences > Settings opens the Settings panel', async ({}, testInfo) => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const panel = window.locator('#settings-panel');
    await expect(panel).toBeHidden();

    const result = await clickMenuItem(app, 'Preferences', 'Settings');
    expect(result, 'precondition: the menu item exists and was clicked').toMatchObject({ ok: true });

    await window.waitForTimeout(2_000);
    const state = await window.evaluate(() => {
      const p = document.getElementById('settings-panel');
      return { hidden: p?.hidden ?? null, display: p ? getComputedStyle(p).display : null };
    });
    testInfo.annotations.push({ type: 'measured', description: JSON.stringify(state) });

    await expect(
      panel,
      'the menu item sends menu:toggleSettings; the renderer gained a handler for it in ' +
        '0.0.1-alpha, so the panel must open'
    ).toBeVisible({ timeout: 10_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * Kept from the B16 round: activating the same button from the keyboard opens Settings.
 * With the menu path fixed this is no longer the only way in, but it is still the route
 * `SettingsPanel.openForTest()` uses to get around B14, so it needs to keep working.
 */
test('focusing the Settings button and pressing Enter does open Settings', async () => {
  const { app, window } = await launchCatalase();
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const panel = window.locator('#settings-panel');
    await expect(panel).toBeHidden();

    await window.locator('#settings-toggle').focus();
    await window.keyboard.press('Enter');

    await expect(panel).toBeVisible({ timeout: 15_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});
