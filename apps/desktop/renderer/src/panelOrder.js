// Catalase — drag-to-reorder for the 3 top-level panels (#left-sidebar,
// #chat-sidebar, #main-column).
//
// Previously the only way to change panel order was a single "Move chat"
// toggle flipping a `data-chat-position` attribute on <body> between two
// hardcoded CSS states (index.html's old body[data-chat-layout]/
// body[data-chat-position] rules) — a binary swap, not a real reorder. User
// asked for true drag-and-drop: grab any panel, drop it in any position.
//
// This replaces that CSS-attribute-combinatorics approach (which doesn't
// scale past 2 panels swapping) with one generic, JS-driven order model: a
// persisted array of panel keys is the single source of truth, applied by
// writing each panel's `style.order` directly. No existing in-app
// drag-to-reorder pattern existed to copy (fileTree.js has none; the only
// native HTML5 drag-and-drop in the renderer is for OS file drag-in,
// unrelated) -- this follows agentOfficePanel.js's own free-position drag
// skeleton (mousedown/mousemove/mouseup, snapshot-rect-then-apply-delta),
// the same vanilla-listener idiom used throughout this codebase, rather
// than the HTML5 Drag-and-Drop API (no precedent here, and its default
// ghost-image behavior needs extra suppression work).

// Holds ONLY an arrangement the user produced by dragging (or the Move chat
// button). Applying a layout preset (viewModes.js) never writes it, so a
// stored value here always means "the user's own arrangement" -- the older
// 'catalase.panelOrder' key was overwritten with a preset's canonical order
// on every launch, which is why it is deliberately not reused.
const PANEL_ORDER_KEY = 'catalase.panelOrder.custom';

// A stored order must be exactly the same SET of keys as the default -- a
// stale/corrupt value (e.g. from an older app version with different panel
// keys) falls back to the default rather than silently dropping or
// duplicating a panel.
function isValidOrder(parsed, defaultOrder) {
  return (
    Array.isArray(parsed) &&
    parsed.length === defaultOrder.length &&
    defaultOrder.every((k) => parsed.includes(k))
  );
}

// Instant, synchronous default for first paint -- main.js calls this at
// module-load time, before any IPC round trip could possibly resolve, so
// the layout never flashes from one order to another on startup. This is
// NOT the durability mechanism (see B8 below): it's a same-session-only
// fast mirror, refreshed by saveOrder() on every real reorder, purely so
// this synchronous read stays reasonably fresh within one running session.
// The user's own arrangement, or null when they have never rearranged the
// panels (callers then fall back to the active layout preset's order).
export function loadSavedOrderSync(defaultOrder) {
  try {
    const raw = localStorage.getItem(PANEL_ORDER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (isValidOrder(parsed, defaultOrder)) return parsed;
  } catch {
    // fall through
  }
  return null;
}

// Forget the user's arrangement (an explicit layout-preset click wins).
export function clearSavedOrder() {
  try { localStorage.removeItem(PANEL_ORDER_KEY); } catch { /* best effort */ }
  window.catalase?.preferences
    ?.setSection('ui', { customPanelOrder: null })
    .catch((err) => console.warn('[panelOrder] failed to clear panel order:', err));
}

export function loadOrderSync(defaultOrder) {
  try {
    const raw = localStorage.getItem(PANEL_ORDER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (isValidOrder(parsed, defaultOrder)) return parsed;
  } catch {
    // fall through to default
  }
  return [...defaultOrder];
}

// The REAL durability mechanism (real bug fix, B8): a drag-then-fast-quit
// could previously lose the reorder entirely, because localStorage.setItem
// is synchronous in the JS-API sense but Chromium's underlying LevelDB
// storage backend does not guarantee the write is fsync'd to disk the
// instant setItem() returns -- a write made milliseconds before the
// renderer process is torn down can plausibly never reach disk. Routed
// through the same main-process-backed JSON file (preferencesStore.js,
// written via fs.writeFileSync in the main process, immune to renderer
// teardown timing) that workspace.lastOpenedRoot already uses for the same
// class of small persisted UI-state value, via the existing
// preferences:setSection/getAll IPC bridge -- not a new mechanism invented
// for this fix. Async by nature (IPC round trip), so main.js calls this
// AFTER applying loadOrderSync's instant default, correcting the layout
// shortly after startup if the durable value differs -- the same
// "synchronous default now, async correction shortly after" shape already
// used for editor.inlineCompletion/inlineCompletionModel in this same file.
export async function loadOrderFromPreferences(defaultOrder) {
  try {
    const prefs = await window.catalase.preferences.getAll();
    if (isValidOrder(prefs?.ui?.customPanelOrder, defaultOrder)) {
      return prefs.ui.customPanelOrder;
    }
  } catch {
    // fall through to default -- e.g. IPC unavailable in a test harness
  }
  return [...defaultOrder];
}

export function saveOrder(order) {
  try {
    localStorage.setItem(PANEL_ORDER_KEY, JSON.stringify(order));
  } catch {
    // Best-effort session-only mirror, same convention as
    // resizablePanels.js's loadSize/saveSize.
  }
  // Fire-and-forget: a drag shouldn't visibly block on an IPC round trip,
  // and a failure here (e.g. disk full) must not throw unhandled -- the
  // user still gets working reorder for the rest of the session via the
  // localStorage mirror above, just not durably across a fast quit.
  // preferences:setSection returns an {ok, result} envelope (a previously
  // real bug in this codebase: a caller once read a value straight off the
  // wrapper instead of unwrapping .result first) -- checked here even
  // though nothing currently needs .result, so a future caller copying this
  // pattern doesn't repeat that mistake.
  window.catalase?.preferences
    ?.setSection('ui', { customPanelOrder: order })
    .then((res) => {
      if (!res?.ok) console.warn('[panelOrder] failed to persist panel order:', res?.error);
    })
    .catch((err) => console.warn('[panelOrder] failed to persist panel order:', err));
}

// Sole source of truth for `order` on the 3 top-level panels. Dispatches a
// 'catalasepanelorderchange' event on document.body afterward so anything
// that needs to react to a reorder (resizablePanels.js's handle-position
// sync, main-column's conditional resize handle) can listen for one event
// instead of re-deriving order changes from raw style mutations.
export function applyOrder(order, panelEls) {
  // Panels use index*10 (not the raw index) so resizablePanels.js's resize
  // handles always have genuine integer room on EITHER side of a panel
  // (panelOrder*10 -1/+1) to anchor a handle to strictly between this panel
  // and its neighbor -- with plain 0/1/2 panel orders, a handle computed as
  // panelOrder*10-1 for the LAST panel (e.g. 2*10-1=19) would be numerically
  // far past every other panel's own small order value, always rendering
  // dead last regardless of which edge it was meant to sit on (found live:
  // main-column's own edge handle rendered on the wrong side and its drag
  // had zero effect, because 19 is nowhere near 2's actual neighbors).
  order.forEach((key, index) => {
    const el = panelEls[key];
    if (el) el.style.order = String(index * 10);
  });
  document.body.dispatchEvent(new CustomEvent('catalasepanelorderchange', { detail: { order } }));
}

// Swaps two adjacent panels in the order array -- used by the repurposed
// "Move chat" button (a quick one-click shortcut on top of the same
// generic model, not a separate mechanism) and by a completed drag.
export function swapAdjacent(order, keyA, keyB) {
  const next = [...order];
  const i = next.indexOf(keyA);
  const j = next.indexOf(keyB);
  if (i === -1 || j === -1) return order;
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

// Wires a drag grip element to let the user pick up a panel and drop it in
// any of the 3 slots. Only 3 panels ever exist here, so this uses a simple
// pairwise midpoint comparison to decide the drop slot rather than a
// generic N-item sortable-list algorithm.
export function makePanelReorderable(panelEls, order, { onReorder }) {
  let currentOrder = order;
  let dragging = null; // panel key currently being dragged
  let dropTargetEl = null;

  function panelKeys() {
    return Object.keys(panelEls);
  }

  // Given the dragged panel's key and the current pointer X, compute the
  // new order by comparing against the OTHER two panels' current
  // getBoundingClientRect() midpoints -- moving the dragged panel before
  // whichever panel's midpoint the pointer hasn't yet crossed.
  function computeOrderForPointer(draggedKey, pointerX) {
    const others = panelKeys().filter((k) => k !== draggedKey);
    const rects = others.map((k) => ({ key: k, rect: panelEls[k].getBoundingClientRect() }));
    rects.sort((a, b) => a.rect.left - b.rect.left);
    let insertBeforeIndex = rects.length;
    for (let i = 0; i < rects.length; i++) {
      const midpoint = rects[i].rect.left + rects[i].rect.width / 2;
      if (pointerX < midpoint) {
        insertBeforeIndex = i;
        break;
      }
    }
    const next = rects.map((r) => r.key);
    next.splice(insertBeforeIndex, 0, draggedKey);
    return next;
  }

  function ensureDropTargetEl() {
    if (dropTargetEl) return dropTargetEl;
    dropTargetEl = document.createElement('div');
    dropTargetEl.className = 'panel-drop-target';
    return dropTargetEl;
  }

  function positionDropTarget(newOrder, draggedKey) {
    const contentRow = panelEls[panelKeys()[0]].parentElement;
    const target = ensureDropTargetEl();
    const index = newOrder.indexOf(draggedKey);
    // Insert the indicator as a real sibling at the right flex position so
    // it visually sits exactly where the drop would land.
    target.style.order = String(index === 0 ? -1 : index - 0.5);
    if (!target.isConnected) contentRow.appendChild(target);
  }

  function endDrag(commit) {
    if (!dragging) return;
    const draggedKey = dragging;
    dragging = null;
    panelEls[draggedKey].classList.remove('panel-dragging');
    if (dropTargetEl) dropTargetEl.remove();
    document.body.classList.remove('panel-reordering');
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    if (commit && commit.length) {
      currentOrder = commit;
      saveOrder(currentOrder);
      applyOrder(currentOrder, panelEls);
      onReorder && onReorder(currentOrder);
    }
  }

  let pendingOrder = null;
  function onMouseMove(event) {
    if (!dragging) return;
    pendingOrder = computeOrderForPointer(dragging, event.clientX);
    positionDropTarget(pendingOrder, dragging);
  }
  function onMouseUp() {
    endDrag(pendingOrder);
    pendingOrder = null;
  }

  function startDrag(key, event) {
    dragging = key;
    panelEls[key].classList.add('panel-dragging');
    document.body.classList.add('panel-reordering');
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    event.preventDefault();
  }

  for (const key of panelKeys()) {
    const grip = panelEls[key].querySelector('.panel-drag-grip');
    if (grip) grip.addEventListener('mousedown', (event) => startDrag(key, event));
  }

  return {
    getOrder: () => currentOrder,
    dispose: () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    },
  };
}
