// Catalase — 3 switchable top-level layouts (editor-first / chat-first /
// zen), persisted per-workspace (see main.js's workspace:getViewMode/
// setViewMode wiring). Built entirely as presets over the EXISTING
// panelOrder.js (order) and resizablePanels.js (size/filler) primitives --
// no new layout math. Which panel becomes the "filler" (gets all leftover
// width) is governed purely by resizablePanels.js's isFiller(): whichever
// panel has the HIGHEST CSS `order` value (i.e. is visually rightmost) is
// automatically the filler, with no separate size flag anywhere -- so the
// `order` array below is the single most consequential line per preset;
// get the rightmost entry wrong and the wrong panel silently dominates.
export const VIEW_MODES = {
  'editor-first': {
    order: ['left-sidebar', 'chat-sidebar', 'main-column'],
    hidden: [],
    // main-column (last in order) is the filler -- no basis to force on it.
    sizes: { leftSidebar: 240, chatSidebarV2: 560 },
  },
  'chat-first': {
    order: ['left-sidebar', 'main-column', 'chat-sidebar'],
    hidden: [],
    // chat-sidebar (last in order) is the filler. main-column stays
    // visible and narrow, not hidden -- one drag from full width, never
    // gone entirely (the "editor optional, not editor absent" ask).
    sizes: { leftSidebar: 240, mainColumn: 360 },
  },
  zen: {
    // Order is moot with only one panel visible, but kept consistent with
    // chat-first's so re-entering editor-first/chat-first from zen doesn't
    // depend on zen's own (irrelevant) order value.
    order: ['left-sidebar', 'main-column', 'chat-sidebar'],
    hidden: ['left-sidebar', 'main-column', 'global-toolbar'],
    sizes: {},
  },
};

const PANEL_KEY_TO_STORAGE_KEY = {
  'left-sidebar': 'leftSidebar',
  'main-column': 'mainColumn',
  'chat-sidebar': 'chatSidebarV2',
};

const ALL_HIDEABLE_KEYS = ['left-sidebar', 'main-column', 'global-toolbar'];

function hideableEl(key, panelEls, toolbarEl) {
  return key === 'global-toolbar' ? toolbarEl : panelEls[key];
}

// panelEls/toolbarEl: real DOM elements. applyOrder/saveOrder/
// reclampAllHorizontalPanels: injected from panelOrder.js/resizablePanels.js
// rather than imported directly, matching this codebase's existing
// callback-options convention (createChatPanel etc.) -- keeps this module
// decoupled from those files' exact export shape.
//
// `reset` distinguishes the two reasons a mode gets applied:
//   reset=true   the user explicitly clicked a layout button: the preset's
//                order and sizes win, and any arrangement they had dragged
//                together is forgotten (clearSavedOrder).
//   reset=false  start-up / opening a folder / leaving zen: the mode only
//                decides what is visible. The user's own dragged order and
//                dragged sizes are kept; the preset's order and sizes are
//                used only where the user has not set their own. Nothing is
//                persisted -- applying a mode must never overwrite what the
//                user arranged.
// Returns the order that was actually applied (or null for an unknown mode).
export function applyViewMode(mode, { panelEls, toolbarEl, applyOrder, loadSavedOrder, clearSavedOrder, reclampAllHorizontalPanels, reset = false }) {
  const preset = VIEW_MODES[mode];
  if (!preset) return null;

  // 1. Un-hide anything not in THIS preset's hidden list first -- switching
  // directly zen -> chat-first must not leave left-sidebar stuck hidden
  // from a stale zen application.
  for (const key of ALL_HIDEABLE_KEYS) {
    const el = hideableEl(key, panelEls, toolbarEl);
    if (el && !preset.hidden.includes(key)) el.style.display = '';
  }

  // 2. Order -- reuses panelOrder.js's real mechanism, so drag-reorder and
  // #chat-position-toggle both stay perfectly in sync with whatever a
  // preset last set, rather than this module inventing a parallel one.
  if (reset) clearSavedOrder?.();
  const order = (!reset && loadSavedOrder?.()) || preset.order;
  applyOrder(order, panelEls);

  // 3. This preset's hidden list.
  for (const key of preset.hidden) {
    const el = hideableEl(key, panelEls, toolbarEl);
    if (el) el.style.display = 'none';
  }

  // 4. Forced sizes for non-filler panels -- written directly into
  // resizablePanels.js's own localStorage convention plus inline
  // flex/width, rather than adding a new "setSize" export there for what
  // is otherwise this module's one-off need.
  for (const [panelKey, storageKey] of Object.entries(PANEL_KEY_TO_STORAGE_KEY)) {
    const px = preset.sizes[storageKey];
    if (px == null) continue; // this panel is the filler in this preset -- no basis to force
    if (!reset) {
      // Keep a size the user (or an earlier layout click) already stored.
      let stored = null;
      try { stored = localStorage.getItem('catalase.panelSize.' + storageKey); } catch {}
      if (stored != null) continue;
    }
    try { localStorage.setItem('catalase.panelSize.' + storageKey, String(px)); } catch {}
    const el = panelEls[panelKey];
    if (el) { el.style.flex = `0 0 ${px}px`; el.style.width = `${px}px`; }
  }

  reclampAllHorizontalPanels();
  return order;
}

// Does the CURRENT live layout (order + non-filler sizes) match a named
// preset exactly? Used to keep the 3-way toggle honest after a manual
// drag-reorder/resize drifts the layout away from whatever was last
// clicked -- returns null (no match) rather than lying about which preset
// is "active" when the user has customized past one.
export function detectCurrentViewMode(panelEls, toolbarEl) {
  const liveOrder = (el) => parseInt(getComputedStyle(el).order, 10) || 0;
  const liveHidden = (el) => el && getComputedStyle(el).display === 'none';
  for (const [mode, preset] of Object.entries(VIEW_MODES)) {
    const orderMatches = preset.order.every((key, i) => {
      const el = panelEls[key];
      return el && liveOrder(el) === i * 10;
    });
    if (!orderMatches) continue;
    const hiddenMatches = ALL_HIDEABLE_KEYS.every((key) => {
      const el = hideableEl(key, panelEls, toolbarEl);
      return liveHidden(el) === preset.hidden.includes(key);
    });
    if (!hiddenMatches) continue;
    const sizesMatch = Object.entries(PANEL_KEY_TO_STORAGE_KEY).every(([panelKey, storageKey]) => {
      const px = preset.sizes[storageKey];
      if (px == null) return true; // filler panel in this preset, no fixed size to check
      const el = panelEls[panelKey];
      return el && Math.round(el.getBoundingClientRect().width) === px;
    });
    if (sizesMatch) return mode;
  }
  return null;
}
