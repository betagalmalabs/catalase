import type { ElectronApplication, Page } from '@playwright/test';

/**
 * Saved panel-layout state: read it, clear it, put it back.
 *
 * WHY THIS EXISTS, and it is worth reading before using it.
 *
 * Until the 0.0.1-alpha build of 2026-10-24 15:51, applying a layout also SAVED that
 * layout's canonical panel order and widths over whatever the user had dragged, on every
 * launch (defect B17). That bug had a side effect nobody noticed: it meant no test could
 * leak layout state into another, because every launch wiped the slate.
 *
 * Fixing B17 removed the wipe. Applying a layout now READS the saved arrangement and
 * prefers it, which is correct — and three specs immediately failed, not because the product
 * regressed but because they had been relying on the bug to clean up after each other:
 *
 *   view-modes-1-0-27        "a project with no saved layout opens in Chat-first"
 *                            got [main-column, chat-sidebar, left-sidebar] instead of the
 *                            canonical order -- panel-reorder had dragged a grip earlier in
 *                            the run and the order survived, as it now should
 *   ui-layout-and-overlays   "chat is the dominant panel" -- the file tree came back 680px
 *                            wide because an earlier test had resized it
 *
 * So: any test that asserts a DEFAULT layout must clear this state first, and any test that
 * deliberately changes the layout must put it back. That is the same rule the collapsible-
 * Settings spec learned (see settings-collapsible-0-0-1.spec.ts): a test that leaves state
 * behind has to restore it.
 *
 * TWO STORES, because the app uses two. Panel WIDTHS and the chat position live in
 * localStorage under `catalase.panelSize.*` / `catalase.chatPosition`. The panel ORDER lives
 * in the preferences file under `ui.panelOrder` -- it was moved out of localStorage in 1.0.8
 * because localStorage was not durable enough across a fast quit (defect B8). Clearing one
 * and not the other leaves half the arrangement in place, which is worse than clearing
 * neither because it looks clean.
 */

/**
 * localStorage keys that hold any part of the arrangement.
 *
 * `panelOrder` is included deliberately. The order has lived in BOTH stores: 1.0.5 kept it
 * in localStorage, and 1.0.8 moved it into the preferences file (`ui.panelOrder`) because
 * localStorage was not durable enough across a fast quit (defect B8). A cleanup that handles
 * only one of the two leaves half the arrangement behind — which is exactly how a stale
 * order survived into `ui-layout-and-overlays` and stretched the file tree to 680px while
 * every saved WIDTH had been cleared correctly.
 */
export const LAYOUT_STORAGE_KEYS = /^catalase\.(panelSize\.|panelOrder(\.custom)?$|chatPosition$)/;

/**
 * 15:06 build, 2026-10-25: the renderer renamed the saved order. It now reads
 * localStorage `catalase.panelOrder.custom` and preferences `ui.customPanelOrder`
 * (`loadSavedOrder` returns null when absent, so a layout's own order applies). The old
 * names are still cleared so a profile written by an earlier build is not left half-reset.
 * Without this, a cleanup that only knew the old names reported success and left the
 * dragged order in place, and the default-layout specs measured it.
 */
const PREF_ORDER_KEYS = ['panelOrder', 'customPanelOrder'] as const;

export interface LayoutState {
  /** The matching localStorage entries. */
  storage: Record<string, string>;
  /** `ui.customPanelOrder` (or, for an older build, `ui.panelOrder`) from the preferences file, or null when unset. */
  panelOrder: string[] | null;
}

/** Everything that makes up a saved arrangement, for restoring later. */
export async function readLayoutState(window: Page): Promise<LayoutState> {
  const storage = await window.evaluate((pattern) => {
    const re = new RegExp(pattern);
    const out: Record<string, string> = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && re.test(key)) out[key] = localStorage.getItem(key) ?? '';
      }
    } catch {
      /* storage unavailable */
    }
    return out;
  }, LAYOUT_STORAGE_KEYS.source);

  const panelOrder = await window
    .evaluate(async () => {
      try {
        const prefs = await (window as unknown as { catalase: { preferences: { getAll(): Promise<{ ui?: { panelOrder?: string[] | null; customPanelOrder?: string[] | null } }> } } })
          .catalase.preferences.getAll();
        return prefs.ui?.customPanelOrder ?? prefs.ui?.panelOrder ?? null;
      } catch {
        return null;
      }
    })
    .catch(() => null);

  return { storage, panelOrder };
}

/**
 * Clears both stores, so the next layout application falls back to the mode's own defaults.
 *
 * Call this in a test that asserts a DEFAULT arrangement. It does NOT reload the window:
 * the renderer reads these at start-up, so clear them and then launch (or reload) for the
 * change to show. Clearing after the panels are already laid out changes nothing on screen —
 * the same trap the composer-resize spec hit with `catalase.chatInputHeight`.
 */
export async function clearLayoutState(window: Page): Promise<void> {
  const result = await window.evaluate(async (pattern) => {
    const re = new RegExp(pattern);
    const out = { removed: [] as string[], storageError: null as string | null, prefsError: null as string | null };
    try {
      for (const key of Object.keys(localStorage)) {
        if (re.test(key)) {
          localStorage.removeItem(key);
          out.removed.push(key);
        }
      }
    } catch (e) {
      out.storageError = String(e);
    }
    try {
      await (window as unknown as { catalase: { preferences: { setSection(s: string, v: unknown): Promise<unknown> } } })
        .catalase.preferences.setSection('ui', { panelOrder: null, customPanelOrder: null });
    } catch (e) {
      out.prefsError = String(e);
    }
    return out;
  }, LAYOUT_STORAGE_KEYS.source);

  // DO NOT make this fail open. An earlier version of this helper wrapped both halves in
  // `.catch(() => {})`, so a clear that silently did nothing was indistinguishable from one
  // that worked -- and a test asserting a DEFAULT layout then measured leftover state and
  // failed somewhere far away, with a message about panel widths. Same shape as the
  // progress-text matcher that "passed" by never matching: a cleanup that cannot report its
  // own failure is not a cleanup.
  if (result.storageError) {
    throw new Error(`clearLayoutState could not clear localStorage: ${result.storageError}`);
  }
  if (result.prefsError) {
    throw new Error(
      `clearLayoutState could not reset ui.panelOrder: ${result.prefsError}. The panel order ` +
        'lives in the preferences file as well as localStorage, so leaving it behind means ' +
        'half the arrangement survives.'
    );
  }

  // And verify, rather than trusting the writes: read both stores back.
  const after = await readLayoutState(window);
  const remaining = Object.keys(after.storage);
  if (remaining.length > 0) {
    throw new Error(`clearLayoutState left localStorage keys behind: ${remaining.join(', ')}`);
  }
  if (after.panelOrder) {
    throw new Error(`clearLayoutState left ui.panelOrder behind: ${JSON.stringify(after.panelOrder)}`);
  }
}

/** Puts back exactly what `readLayoutState` returned. */
export async function restoreLayoutState(window: Page, state: LayoutState): Promise<void> {
  await clearLayoutState(window);
  await window
    .evaluate((entries) => {
      try {
        for (const [key, value] of entries) localStorage.setItem(key, value);
      } catch {
        /* storage unavailable */
      }
    }, Object.entries(state.storage))
    .catch(() => {
      /* window may be closing */
    });

  if (state.panelOrder) {
    await window
      .evaluate(async (order) => {
        try {
          await (window as unknown as { catalase: { preferences: { setSection(s: string, v: unknown): Promise<unknown> } } })
            .catalase.preferences.setSection('ui', { customPanelOrder: order });
        } catch {
          /* preferences unavailable */
        }
      }, state.panelOrder)
      .catch(() => {
        /* window may be closing */
      });
  }
}

/**
 * Convenience for the common shape: snapshot, run, restore — even if the body throws.
 * `app` is accepted only to make it obvious at the call site which instance is being
 * mutated; it is not otherwise used.
 */
export async function withLayoutRestored(
  _app: ElectronApplication,
  window: Page,
  body: () => Promise<void>
): Promise<void> {
  const saved = await readLayoutState(window);
  try {
    await body();
  } finally {
    await restoreLayoutState(window, saved);
  }
}
