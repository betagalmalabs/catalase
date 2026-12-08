import type { ElectronApplication } from '@playwright/test';

/**
 * Clicks a real item in the native application menu, in the main process.
 *
 * Native menus live outside the web DOM, so Playwright cannot reach them: a CDP key event
 * (`window.keyboard.press`) is delivered to the renderer and never consulted by Electron's
 * menu accelerator table. That means a menu accelerator CANNOT be exercised by pressing its
 * keys from a test — it has to be invoked as its MenuItem, which is what this does, and
 * which runs exactly the code path the accelerator runs (`item.click()` -> the template's
 * own `click` handler -> the IPC channel the renderer listens on).
 *
 * This matters for any test about a keyboard shortcut whose only registration is an
 * accelerator on this menu: Ctrl+W (File > Close Tab) and Ctrl+Shift+, (Preferences >
 * Settings) are both in that category on 1.0.27. A test that pressed the keys and asserted
 * nothing happened would be measuring Playwright, not the app.
 *
 * Extracted from menu-commands.spec.ts when a second spec (tabs-1-0-27) needed it.
 */
export async function clickMenuItem(
  app: ElectronApplication,
  menuLabel: string,
  itemLabel: string
): Promise<{ ok: boolean; reason?: string }> {
  return app.evaluate(
    ({ Menu }, { menuLabel: m, itemLabel: i }) => {
      const menu = Menu.getApplicationMenu();
      if (!menu) return { ok: false, reason: 'no application menu installed' };
      const top = menu.items.find((x) => x.label === m);
      if (!top?.submenu) return { ok: false, reason: `no top-level menu named ${m}` };
      const item = top.submenu.items.find((x) => x.label === i);
      if (!item) return { ok: false, reason: `no item named ${i} under ${m}` };
      item.click();
      return { ok: true };
    },
    { menuLabel, itemLabel }
  );
}

/** The accelerator string the menu registers for an item, or null if it registers none. */
export async function menuAccelerator(
  app: ElectronApplication,
  menuLabel: string,
  itemLabel: string
): Promise<string | null> {
  return app.evaluate(
    ({ Menu }, { menuLabel: m, itemLabel: i }) => {
      const top = Menu.getApplicationMenu()?.items.find((x) => x.label === m);
      const item = top?.submenu?.items.find((x) => x.label === i);
      return item?.accelerator ?? null;
    },
    { menuLabel, itemLabel }
  );
}
