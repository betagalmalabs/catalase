// Catalase — draggable panel splitters.
//
// Every major panel (file tree, git panel, editor/terminal split, chat
// sidebar) had a fixed size in index.html with no way for the user to
// adjust it. This adds a real drag handle between adjacent panels and
// persists each size to localStorage so it survives a restart — a splitter
// that resets on every launch is barely better than none.
//
// Deliberately vanilla drag math (mousedown/mousemove/mouseup) rather than
// a resize-observer library: the layout is flex-based, so resizing is just
// writing a new flex-basis (or width/height) on the panel being dragged,
// which is the same mechanism the fixed inline styles already used.

const STORAGE_PREFIX = 'catalase.panelSize.';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function loadSize(key, fallback) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    const parsed = raw ? parseFloat(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function saveSize(key, value) {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, String(value));
  } catch {
    // Best-effort persistence — a user with localStorage disabled/full
    // still gets working resize for the session, just not across restarts.
  }
}

// Per-keystroke resize step for keyboard splitter operation. 16px is the
// same order of magnitude as a per-frame mouse drag, so holding an arrow
// key covers the useful size range in a press-and-hold rather than
// requiring dozens of separate presses.
const KEYBOARD_STEP = 16;

/**
 * WAI-ARIA separator pattern for resizable splitters. A handle with
 * role="separator" that can only be driven by the mouse is a real
 * accessibility failure (keyboard-only users get zero panel-resize
 * capability — found by the 780-scenario sweep, scenarios #255/#267/#273):
 * this makes the handle tabbable, gives it an accessible name plus live
 * min/current/max values, and wires arrow keys (Left/Right on horizontal
 * splitters, Up/Down on vertical, honoring the same `invert` sign the
 * mouse drag uses) and Home/End (jump to min/max).
 *
 * getRange() is re-queried on every keystroke rather than cached — a
 * splitter's max (e.g. the split handle's ceiling is its container's
 * height) legitimately changes when the window resizes or panels above it
 * change, and a cached bound silently resizes the panel out of existence.
 */
function makeHandleKeyboardOperable(handle, { axis, invert = false, label, getRange, applySize }) {
  handle.tabIndex = 0;
  handle.setAttribute('aria-label', label);
  const syncAria = () => {
    const { min, max, current } = getRange();
    handle.setAttribute('aria-valuemin', String(Math.round(min)));
    handle.setAttribute('aria-valuemax', String(Math.round(max)));
    handle.setAttribute('aria-valuenow', String(Math.round(current)));
  };
  syncAria();

  const forwardKey = axis === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
  const backKey = axis === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
  handle.addEventListener('keydown', (event) => {
    let dir = 0;
    if (event.key === forwardKey) dir = invert ? -1 : 1;
    else if (event.key === backKey) dir = invert ? 1 : -1;
    else if (event.key === 'Home') {
      event.preventDefault();
      applySize(getRange().min);
      syncAria();
      return;
    } else if (event.key === 'End') {
      event.preventDefault();
      applySize(getRange().max);
      syncAria();
      return;
    } else {
      return; // unhandled key — let it bubble (tab, etc.)
    }
    event.preventDefault();
    const { min, max, current } = getRange();
    applySize(clamp(current + dir * KEYBOARD_STEP, min, max));
    syncAria();
  });

  return { syncAria };
}

/**
 * Makes `panelEl`'s width (or height, for direction 'row') draggable via a
 * handle inserted at `handleSide` ('after' or 'before' the panel).
 *
 * @param {HTMLElement} panelEl - the element whose size is being adjusted.
 * @param {object} opts
 * @param {'horizontal'|'vertical'} opts.axis - 'horizontal' drags width, 'vertical' drags height.
 * @param {'start'|'end'} opts.edge - which edge of panelEl the handle sits on ('end' = right/bottom).
 * @param {number} opts.min
 * @param {number} opts.max
 * @param {number} opts.initial - used only if no persisted size exists yet.
 * @param {string} opts.storageKey - persistence key; omit to skip persistence.
 * @param {boolean} [opts.invert] - if true, dragging toward the panel's own
 *   edge shrinks it instead of growing it (needed when the handle is on the
 *   panel's "start" side but the panel is anchored from the end, as with
 *   the chat sidebar which is flex 0 0 <width> anchored to the right).
 */
// Keeps a horizontal handle's visual (flex `order`) position glued to the
// panel it belongs to, independent of raw DOM order. Bug found live: the
// chat-primary layout (index.html's body[data-chat-layout="primary"] rules)
// visually reorders #left-sidebar/#chat-sidebar/#main-column via CSS
// `order`, but a handle inserted via panelEl.before()/after() only affects
// DOM position, not visual position under flex -- so two unordered (order:0
// by default) handles ended up rendering stacked on top of each other at
// the wrong screen location, and a real drag landed on whichever handle
// happened to be on top rather than the one the user could see/aimed for.
// Reported live via screenshot: dragging any splitter appeared to do
// nothing because the visible handle wasn't the one actually receiving the
// mouse events. Setting the handle's own `order` to match its edge panel's
// CURRENT computed order (re-read, not cached, since data-chat-position can
// flip left-sidebar/chat-sidebar's order at runtime via the position
// toggle) keeps the handle visually adjacent to its panel in every mode.
function syncHandleOrderToPanel(handle, panelEl, edge) {
  // CSS `order` accepts only an <integer> -- a fractional nudge (e.g. "0.5")
  // is invalid and silently rejected by the CSSOM. This function is only
  // ever used for the 3 panels panelOrder.js manages (left-sidebar/
  // chat-sidebar/main-column, the only horizontal-axis makeResizable()
  // callers) -- applyOrder() already scales THEIR order by *10 (0/10/20,
  // not 0/1/2) specifically so a handle can land strictly between a panel
  // and its neighbor via a plain +-1 offset, without needing to re-scale
  // here too (re-multiplying an already-scaled value would place the
  // handle nowhere near its intended neighbor once panels aren't just
  // 0/1/2 apart).
  //
  // Direction matters here, not just adjacency: this originally always
  // placed the handle AFTER the panel regardless of `edge`, which happened
  // to look right under the old fixed 2-state left/right layout (the only
  // edge:'start' panel, chat-sidebar, was always next to a lower-order
  // neighbor, so "after" and "before" landed in the same visual spot by
  // coincidence). Real drag-to-any-position reordering (panelOrder.js)
  // breaks that coincidence -- a panel can now legitimately have
  // edge:'start' while sitting at the END of the order, where "after" is
  // wrong (nothing there to attach to) and the handle must go BEFORE it
  // instead. Found live: main-column's own edge resize handle rendered on
  // the wrong side and its drag had zero effect once real reordering put it
  // at a position the old always-after formula didn't anticipate.
  const panelOrder = parseInt(getComputedStyle(panelEl).order, 10) || 0;
  handle.style.order = String(panelOrder + (edge === 'start' ? -1 : 1));
  resolveFlushHandleOverlaps();
}

// Every .resize-handle-horizontal gets a 3px hit-area extension on each
// side (index.html's .resize-handle-horizontal::before) so it's easier to
// grab than its 4px visible line -- fine when a panel's own content sits
// between two handles, but drag-to-any-position reordering (panelOrder.js)
// can legitimately land two INDEPENDENT dedicated handles (e.g. main-
// column's own edge handle and chat-sidebar's edge:'start' handle) flush
// against each other with no panel between them. Their extended hit-areas
// then overlap by up to 6px, and elementFromPoint() always resolves that
// overlap to whichever handle is later in DOM/paint order -- so the
// earlier handle loses most of its own nominal box to its neighbor and
// mouse drags on it silently do nothing (keyboard arrow-key resize still
// works since that doesn't go through hit-testing). Found live: main-
// column's handle became un-draggable by mouse once real reordering placed
// it directly against chat-sidebar's handle.
//
// Fix: after every reorder, geometrically detect horizontal handles sitting
// closer together than the combined hit-area extension and give each one a
// modifier class that pulls its hit-area back to the shared midpoint
// instead of the full 3px -- the two hit-areas then tile the gap evenly
// with no overlap, rather than both claiming all of it. Purely geometric
// (not order-number-based) so it stays correct regardless of how
// panelOrder.js's order scale evolves.
const HIT_AREA_PX = 3;
function resolveFlushHandleOverlaps() {
  requestAnimationFrame(() => {
    const handles = Array.from(document.querySelectorAll('.resize-handle-horizontal'))
      .map((el) => ({ el, rect: el.getBoundingClientRect() }))
      .sort((a, b) => a.rect.left - b.rect.left);
    for (const { el } of handles) {
      el.classList.remove('resize-handle-tight-start', 'resize-handle-tight-end');
    }
    for (let i = 0; i < handles.length - 1; i++) {
      const gap = handles[i + 1].rect.left - handles[i].rect.right;
      if (gap < HIT_AREA_PX * 2) {
        handles[i].el.classList.add('resize-handle-tight-end');
        handles[i + 1].el.classList.add('resize-handle-tight-start');
      }
    }
  });
}

// Every horizontal-axis makeResizable() instance registers itself here so
// effectiveMax() below can see what the OTHER fixed-size horizontal panels
// currently occupy -- a per-panel max alone can't prevent the sum of two
// independent panels from exceeding the window, since neither call site
// knows about the other's current size. Also lets reclampAllHorizontalPanels()
// (called once after all 3 top-level panels exist, since chat-sidebar's and
// main-column's makeResizable() calls happen at different points in main.js's
// startup sequence and each only knows about panels registered before it)
// re-check every panel's size against the full, final set, and lets
// syncFillerFlex() below pick the visually-last panel as the slack absorber.
const horizontalPanelRegistry = new Map(); // panelEl -> { sizeProp, reclamp, min, storageKey }

// The registered panel rendered immediately BEFORE this one (highest computed
// order still below el's). Used by filler-drag delegation below: the filler's
// own boundary handle sits between its visual neighbor and itself, so a drag
// there must resize that neighbor -- dragging the filler's size does nothing
// visible, because flex-grow instantly re-absorbs whatever the drag gives it.
function visualPrevRegistered(el) {
  const myOrder = parseInt(getComputedStyle(el).order, 10) || 0;
  let best = null;
  let bestOrder = -Infinity;
  for (const [otherEl, entry] of horizontalPanelRegistry) {
    if (otherEl === el) continue;
    const order = parseInt(getComputedStyle(otherEl).order, 10) || 0;
    if (order < myOrder && order > bestOrder) {
      best = { el: otherEl, entry };
      bestOrder = order;
    }
  }
  return best;
}

// Measured width of every horizontal resize handle currently in the DOM.
// The between-panel budget math below sizes panels against window.innerWidth
// minus the panels' minimums, but the HANDLES between them (4px each, plus
// sub-pixel fractional layout rounding) also consume width -- found live:
// growing chat to its computed max left the editor panel overflowing the
// window edge by ~13px, the same push-past-the-edge failure class as the
// original unclickable-handle bug. A small cushion on top covers rounding.
function totalHandleWidthPx() {
  let total = 0;
  for (const h of document.querySelectorAll('.resize-handle-horizontal')) {
    total += h.getBoundingClientRect().width;
  }
  return total + 4; // cushion for sub-pixel/fractional rounding
}

// FILLER MODEL (2026-10-01, user-reported: ~300px of dead black space to the
// right of the editor on a wide window, and no panel could be made wider than
// its hardcoded cap): makeResizable used to write `flex: 0 0 Npx` (grow:0) on
// every panel it sized, so once anything was resized NO panel absorbed
// leftover window width -- a 1920px window with panels summing to 1600px
// showed a 320px dead band, and the old static caps (chat 900, explorer 600)
// blocked "make it as wide as I want" on large monitors regardless.
//
// The fix has two halves:
//   1. The visually-LAST horizontal panel is the FILLER: it gets
//      `flex: 1 1 <basis>px` so it always absorbs leftover width (and yields
//      it when a neighbor grows), plus an inline min-width floor so it can
//      never be squeezed below its configured minimum. Its persisted size
//      becomes its basis/floor, not a ceiling.
//   2. effectiveMax() for every non-filler panel is budget-based:
//      window width minus the other panels' effective minimums -- NOT the
//      old static per-panel caps -- so chat can grow to nearly the full
//      window (down to the others' minimums) on any monitor size.
function syncFillerFlex() {
  const entries = [...horizontalPanelRegistry.entries()];
  if (entries.length < 2) return;
  const ordered = entries
    .map(([el, entry]) => ({ el, entry, order: parseInt(getComputedStyle(el).order, 10) || 0 }))
    .sort((a, b) => a.order - b.order);
  const filler = ordered[ordered.length - 1];
  for (const { el, entry } of ordered) {
    // Basis: the inline flex-basis already applied by a drag/reclamp
    // (e.g. "0 0 717px"); fall back to the live rendered width for panels
    // with no inline flex yet (main.js resets main-column's inline flex to
    // '' when it moves to the middle slot).
    const basisMatch = el.style.flex.match(/([\d.]+)px$/);
    const basis = basisMatch ? basisMatch[1] : Math.round(el.getBoundingClientRect()[entry.sizeProp]);
    if (el === filler.el) {
      // grow:1 shrink:1 basis -- always fills, always yields, never below min.
      el.style.flex = `1 1 ${basis}px`;
      el.style.minWidth = `${filler.entry.min}px`;
    } else if (el.style.flex !== `0 0 ${basis}px`) {
      el.style.flex = `0 0 ${basis}px`;
      el.style.minWidth = '';
    }
  }
}

// Called once after every top-level horizontal panel has run makeResizable()
// -- main.js's chat-sidebar and main-column calls happen at different points
// in startup, so neither one's own effectiveMax() could see the other at ITS
// own setup time. A later persisted-size load can still independently exceed
// the window too (e.g. two panels each saved near their own max on a wider
// monitor), so this is also re-run on every window resize via each panel's
// own resizeListener -- this export covers the one moment no single panel's
// resize listener would otherwise fire: right after initial setup completes.
export function reclampAllHorizontalPanels() {
  syncFillerFlex();
  for (const { reclamp } of horizontalPanelRegistry.values()) reclamp();
  reconcileHorizontalBudget();
  syncFillerFlex(); // re-pick basis after any clamps above shifted sizes
}

// Global budget reconciliation: the per-panel reclamp() above ceilings each
// panel at "window minus every OTHER panel's MINIMUM", which is correct when
// ONE panel is oversized but not when TWO OR MORE are -- each can pass its
// own clamp individually while together exceeding the window, squeezing the
// filler against its min-width floor and pushing it past the right edge
// (whole-page horizontal scrollbar, editor partly off-screen). Found live on
// a 1086px window whose left-sidebar+chat were persisted at 863px combined
// (saved on a wider monitor): the 300px-min editor column sat 77px
// off-screen (right edge 1163 vs viewport 1086) even though every panel's
// own reclamp was satisfied. Redistributes the excess across the non-filler
// panels, proportionally to each one's headroom above its own minimum, so
// the row always fits and the filler keeps its floor.
function reconcileHorizontalBudget() {
  const entries = [...horizontalPanelRegistry.entries()];
  if (entries.length < 2) return;
  const ordered = entries
    .map(([el, entry]) => ({ el, entry, order: parseInt(getComputedStyle(el).order, 10) || 0 }))
    .sort((a, b) => a.order - b.order);
  const filler = ordered[ordered.length - 1];
  const nonFiller = ordered.slice(0, -1);
  if (!nonFiller.length) return;
  const sizeOf = (p) => p.el.getBoundingClientRect()[p.entry.sizeProp];
  const minOf = (p) => Math.max(p.entry.min, parseFloat(getComputedStyle(p.el).minWidth) || 0);
  const budget = window.innerWidth - totalHandleWidthPx() - minOf(filler);
  const sizes = nonFiller.map(sizeOf);
  const mins = nonFiller.map(minOf);
  let excess = sizes.reduce((a, b) => a + b, 0) - budget;
  if (excess <= 0.5) return; // fits (or sub-pixel rounding) -- nothing to do
  // Proportional-to-headroom shrink, iterated because each panel can only
  // give down to its own min: if one's headroom can't cover its share, it
  // floors there and the remaining excess redistributes to the others.
  for (let iter = 0; iter < 8 && excess > 0.5; iter++) {
    const headrooms = sizes.map((s, i) => Math.max(0, s - mins[i]));
    const headroomTotal = headrooms.reduce((a, b) => a + b, 0);
    if (headroomTotal <= 0.5) break; // all panels already at their mins
    let moved = 0;
    for (let i = 0; i < sizes.length; i++) {
      if (headrooms[i] <= 0) continue;
      const give = Math.min(headrooms[i], (excess * headrooms[i]) / headroomTotal);
      sizes[i] -= give;
      moved += give;
    }
    excess -= moved;
    if (moved <= 0.5) break;
  }
  for (let i = 0; i < nonFiller.length; i++) {
    const { el, entry } = nonFiller[i];
    const next = Math.round(sizes[i]);
    if (Math.abs(next - sizeOf(nonFiller[i])) < 1) continue;
    el.style.flex = `0 0 ${next}px`;
    el.style[entry.sizeProp] = `${next}px`;
    if (entry.storageKey) saveSize(entry.storageKey, next);
  }
}

// The window-resize path has the same multi-panel flaw as the startup path
// (each panel's own reclamp fires independently), and unlike startup it fires
// CONTINUOUSLY while the user drags the OS window edge -- so reconcile via a
// trailing rAF debounce rather than once-per-event.
let reconcileQueued = false;
function scheduleGlobalReconcile() {
  if (reconcileQueued) return;
  reconcileQueued = true;
  requestAnimationFrame(() => {
    reconcileQueued = false;
    if ([...horizontalPanelRegistry.keys()].length < 2) return;
    reconcileHorizontalBudget();
    syncFillerFlex();
  });
}

export function makeResizable(panelEl, { axis, edge, min, max, initial, storageKey, invert = false, siblingMinHeight = null } = {}) {
  const isHorizontal = axis === 'horizontal';
  const sizeProp = isHorizontal ? 'width' : 'height';

  // Window-width-aware ceiling: on the horizontal axis, this panel may grow
  // until every OTHER registered horizontal panel is at its own configured
  // minimum -- the binding constraint is the real window and the siblings'
  // floors, NOT the static `max` cap (which on a large monitor blocked
  // "make this panel as wide as I want"; found live, see syncFillerFlex
  // above).
  //
  // Vertical panels (terminal) get an analogous window-HEIGHT-aware
  // ceiling, added 2026-10-13 after a live repro: a persisted or
  // at-the-static-max terminal height (700px, or any value a taller
  // previous window had accepted) replayed verbatim on a shorter window
  // left the sibling (editor/preview) with 0px -- confirmed for both
  // Monaco itself and the new docx/xlsx/pptx preview tabs, whose
  // interactive sub-elements (e.g. the xlsx sheet-tab buttons) then sat
  // underneath the terminal in the hit-testing order and were
  // unclickable. `siblingMinHeight` (passed by main.js) is main-column's
  // floor for the editor/preview area; the ceiling is whatever's left of
  // the parent column's own rendered height after that floor and every
  // OTHER fixed-size child (title row, tabs row, resize handle) are
  // reserved. Walking the parent's actual children (rather than hardcoding
  // "title row + tabs row" heights) stays correct if that chrome ever
  // changes without this file needing an update too.
  const effectiveMax = () => {
    if (isHorizontal) {
      let othersMin = 0;
      for (const [otherEl, entry] of horizontalPanelRegistry) {
        if (otherEl === panelEl) continue;
        const cssMin = parseFloat(getComputedStyle(otherEl).minWidth) || 0;
        othersMin += Math.max(entry.min, cssMin);
      }
      return Math.max(min, window.innerWidth - othersMin - totalHandleWidthPx());
    }
    if (siblingMinHeight != null && panelEl.parentElement) {
      let fixedChrome = 0;
      for (const child of panelEl.parentElement.children) {
        // Skip this panel itself and every child whose computed flex-grow
        // is nonzero -- the latter is the flexible editor/preview slot,
        // identified by its own layout role rather than a hardcoded id so
        // this keeps working if tabs.js ever changes which element is
        // flex:1 (today #editor XOR #preview-host, depending on tab kind).
        if (child === panelEl) continue;
        if (parseFloat(getComputedStyle(child).flexGrow) > 0) continue;
        fixedChrome += child.getBoundingClientRect().height;
      }
      return Math.max(min, window.innerHeight - siblingMinHeight - fixedChrome);
    }
    return max;
  };

  // Shared by the resize listener below and reclampAllHorizontalPanels() --
  // re-reads the panel's CURRENT size and clamps it down if it no longer
  // fits, rather than only being checkable from inside this one closure.
  // Skipped for the current filler: its rendered width is "whatever slack
  // exists", not a user-chosen size, so clamping it would fight flex-grow.
  const isFiller = () => {
    const entries = [...horizontalPanelRegistry.keys()];
    if (entries.length < 2) return false;
    const order = (el) => parseInt(getComputedStyle(el).order, 10) || 0;
    return entries.every((el) => el === panelEl || order(panelEl) > order(el));
  };
  const reclamp = () => {
    if (isHorizontal && isFiller()) return;
    const current = panelEl.getBoundingClientRect()[sizeProp];
    const clamped = clamp(current, min, effectiveMax());
    if (clamped !== current) {
      panelEl.style.flex = `0 0 ${clamped}px`;
      panelEl.style[sizeProp] = `${clamped}px`;
      if (storageKey) saveSize(storageKey, Math.round(clamped));
    }
  };

  if (isHorizontal) horizontalPanelRegistry.set(panelEl, { sizeProp, reclamp, min, storageKey });

  const startSize = storageKey ? clamp(loadSize(storageKey, initial), min, effectiveMax()) : initial;
  panelEl.style.flex = `0 0 ${startSize}px`;
  panelEl.style[sizeProp] = `${startSize}px`;

  // Re-clamp on every window resize -- a size that fit the window at launch
  // (or after the last drag) can stop fitting if the OS window is later
  // made narrower, with no drag involved at all to trigger a re-check.
  // syncFillerFlex runs after: a resize doesn't change panel ORDER (filler
  // role is order-based), but clamps above may shift widths, so bases are
  // re-derived from the post-clamp layout.
  if (!isHorizontal && siblingMinHeight != null) {
    // Same reasoning as the horizontal branch below, for the vertical axis:
    // a window made SHORTER after the terminal was sized/persisted tall
    // must re-check that the editor/preview sibling still gets its floor.
    window.addEventListener('resize', reclamp);
  }
  if (isHorizontal) {
    window.addEventListener('resize', () => {
      reclamp();
      scheduleGlobalReconcile();
      syncFillerFlex();
    });
  }

  const handle = document.createElement('div');
  handle.className = `resize-handle resize-handle-${axis}`;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', isHorizontal ? 'vertical' : 'horizontal');
  if (isHorizontal) {
    // main.js calls makeResizable() for left-sidebar/chat-sidebar AFTER it
    // calls panelOrder.js's applyOrder() (deliberately ordered that way) --
    // but deferring to a microtask here is still the safest choice in case
    // that ordering ever shifts, letting any other synchronous top-level
    // main.js code finish first before the first real computed-order read.
    setTimeout(() => { syncHandleOrderToPanel(handle, panelEl, edge); syncFillerFlex(); }, 0);
    // panelOrder.js's applyOrder() dispatches 'catalasepanelorderchange' on
    // document.body every time the order changes (the "Move chat" button,
    // or a real drag-to-reorder) -- keep the handle glued to its panel's
    // current visual position for the lifetime of the panel, and re-pick
    // the filler (whichever panel is now visually last absorbs slack).
    document.body.addEventListener('catalasepanelorderchange', () => {
      syncHandleOrderToPanel(handle, panelEl, edge);
      syncFillerFlex();
    });
  }

  // The size applySizePx last wrote -- the flex BASIS, not the rendered
  // width. For the filler panel these differ (rendered = basis + slack), and
  // pointerup persists this, not the rendered width, or a resize of the
  // filler would save "window minus everything else" as its size.
  let lastAppliedBasis = null;

  const applySizePx = (next) => {
    // The current filler keeps flex-grow while being dragged: its basis is
    // adjusted (becoming its floor), but grow still absorbs window slack, so
    // the drag stays consistent with how the panel actually sizes.
    if (isHorizontal && isFiller()) {
      panelEl.style.flex = `1 1 ${next}px`;
      panelEl.style.minWidth = `${min}px`;
    } else {
      panelEl.style.flex = `0 0 ${next}px`;
    }
    panelEl.style[sizeProp] = `${next}px`;
    lastAppliedBasis = next;
  };
  const keyboard = makeHandleKeyboardOperable(handle, {
    axis,
    invert,
    label: `Resize ${storageKey || 'panel'} splitter`,
    getRange: () => ({
      min,
      max: effectiveMax(),
      current: panelEl.getBoundingClientRect()[sizeProp],
    }),
    applySize: (next) => {
      applySizePx(next);
      if (storageKey) saveSize(storageKey, Math.round(next));
    },
  });

  if (edge === 'end') {
    panelEl.after(handle);
  } else {
    panelEl.before(handle);
  }

  let dragging = false;
  let startPos = 0;
  let startSizePx = 0;
  // Filler-drag delegation (see onPointerDown): when the handle being dragged
  // belongs to the FILLER panel, the drag resizes its visual NEIGHBOR
  // instead -- the filler's flex-grow instantly re-absorbs any size taken
  // from it, so dragging its own size is a visual no-op, and the boundary
  // the user sees really separates the neighbor from the filler.
  let dragTarget = null;

  const onPointerDown = (event) => {
    dragging = true;
    if (isHorizontal) {
      const t = isFiller() && edge === 'start' ? visualPrevRegistered(panelEl) : null;
    }
    startPos = isHorizontal ? event.clientX : event.clientY;
    // For the filler panel, the RENDERED width is "basis + slack" -- starting
    // the drag math from it would pin next to the filled size (clamped by
    // effectiveMax, which the filled size already touches), making the drag
    // a no-op. Start from the basis instead.
    if (isHorizontal && isFiller()) {
      // Delegate to the visual neighbor when this filler's handle sits on
      // its start side -- i.e. genuinely BETWEEN the neighbor and the filler
      // (the default layout's editor handle: [chat][handle][editor-filler]).
      // A filler with an 'end'-side handle has that handle at the window's
      // far edge, not on a boundary, so delegation doesn't apply there.
      if (edge === 'start') dragTarget = visualPrevRegistered(panelEl);
      if (dragTarget) {
        // The drag resizes the NEIGHBOR: start from ITS current width
        // (non-filler, so rendered = basis).
        startSizePx = dragTarget.el.getBoundingClientRect()[sizeProp];
      } else {
        const basisMatch = panelEl.style.flex.match(/([\d.]+)px$/);
        startSizePx = basisMatch ? parseFloat(basisMatch[1]) : panelEl.getBoundingClientRect()[sizeProp];
      }
    } else {
      dragTarget = null;
      startSizePx = panelEl.getBoundingClientRect()[sizeProp];
    }
    document.body.classList.add(isHorizontal ? 'resizing-horizontal' : 'resizing-vertical');
    event.preventDefault();
  };

  const onPointerMove = (event) => {
    if (!dragging) return;
    const pos = isHorizontal ? event.clientX : event.clientY;
    let delta = pos - startPos;

    // Filler delegation: resize the NEIGHBOR with the RAW pointer delta.
    // Geometry of the default layout: [neighbor][handle][filler] -- dragging
    // the boundary right widens the neighbor (delta > 0 = neighbor grows),
    // and the filler yields the width automatically via flex-shrink. This
    // branch must run BEFORE the invert flip below: the handle's `invert`
    // flag describes the FILLER's orientation, not the neighbor's (found
    // live: with the flip applied first, the filler's inverted delta plus
    // the neighbor's own min-clamp canceled the drag to exactly zero).
    if (dragTarget) {
      let othersMin = 0;
      for (const [otherEl, entry] of horizontalPanelRegistry) {
        if (otherEl === dragTarget.el) continue;
        const cssMin = parseFloat(getComputedStyle(otherEl).minWidth) || 0;
        othersMin += Math.max(entry.min, cssMin);
      }
      const targetMax = Math.max(dragTarget.entry.min, window.innerWidth - othersMin - totalHandleWidthPx());
      const next = clamp(startSizePx + delta, dragTarget.entry.min, targetMax);
      dragTarget.el.style.flex = `0 0 ${next}px`;
      dragTarget.el.style[sizeProp] = `${next}px`;
      lastAppliedBasis = next;
      return;
    }

    // `invert` is the whole story here: a panel anchored so that its handle
    // sits on the side FARTHER from the panel's own bulk (e.g. the chat
    // sidebar is pinned to the window's right edge, with its handle on its
    // LEFT) needs dragging toward that far edge to grow it, i.e. the sign
    // flips relative to the raw pointer delta. `edge` alone does not
    // determine this — it only says which side of panelEl the handle
    // element sits on in the DOM, not which way growth reads visually —
    // so this is driven by invert alone, verified against real drags
    // rather than derived on paper (an earlier version combined edge and
    // invert with XOR and got two of four panels backwards).
    if (invert) delta = -delta;

    const next = clamp(startSizePx + delta, min, effectiveMax());
    applySizePx(next);
  };

  const onPointerUp = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing-horizontal', 'resizing-vertical');
    const savedKey = dragTarget ? dragTarget.entry.storageKey : storageKey;
    if (savedKey) {
      // Persist the BASIS, not the rendered width -- for the filler panel
      // these differ (rendered = basis + slack), and saving the rendered
      // width would record "window minus everything else" as the panel's
      // size, corrupting the persisted preference.
      const current = lastAppliedBasis ?? panelEl.getBoundingClientRect()[sizeProp];
      saveSize(savedKey, Math.round(current));
    }
    dragTarget = null;
    keyboard.syncAria();
  };

  handle.addEventListener('mousedown', onPointerDown);
  window.addEventListener('mousemove', onPointerMove);
  window.addEventListener('mouseup', onPointerUp);

  // Double-click resets to the built-in default — an escape hatch for a
  // panel dragged to an awkward size, without needing a separate UI control.
  // Clamped through effectiveMax() too: `initial` is a fixed design-time
  // constant and can itself exceed what a narrow window has room for.
  handle.addEventListener('dblclick', () => {
    const resetSize = clamp(initial, min, effectiveMax());
    applySizePx(resetSize);
    if (storageKey) saveSize(storageKey, resetSize);
    keyboard.syncAria();
  });

  return {
    dispose: () => {
      window.removeEventListener('mousemove', onPointerMove);
      window.removeEventListener('mouseup', onPointerUp);
      if (isHorizontal) window.removeEventListener('resize', reclamp);
      horizontalPanelRegistry.delete(panelEl);
      handle.remove();
    },
  };
}

/**
 * Splits two flex siblings sharing a vertical flex-basis (e.g. file tree /
 * git panel stacked in the left sidebar) with a horizontal drag handle
 * between them, where dragging redistributes height between the two rather
 * than resizing one against a fixed container.
 */
export function makeSplitResizable(topEl, bottomEl, { min = 80, bottomMin = min, storageKey } = {}) {
  const handle = document.createElement('div');
  handle.className = 'resize-handle resize-handle-vertical resize-handle-split';
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'horizontal');
  topEl.after(handle);

  // topEl is pinned to a fixed basis (flex-grow:0), not the original
  // flex:1 1 <basis> "grow to fill leftover space" model: with flex-grow:1
  // on topEl too, the browser kept redistributing leftover container space
  // into it on top of whatever pixel basis this module set, so a
  // JS-computed pixel ceiling never actually matched the rendered result
  // (bug found live: normal drags near the floor left the split
  // permanently stuck, traced to exactly this basis/rendered-size
  // mismatch). bottomEl KEEPS flex-grow:1 -- it's meant to simply absorb
  // whatever space remains after topEl's now-authoritative fixed size,
  // which is exactly what flex-grow:1 on a single panel does with no
  // separate calculation needed for it at all.
  const persistedTop = storageKey ? loadSize(storageKey, null) : null;
  if (persistedTop !== null) {
    topEl.style.flex = `0 0 ${persistedTop}px`;
    bottomEl.style.flex = `1 1 0`;
  }

  // Once a real split governs the pair (either a persisted size applied at
  // wiring or the user's first drag), a stylesheet max-height cap on the
  // bottom panel would silently fight it — flex-grow asks for the space,
  // max-height refuses to render it, and the boundary jumps mid-drag. The
  // caps in index.html bound only the auto-sized not-yet-dragged state, so
  // they are dropped the moment a real split takes over. For pairs whose
  // bottom panel has no cap this is a no-op (the file-tree/git split).
  const dropBottomCap = () => { bottomEl.style.maxHeight = 'none'; };
  if (persistedTop !== null) dropBottomCap();
  handle.addEventListener('mousedown', dropBottomCap, { once: true });

  const applySplit = (nextTop) => {
    topEl.style.flex = `0 0 ${nextTop}px`;
    bottomEl.style.flex = `1 1 0`;
  };

  // Ceiling is dynamic: it's whatever container height remains once the
  // bottom panel keeps its own minimum, so it's re-derived per keystroke
  // (see makeHandleKeyboardOperable on why it isn't cached). Bug found live
  // (sweep-Layout-splitters.js #257/#259): the ceiling used to be derived
  // from `min` (the TOP panel's own floor) only -- nothing protected the
  // BOTTOM panel's minimum size at all, so dragging the top panel's edge
  // enormously could squeeze the bottom panel to 0px (activity-dashboard-
  // host has no CSS min-height of its own to fall back on, unlike
  // git-panel-sidebar's 120px floor, which is what made this symptom show
  // up on the git<->activity split specifically, not file-tree<->git).
  //
  // A second bug surfaced fixing the first: the container (topEl's parent)
  // can hold a THIRD sibling this split knows nothing about -- #left-sidebar
  // stacks file-tree-sidebar, git-panel-sidebar, AND activity-dashboard-host
  // in one flex column, but each makeSplitResizable() call only ever knows
  // about its own top/bottom pair. Using the raw container height as the
  // ceiling let the git<->activity split "grow" topEl into space the
  // file-tree panel was already occupying, which the browser then had to
  // resolve some other way (observed: dragging past the true available
  // space left both this split's own panels stuck unable to resize
  // further). The real ceiling must subtract whatever height every OTHER
  // sibling (not topEl, not bottomEl, not a resize handle) currently
  // occupies, not just bottomMin.
  const range = () => {
    const containerHeight = topEl.parentElement.getBoundingClientRect().height;
    let otherSiblingsHeight = 0;
    for (const sibling of topEl.parentElement.children) {
      if (sibling === topEl || sibling === bottomEl || sibling.classList.contains('resize-handle')) continue;
      otherSiblingsHeight += sibling.getBoundingClientRect().height;
    }
    // A THIRD sibling (e.g. file-tree-sidebar, which this split doesn't
    // control) can itself be mid-flex-shrink/grow at the moment this reads
    // its height, making containerHeight - otherSiblingsHeight - bottomMin
    // dip below `min` transiently -- without a floor here, `max < min`
    // makes clamp() degenerate (Math.max(min, Math.min(max, value)) always
    // returns min once max < min, permanently freezing the drag at the
    // floor no matter how far the mouse moves). Found live: a single normal
    // drag toward the floor left the split completely unable to move again
    // in either direction afterward.
    return {
      min,
      max: Math.max(min, containerHeight - otherSiblingsHeight - bottomMin),
      current: topEl.getBoundingClientRect().height,
    };
  };

  const keyboard = makeHandleKeyboardOperable(handle, {
    axis: 'vertical',
    label: `Resize ${storageKey || 'panel'} split`,
    getRange: range,
    applySize: (nextTop) => {
      dropBottomCap();
      applySplit(nextTop);
      if (storageKey) saveSize(storageKey, Math.round(nextTop));
    },
  });

  let dragging = false;
  let startY = 0;
  let startTopHeight = 0;

  handle.addEventListener('mousedown', (event) => {
    dragging = true;
    startY = event.clientY;
    startTopHeight = topEl.getBoundingClientRect().height;
    document.body.classList.add('resizing-vertical');
    event.preventDefault();
  });

  window.addEventListener('mousemove', (event) => {
    if (!dragging) return;
    // Reuses range()'s ceiling math so mouse-drag and keyboard-resize can
    // never disagree about the true available space (see range()'s comment
    // for why this must account for sibling panels beyond just topEl/
    // bottomEl -- a duplicated, simpler calculation here previously drifted
    // out of sync with the real fix and reintroduced the same class of bug).
    const { max: maxTop } = range();
    applySplit(clamp(startTopHeight + (event.clientY - startY), min, maxTop));
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing-vertical');
    if (storageKey) saveSize(storageKey, Math.round(topEl.getBoundingClientRect().height));
    keyboard.syncAria();
  });

  // Double-click resets — the top panel returns to its stylesheet-defined
  // flex (matching the not-yet-dragged state) by clearing the inline
  // overrides, rather than snapping to an arbitrary constant. The bottom
  // panel's stylesheet max-height cap is restored along with it, since the
  // not-yet-dragged state is exactly what that cap bounds.
  handle.addEventListener('dblclick', () => {
    if (storageKey) {
      try { localStorage.removeItem(STORAGE_PREFIX + storageKey); } catch { /* best-effort */ }
    }
    topEl.style.flex = '';
    bottomEl.style.flex = '';
    bottomEl.style.maxHeight = '';
    keyboard.syncAria();
  });
}
