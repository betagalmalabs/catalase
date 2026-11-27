// Catalase — auto-updater (electron-updater against the Catalase update gate;
// the feed URL and channel come from the "publish" block that electron-builder
// bakes into the installed app as resources/app-update.yml). Official builds
// are made with CATALASE_UPDATE_URL pointing at the gate, which answers only
// requests that carry this install's token (main/updateAuth.js). A build from
// source has no app-update.yml and no updates.
//
// Behaviour, deliberately conservative:
//   * Windows installs (NSIS) and Linux AppImage only. A .deb or .rpm cannot replace
//     itself without root, and a development run has no installer to update.
//   * Checks 30 s after launch and then every 6 h, but only while the
//     "Check for updates automatically" preference is on (read at fire time,
//     so toggling it needs no restart). Settings > About and Help > Check for
//     Updates always check on demand.
//   * A found update is downloaded in the background. It is NEVER installed
//     behind the user's back: autoInstallOnAppQuit is off and installing
//     needs the explicit "Restart to update" click (installUpdate()).
//   * Before the installer starts, main.js's prepare() hook stops the
//     terminals, language servers and the bundled ai-backend. Windows cannot
//     overwrite resources\ai-backend\ai-backend.exe while it runs, and the
//     NSIS silent update would fail on the locked file.
//   * An install that has not been activated (no token) makes no network
//     request: it shows a quiet "activate to receive updates" state. A 401/403
//     from the gate (revoked token, suspended account) clears the token and
//     shows the same state. A missing feed (404) ends in "no published release
//     found". Nothing here ever shows a modal.
//
// electron-updater is required lazily: it touches electron's app object on
// load, and a dev run or a .deb/.rpm install never needs it.
const { app } = require('electron');
const preferencesStore = require('./preferencesStore.js');
const { resolveChannel } = require('./releaseChannel.js');
const { appendError } = require('./errorLog.js');
const updateAuth = require('./updateAuth.js');

const FIRST_CHECK_DELAY_MS = 30 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BUSY = new Set(['checking', 'downloading', 'downloaded']);

let updater = null;
let notify = () => {};
let prepareForInstall = async () => {};
let recoverFromFailedInstall = async () => {};
let timers = [];
let lastLoggedError = null;
// The installer takes over within seconds of quitAndInstall(). If the app is
// still running this long afterwards it never did (spawn failure, cancelled
// quit), and prepare()'s teardown has to be undone.
const INSTALL_WATCHDOG_MS = 30 * 1000;
// A teardown that hangs must not leave the button disabled for good.
const PREPARE_TIMEOUT_MS = 20 * 1000;
const INSTALL_FAILED_MESSAGE = 'The update could not be installed. Catalase is still running, but open terminals were closed. Try again, or download the new version from catalase.dev.';
const NEEDS_ACTIVATION_MESSAGE = 'Activate updates to receive new versions.';

// A quit that has begun (before-quit fired after teardown) can still take a
// while: a window may be slow to close. The watchdog waits that out, up to
// this many extra intervals, because a window that vetoes the close cancels
// the quit without telling us.
const MAX_QUIT_EXTENSIONS = 4;

let installPending = false; // an install attempt is in flight: claimed before prepare(), cleared by failure or quit
let installFailed = false;
let installLaunched = false; // quitAndInstall() has been called: only then is an updater 'error' an install failure
let quitBegun = false;
let quitExtensions = 0;
let installWatchdog = null;
let installWatchdogMs = INSTALL_WATCHDOG_MS;
// Injectable so tests drive the watchdog without real timers.
let scheduler = {
  schedule: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; },
  cancel: (t) => clearTimeout(t),
};
let state = { status: 'idle', version: null, percent: null, message: null, checkedAt: null, installError: null, installing: false };

function unsupportedReason() {
  if (!app.isPackaged) return 'Updates only work in the installed app, not in a development run.';
  if (!updateAuth.isGated()) return 'This build was made from source and has no update server. Official builds update from catalase.dev.';
  // The portable exe extracts to a temp folder on every launch, so there is
  // no install to replace. electron-builder sets this variable for it.
  if (process.env.PORTABLE_EXECUTABLE_FILE) return 'The portable build does not update itself. Download the next release from catalase.dev instead.';
  if (process.platform === 'win32') return null;
  if (process.platform === 'linux') {
    return process.env.APPIMAGE
      ? null
      : 'Automatic updates on Linux need the AppImage build. For the .deb or .rpm, download the new version from catalase.dev.';
  }
  return 'Automatic updates are not available on this platform yet.';
}

function setState(patch) {
  state = { ...state, ...patch };
  try { notify(state); } catch { /* a closed window must never break the updater */ }
}

function applyChannel(u) {
  let pref = null;
  try { pref = preferencesStore.getAll().updates.channel; } catch { /* default: follow the installed build */ }
  const channel = resolveChannel(app.getVersion(), pref);
  u.channel = channel === 'stable' ? 'latest' : channel; // electron-updater's name for the stable feed
  u.allowPrerelease = channel !== 'stable';
}

function autoCheckEnabled() {
  try { return preferencesStore.getAll().updates.autoCheck !== false; } catch { return true; }
}

// Turns the raw error into one sentence a user can act on. The raw text still
// goes to the error log; it is too technical (and, for HTTP errors, too long)
// for the UI.
function friendlyMessage(err) {
  const raw = String((err && err.message) || err || '');
  if (/\b40[13]\b/.test(raw) && !/\b404\b/.test(raw)) return NEEDS_ACTIVATION_MESSAGE;
  if (/\b404\b|not found|cannot find (latest|alpha|beta)|no published release/i.test(raw)) {
    return 'No published release was found yet.';
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::ERR_|getaddrinfo|network/i.test(raw)) {
    return 'Could not reach the update server. Check your internet connection.';
  }
  if (/sha512|checksum|signature|publisher/i.test(raw)) {
    return 'The downloaded update failed verification and was discarded.';
  }
  return 'The update check failed.';
}

function handleError(err) {
  const raw = String((err && err.message) || err || '');
  if (raw && raw !== lastLoggedError) {
    lastLoggedError = raw; // log each distinct failure once per session, not every 6 h
    appendError({ source: 'main', kind: 'UPDATER_ERROR', message: raw.split('\n')[0].slice(0, 300), detail: err && err.stack });
  }
  // Checks are skipped while an update is downloaded, so an error now can only
  // come from an install attempt. Don't let it replace "Restart to update".
  if (state.status === 'downloaded') return;
  if (/\b40[13]\b/.test(raw) && !/\b404\b/.test(raw)) {
    updateAuth.onAuthRejected(); // revoked, suspended or deleted: forget the token
    setState({ status: 'needs-activation', message: NEEDS_ACTIVATION_MESSAGE, percent: null, checkedAt: Date.now() });
    return;
  }
  setState({ status: 'error', message: friendlyMessage(err), percent: null, checkedAt: Date.now() });
}

function ensureUpdater() {
  if (updater) return updater;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false; // install only on an explicit click
  // channel and allowPrerelease are applied per check (applyChannel), so a
  // changed Settings choice takes effect without a restart.
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null; // our own error log is the record; electron-updater's default logger writes to stdout
  autoUpdater.on('checking-for-update', () => setState({ status: 'checking', message: null, percent: null }));
  autoUpdater.on('update-available', (info) => setState({ status: 'downloading', version: info && info.version, percent: 0, message: null }));
  autoUpdater.on('update-not-available', () => setState({ status: 'current', version: null, percent: null, message: null, checkedAt: Date.now() }));
  autoUpdater.on('download-progress', (p) => setState({ status: 'downloading', percent: Math.round((p && p.percent) || 0) }));
  autoUpdater.on('update-downloaded', (info) => setState({ status: 'downloaded', version: info && info.version, percent: 100, message: null, installError: null, installing: false, checkedAt: Date.now() }));
  autoUpdater.on('error', (err) => {
    // An error while the installer is being launched is an install failure,
    // not a failed update check: undo the teardown, keep the update offered.
    // Before quitAndInstall() the teardown is still running, and an error
    // then (a stray network failure) is not an install failure: recovering
    // now would restart the backend under the teardown. handleError logs it.
    if (installPending && installLaunched) failInstall(err);
    else handleError(err);
  });
  updater = autoUpdater;
  return updater;
}

function getState() {
  const reason = unsupportedReason();
  return reason ? { ...state, status: 'unsupported', message: reason } : state;
}

async function checkForUpdates() {
  const reason = unsupportedReason();
  if (reason) {
    setState({ status: 'unsupported', message: reason });
    return state;
  }
  if (BUSY.has(state.status)) return state;
  await updateAuth.ready(); // the saved token is read asynchronously at startup
  const headers = updateAuth.authHeaders();
  if (!headers) {
    // Not activated: no request is made, so the gate sees no anonymous traffic.
    setState({ status: 'needs-activation', message: NEEDS_ACTIVATION_MESSAGE, percent: null });
    return state;
  }
  try {
    const u = ensureUpdater();
    applyChannel(u);
    u.requestHeaders = headers; // sent with the feed request and the installer download
    await u.checkForUpdates();
  } catch (err) {
    handleError(err); // electron-updater also emits 'error'; handleError is idempotent
  }
  return state;
}

async function installUpdate() {
  if (state.status !== 'downloaded' || !updater) return { ok: false, error: 'There is no downloaded update to install.' };
  // Claimed before the first await so a second click (button, menu) cannot
  // run prepare/quitAndInstall again or arm a second watchdog.
  if (installPending) return { ok: false, error: 'The update is already being installed.' };
  installPending = true;
  installFailed = false;
  installLaunched = false;
  quitBegun = false;
  quitExtensions = 0;
  setState({ installing: true, installError: null });
  try {
    await prepareWithTimeout();
  } catch (err) {
    // Install anyway: a stuck teardown must not strand the user on an old
    // version. The installer reports a locked file itself if one remains.
    appendError({ source: 'main', kind: 'UPDATER_PREPARE_FAILED', message: err && err.message, detail: err && err.stack });
  }
  installLaunched = true;
  try {
    updater.quitAndInstall(true, true); // silent, and relaunch Catalase when done
  } catch (err) {
    await failInstall(err); // the installer never started
    return { ok: false, error: INSTALL_FAILED_MESSAGE };
  }
  // An 'error' event can arrive while quitAndInstall() is still running.
  if (installFailed) return { ok: false, error: INSTALL_FAILED_MESSAGE };
  armInstallWatchdog();
  return { ok: true };
}

// prepare() with a ceiling: a teardown that never finishes would otherwise
// leave installPending set and the button disabled until the app restarts.
// On timeout the install goes ahead; the installer reports a locked file
// itself if the backend is still running.
async function prepareWithTimeout() {
  let timer;
  const timedOut = new Promise((resolve) => { timer = scheduler.schedule(() => resolve('timeout'), PREPARE_TIMEOUT_MS); });
  try {
    const outcome = await Promise.race([prepareForInstall().then(() => 'done'), timedOut]);
    if (outcome === 'timeout') appendError({ source: 'main', kind: 'UPDATER_PREPARE_TIMEOUT', message: `Teardown still running after ${PREPARE_TIMEOUT_MS / 1000} s; continuing with the install.` });
  } finally {
    scheduler.cancel(timer);
  }
}

// Normally the app exits before this fires. If it does not, the installer
// never took over (an async spawn failure arrives as an 'error' event, a
// cancelled or no-op quit arrives as nothing at all).
function armInstallWatchdog() {
  scheduler.cancel(installWatchdog);
  installWatchdog = scheduler.schedule(onInstallWatchdog, installWatchdogMs);
}

function onInstallWatchdog() {
  installWatchdog = null;
  if (!installPending) return;
  if (quitBegun && quitExtensions < MAX_QUIT_EXTENSIONS) {
    quitExtensions++;
    armInstallWatchdog();
    return;
  }
  failInstall(new Error('The app was still running after the install started.')).catch(() => {});
}

// The install did not happen but prepare() already stopped the backend,
// terminals and language servers. Bring the backend back, re-arm the update
// timers, and keep the update on offer: the status stays 'downloaded' so
// "Restart to update" still works, with the failure shown beside it.
// Runs once per install attempt, whichever of the three signals (throw,
// 'error' event, watchdog) arrives first.
async function failInstall(err) {
  if (!installPending) return;
  installPending = false;
  installFailed = true;
  scheduler.cancel(installWatchdog);
  installWatchdog = null;
  appendError({ source: 'main', kind: 'UPDATER_INSTALL_FAILED', message: err && err.message, detail: err && err.stack });
  // Shown before the recovery starts: it can take a while, and a retry that
  // begins meanwhile is safe (the teardown waits for a running recovery).
  setState({ installing: false, installError: INSTALL_FAILED_MESSAGE });
  try {
    await recoverFromFailedInstall();
  } catch (recoverErr) {
    appendError({ source: 'main', kind: 'UPDATER_RECOVER_FAILED', message: recoverErr && recoverErr.message, detail: recoverErr && recoverErr.stack });
  }
  startTimers(); // prepare() called stop()
}

// main.js calls this when before-quit fires after teardown: the quit itself
// has begun, so a slow window close is not a failed install.
function markQuitBegun() {
  quitBegun = true;
}

// The app is on its way out (main.js calls this from 'will-quit'), so the
// installer did take over: nothing to recover.
function markQuitting() {
  installPending = false;
  scheduler.cancel(installWatchdog);
  installWatchdog = null;
}

function stop() {
  for (const t of timers) { clearTimeout(t); clearInterval(t); }
  timers = [];
}

function startTimers() {
  stop();
  const maybeCheck = () => { if (autoCheckEnabled()) checkForUpdates(); };
  const first = setTimeout(maybeCheck, FIRST_CHECK_DELAY_MS);
  const every = setInterval(maybeCheck, CHECK_INTERVAL_MS);
  first.unref();
  every.unref();
  timers.push(first, every);
}

// onState: called with the full state on every change.
// prepare: async hook that stops everything holding files in the install dir.
// recover: async hook that undoes prepare when the installer fails to start.
function init({ onState, prepare, recover, installWatchdogMs: watchdogMs, scheduler: customScheduler } = {}) {
  if (onState) notify = onState;
  if (prepare) prepareForInstall = prepare;
  if (recover) recoverFromFailedInstall = recover;
  if (watchdogMs) installWatchdogMs = watchdogMs;
  if (customScheduler) scheduler = customScheduler;
  const reason = unsupportedReason();
  if (reason) {
    state = { ...state, status: 'unsupported', message: reason };
    return;
  }
  startTimers();
}

module.exports = { init, getState, checkForUpdates, installUpdate, markQuitBegun, markQuitting, stop, unsupportedReason, friendlyMessage };
