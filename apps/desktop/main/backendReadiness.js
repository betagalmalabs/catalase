// Catalase — single source of truth for "is the AI backend usable yet?".
//
// WHY THIS EXISTS (RCA, 2026-10-12): the app had no concept of backend
// readiness at all. main.js created the window on the line immediately after
// a deliberately-not-awaited startBundledBackend(), so the renderer was fully
// interactive from frame one while the backend was still unpacking. Every
// consumer then rediscovered "backend is down" independently, by failing its
// own request, and each one failed differently and silently:
//   - the model dropdown kept its hardcoded seed entry and looked authoritative
//   - repo-map indexing reported a dead-end "failed"
//   - session restore silently never offered the previous conversation
//   - chat declared the backend dead at ~8s and told the user to RESTART THE
//     APP -- while a perfectly normal cold start (measured: 37s for the 403MB
//     PyInstaller onefile) was still well inside its own budget
// This module is the shared state those consumers should have been reading.
//
// Kept SEPARATE from aiBackend.js on purpose: aiBackend.js owns spawn/kill
// lifecycle and requires this module, while main.js requires both -- merging
// them would create a require cycle, and main.js must be able to answer a
// renderer state pull before any spawn has happened.
const { checkHealth } = require('./backendHealth.js');

// 'starting' -> the backend is not usable YET, but we expect it to be.
// 'ready'    -> /health answered 200; everything backend-dependent may run.
// 'failed'   -> genuinely not coming up; the user needs a way forward.
let state = 'starting';
let reason = 'cold-start';
let detail = '';
let attempts = 0;
let mode = 'packaged';
let since = Date.now();

// Injected by main.js (() => mainWindow) so this module never imports main.js.
let getWindow = () => null;

let pollTimer = null;
let devFailTimer = null;

function setWindowGetter(fn) {
  getWindow = fn;
}

function getState() {
  return { state, reason, detail, attempts, mode, since };
}

function sendCurrentState() {
  const win = getWindow();
  // Same guard as main.js's own workspace:root-changed send -- a window that
  // is gone (quit in progress, or a reload mid-flight) must not throw here.
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  try {
    win.webContents.send('backend:state-changed', getState());
  } catch {
    // Render frame disposed between the check and the send -- nothing to do.
  }
}

// Idempotent: a repeat transition to the same state+reason broadcasts nothing.
// This matters because the fast-path health wait and the late-ready poll can
// both land on 'ready' within milliseconds of each other, and a second
// broadcast would make the startup overlay flicker back and re-hide.
function transition(nextState, { reason: nextReason, detail: nextDetail, attempts: nextAttempts } = {}) {
  const sameState = nextState === state;
  const sameReason = nextReason === undefined || nextReason === reason;
  if (sameState && sameReason) {
    // Still allow a pure detail/attempts refresh to propagate (e.g. "attempt
    // 2 of 3") without treating it as a state change.
    const detailChanged = nextDetail !== undefined && nextDetail !== detail;
    const attemptsChanged = nextAttempts !== undefined && nextAttempts !== attempts;
    if (!detailChanged && !attemptsChanged) return;
  }
  state = nextState;
  if (nextReason !== undefined) reason = nextReason;
  if (nextDetail !== undefined) detail = nextDetail;
  if (nextAttempts !== undefined) attempts = nextAttempts;
  since = Date.now();
  console.log(`[backend-readiness] ${state} (${reason})${detail ? ' — ' + detail : ''}`);
  sendCurrentState();
}

function markStarting(opts = {}) {
  if (opts.mode) mode = opts.mode;
  transition('starting', opts);
}

// aiBackend.js registers a hook here so that "the backend is genuinely
// serving traffic" is the ONE thing that resets its crash-loop counter --
// including when readiness arrives from the late-ready poll rather than the
// fast-path health wait. Without this, a backend that is merely slow would
// burn respawn attempts it never actually needed.
let onReadyHook = null;
function setOnReady(fn) {
  onReadyHook = fn;
}

function markReady(opts = {}) {
  stopReadyPolling();
  clearDevFailTimer();
  const wasReady = state === 'ready';
  // Clear any stale detail from a previous 'starting'/'failed' -- otherwise a
  // dev-mode recovery carries "No ai-backend detected" into the ready state.
  transition('ready', { reason: 'cold-start', detail: '', ...opts });
  if (!wasReady && onReadyHook) {
    try { onReadyHook(); } catch { /* a hook must never break readiness */ }
  }
}

function markFailed(opts = {}) {
  stopReadyPolling();
  clearDevFailTimer();
  transition('failed', opts);
}

// Unbounded 1s health poll. This is the fix for the core timing bug: the old
// code gave the backend a flat 15s and then silently gave up, even though the
// real measured cold start is ~37s and it WOULD have come up fine. Rather
// than guessing a bigger constant (which a slower disk or an AV scan of the
// 403MB extraction would blow through anyway), just keep asking -- a localhost
// GET /health is cheap, and "ready" is then driven by reality instead of a
// timer. Only a real process exit drives respawn; a slow start never does.
function beginReadyPolling(intervalMs = 1000) {
  if (pollTimer) return;
  let ticks = 0;
  pollTimer = setInterval(async () => {
    ticks += 1;
    const { healthy } = await checkHealth(1000);
    // One line every ~10s so a stuck/dead poll is diagnosable from the log
    // instead of being invisible (the whole class of bug this module exists
    // to kill). Cheap: it is a single console.log per 10 polls.
    if (ticks % 10 === 0) console.log(`[backend-readiness] still waiting (${ticks}s)`);
    if (healthy) markReady({ reason: 'late-ready' });
  }, intervalMs);
  // NOTE: deliberately NOT unref'd. An unref'd interval can be starved in the
  // Electron main process, and this poll is the ONLY thing that notices a
  // backend which finishes starting after the 15s fast-path wait gave up --
  // i.e. the normal ~37s cold start. shutdown() clears it on quit, so it can
  // never hold the event loop open.
}

function stopReadyPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// Dev only: the developer runs the backend by hand, so we probe instead of
// spawning. Soft-fail after a bounded wait so a dev who hasn't started
// uvicorn isn't stuck behind the overlay -- but keep polling, so starting it
// five minutes later still flips the app to ready with no reload.
function setDevFailTimeout(ms) {
  clearDevFailTimer();
  devFailTimer = setTimeout(() => {
    if (state !== 'ready') {
      // transition() directly, NOT markFailed(): markFailed stops the poll,
      // and stopping it here is exactly wrong. Caught live (2026-10-12) --
      // the dev soft-fail fired at t+8s, killed the poll, and when the real
      // backend finished its ~39s start nothing was left watching, so the
      // gate never cleared. In dev, 'failed' means "not there YET and you
      // probably forgot to start it", never "stop looking".
      transition('failed', {
        reason: 'dev-manual',
        detail: 'No ai-backend detected on 127.0.0.1:7432.',
      });
      beginReadyPolling();
    }
  }, ms);
  if (devFailTimer.unref) devFailTimer.unref();
}

function clearDevFailTimer() {
  if (devFailTimer) {
    clearTimeout(devFailTimer);
    devFailTimer = null;
  }
}

// Called from main.js's before-quit path so neither timer can hold the event
// loop open or fire a broadcast at a torn-down window during shutdown.
function shutdown() {
  stopReadyPolling();
  clearDevFailTimer();
}

module.exports = {
  setWindowGetter,
  setOnReady,
  getState,
  sendCurrentState,
  markStarting,
  markReady,
  markFailed,
  beginReadyPolling,
  stopReadyPolling,
  setDevFailTimeout,
  shutdown,
};
