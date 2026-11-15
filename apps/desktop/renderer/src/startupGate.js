// Catalase — startup gate: the loading screen shown until the AI backend is
// genuinely usable.
//
// WHY (RCA, 2026-10-12): the app was fully interactive from frame one while
// the backend was still unpacking (~37s measured for the 403MB PyInstaller
// onefile). Users saw a normal-looking IDE whose model list was a hardcoded
// seed, whose indexing said "failed", and whose chat told them to RESTART the
// app -- all because nothing coordinated "ready" across the UI. This gate is
// the honest answer: cover the boot, say what's happening, and get out of the
// way the moment the backend answers.
//
// Design constraints taken from the existing codebase:
//   - No image/gif assets anywhere in renderer/ (see chatPanel.js's sprite
//     comment), and asset loading under file://-inside-asar is a known hazard
//     here -- so the logo is inline SVG + CSS keyframes, zero dependencies.
//   - Mirrors createOnboarding(container, {...}) in shape, and sits ABOVE the
//     onboarding overlay in z-order so a genuine first run reveals the wizard
//     only once the gate clears.

// Deferred work registered by other modules, keyed so a rapid folder A -> B
// -> A switch replaces rather than queues (the latest registration wins).
const onceOnReady = new Map();
const everyOnReady = new Map();
let hasEverBeenReady = false;
let lastState = null;

/**
 * Run fn() as soon as the backend is usable -- immediately if it already is,
 * otherwise exactly once on the next 'ready'. Re-registering the same key
 * replaces any pending entry instead of queueing a duplicate.
 */
export function runWhenBackendReady(key, fn) {
  if (hasEverBeenReady && lastState === 'ready') {
    fn();
    return;
  }
  onceOnReady.set(key, fn);
}

/**
 * Like runWhenBackendReady, but re-runs on EVERY transition into 'ready'.
 * Required for anything whose backend-side state does not survive a backend
 * restart -- repo-map indexing above all: a respawned backend has an empty
 * in-memory index, so without this, @-mentions and symbol search stay broken
 * until the user manually reopens the folder.
 */
export function runOnEveryBackendReady(key, fn) {
  everyOnReady.set(key, fn);
  if (hasEverBeenReady && lastState === 'ready') fn();
}

function drainReadyCallbacks() {
  for (const [key, fn] of [...onceOnReady]) {
    onceOnReady.delete(key);
    try { fn(); } catch (err) { console.warn(`[startup-gate] deferred '${key}' failed:`, err); }
  }
  for (const [key, fn] of everyOnReady) {
    try { fn(); } catch (err) { console.warn(`[startup-gate] recurring '${key}' failed:`, err); }
  }
}

// Inline SVG mark: the active-site mark (see docs/STYLE_GUIDE.md) -- four
// bars in rotational symmetry around a core, echoing the heme/iron ring at
// catalase's own active site. One bar sits in --brand rather than --accent,
// same as the app icon, so this loader and the taskbar icon read as the same
// mark rather than two unrelated pieces of art.
function logoMarkup() {
  return `
    <svg class="startup-gate-logo" viewBox="0 0 120 120" role="img" aria-label="Catalase">
      <g class="sg-spin">
        <g class="sg-bar sg-bar-fixed" transform="translate(60,60) rotate(0)"><rect x="-8" y="-47" width="16" height="33" rx="7" /></g>
        <g class="sg-bar sg-bar-fixed" transform="translate(60,60) rotate(90)"><rect x="-8" y="-47" width="16" height="33" rx="7" /></g>
        <g class="sg-bar sg-bar-fixed" transform="translate(60,60) rotate(180)"><rect x="-8" y="-47" width="16" height="33" rx="7" /></g>
        <g class="sg-bar sg-bar-free" transform="translate(60,60) rotate(270)"><rect x="-8" y="-47" width="16" height="33" rx="7" /></g>
      </g>
      <circle class="sg-core" cx="60" cy="60" r="8" />
    </svg>`;
}

export function createStartupGate(container, { onReady } = {}) {
  const el = document.createElement('div');
  el.className = 'startup-gate';
  el.id = 'startup-gate';
  // Hidden by default. The overlay is only ever shown for a GENUINE failure
  // ('failed'), never for a normal slow start -- see the note in
  // renderer/src/main.js: a blocking overlay that waits on the backend turns
  // any missed readiness signal into a blank window over a working app, which
  // is a strictly worse bug than the slow start it was trying to explain.
  // Normal startup progress is surfaced by chat's status line and the
  // activity dashboard instead, neither of which can hide the app.
  el.hidden = true;
  el.innerHTML = `
    ${logoMarkup()}
    <div class="startup-gate-title">Starting Catalase…</div>
    <div class="startup-gate-detail"></div>
    <div class="startup-gate-slow" hidden></div>
    <div class="startup-gate-actions" hidden>
      <button type="button" class="startup-gate-btn startup-gate-retry">Try again</button>
      <button type="button" class="startup-gate-btn startup-gate-log">Open error log</button>
      <button type="button" class="startup-gate-btn startup-gate-backend-log">Open backend log</button>
      <button type="button" class="startup-gate-btn startup-gate-skip">Continue without AI</button>
    </div>
  `;
  container.appendChild(el);

  const titleEl = el.querySelector('.startup-gate-title');
  const detailEl = el.querySelector('.startup-gate-detail');
  const slowEl = el.querySelector('.startup-gate-slow');
  const actionsEl = el.querySelector('.startup-gate-actions');
  const retryBtn = el.querySelector('.startup-gate-retry');
  const logBtn = el.querySelector('.startup-gate-log');
  const backendLogBtn = el.querySelector('.startup-gate-backend-log');
  const skipBtn = el.querySelector('.startup-gate-skip');

  let dismissed = false;
  let slowTimer = null;

  // No failsafe timer is needed any more: the overlay starts hidden and is
  // only ever revealed for a genuine 'failed' state, so there is no path
  // where a missed signal leaves the window covered.

  function hide() {
    el.classList.add('startup-gate-hiding');
    // Let the fade finish before removing it from the layout entirely.
    setTimeout(() => { el.hidden = true; el.classList.remove('startup-gate-hiding'); }, 220);
  }

  function armSlowNotice() {
    if (slowTimer) return;
    slowTimer = setTimeout(() => {
      slowEl.textContent = 'First launch after an install can take up to a minute while the AI backend unpacks.';
      slowEl.hidden = false;
    }, 12000);
  }

  function clearSlowNotice() {
    if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; }
    slowEl.hidden = true;
  }

  function apply(payload) {
    if (!payload) return;
    const { state, detail, mode } = payload;
    lastState = state;

    if (state === 'ready') {
      const firstTime = !hasEverBeenReady;
      hasEverBeenReady = true;
      clearSlowNotice();
      if (!dismissed) { hide(); dismissed = true; }
      drainReadyCallbacks();
      if (firstTime && onReady) onReady();
      return;
    }

    // A mid-session respawn must NOT slam a full-window splash over the
    // user's in-progress work -- chat's own status line already reports that
    // case well. The gate is only ever for the INITIAL start.
    if (hasEverBeenReady) return;

    if (state === 'failed') {
      clearSlowNotice();
      if (dismissed) return; // user already chose to continue without AI
      el.hidden = false;     // the ONLY path that ever shows this overlay
      el.classList.add('startup-gate-failed');
      titleEl.textContent = mode === 'dev'
        ? 'No AI backend detected.'
        : "Catalase's AI backend didn't start.";
      detailEl.textContent = mode === 'dev'
        ? (detail || 'Start it with `uvicorn main:app` in packages/ai-backend, or continue without AI features.')
        : (detail || 'The editor, terminal and git still work — AI features need the backend.');
      actionsEl.hidden = false;
      // In dev, "continue" is the expected choice, not a last resort.
      skipBtn.classList.toggle('startup-gate-btn-primary', mode === 'dev');
      retryBtn.classList.toggle('startup-gate-btn-primary', mode !== 'dev');
      return;
    }

    // 'starting' deliberately shows NOTHING. The app stays fully visible and
    // usable while the backend warms up; chat's own status line reports the
    // progress. Covering the window here is what produced the blank-screen
    // regression.
    el.classList.remove('startup-gate-failed');
    el.hidden = true;
  }

  retryBtn.addEventListener('click', async () => {
    titleEl.textContent = 'Starting Catalase…';
    detailEl.textContent = 'Restarting the AI backend…';
    actionsEl.hidden = true;
    el.classList.remove('startup-gate-failed');
    armSlowNotice();
    await window.catalase.backend.retry().catch(() => {});
  });

  logBtn.addEventListener('click', async () => {
    const p = await window.catalase.errorLog.path().catch(() => null);
    if (p) window.catalase.openPath(p).catch(() => {});
  });

  backendLogBtn.addEventListener('click', async () => {
    const p = await window.catalase.backend.logPath().catch(() => null);
    if (p) window.catalase.openPath(p).catch(() => {});
  });

  // Dismissing a failed gate must leave a genuinely usable app: the editor,
  // file tree, tabs, terminal and git panel are all backend-independent, so
  // trapping the user behind an unclearable overlay would make a working
  // editor unusable.
  skipBtn.addEventListener('click', () => {
    dismissed = true;
    clearSlowNotice();
    hide();
  });

  // Subscribe BEFORE pulling, so a transition landing between the two is
  // never lost.
  window.catalase.backend.onStateChanged(apply);
  window.catalase.backend.getState().then(apply).catch(() => {});

  // Test hook, matching window.__catalaseOnboarding's precedent -- lets the
  // Playwright sweeps dismiss the gate in one call instead of each
  // re-implementing the dance.
  window.__catalaseStartupGate = {
    dismiss: () => { dismissed = true; hide(); },
    getState: () => lastState,
  };

  return { apply, dismiss: () => { dismissed = true; hide(); } };
}
