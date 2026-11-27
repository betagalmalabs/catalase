// Catalase — activation for official updates.
//
// Official builds fetch updates from the Catalase gate (the website repo's services/gate), which only answers requests carrying a
// per-install token. This module owns that token: the device-code flow that obtains it, its encrypted storage,
// and the Authorization header the updater sends.
//
//   * No shared secret lives in the app. The token is issued to this install after the user approves a code on
//     the website, is stored with Electron's safeStorage (OS keychain), and the server keeps only its hash.
//   * An install without a token keeps working; it just gets no updates ("needs activation").
//   * A source build has no app-update.yml, so none of this is active (isGated() is false).
//   * If safeStorage is unavailable the token is NOT written in plain text; activation reports why.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, safeStorage, shell } = require('electron');

const REQUEST_TIMEOUT_MS = 15 * 1000;
const MAX_POLL_INTERVAL_S = 30;

let cfg = {
  feedUrl: null,                                   // test override for the feed URL
  fetch: (...a) => fetch(...a),
  openExternal: (url) => shell.openExternal(url),
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref && t.unref(); return t; },
  clearTimer: (t) => clearTimeout(t),
};
let notify = () => {};
let onActivated = () => {};
let status = { state: 'inactive', email: null, userCode: null, message: null };
let pollTimer = null;
let session = null; // { deviceCode, intervalS, expiresAt }
let savedToken = null; // { token, email } as last read from / written to disk
let loaded = Promise.resolve();

function configure(patch) { cfg = { ...cfg, ...patch }; }
function init({ onStatus, onActivate } = {}) {
  if (onStatus) notify = onStatus;
  if (onActivate) onActivated = onActivate;
  status = { state: 'inactive', email: null, userCode: null, message: null };
  // The token is read with safeStorage's async API (the sync one is deprecated)
  // and then kept in memory, so authHeaders() and hasToken() stay synchronous.
  // ready() resolves once that read is done; the first update check waits for it.
  loaded = loadSaved().then((saved) => {
    savedToken = saved;
    if (saved && status.state === 'inactive') setStatus({ state: 'active', email: saved.email || null });
  });
  return loaded;
}
function ready() { return loaded; }
function setStatus(patch) {
  status = { ...status, ...patch };
  try { notify(getStatus()); } catch { /* a closed window must never break activation */ }
}

// ---- where the feed is ------------------------------------------------------------------------------
// electron-builder writes resources/app-update.yml from the "publish" block. A build made with
// CATALASE_UPDATE_URL has `provider: generic` and the gate's URL; a source build has no file.
function feedUrl() {
  if (cfg.feedUrl !== null) return cfg.feedUrl || null;
  try {
    const file = path.join(process.resourcesPath || '', 'app-update.yml');
    const text = fs.readFileSync(file, 'utf8');
    if (!/^provider:\s*generic\s*$/m.test(text)) return null;
    const m = /^url:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text);
    return m ? m[1] : null;
  } catch { return null; }
}
const isGated = () => !!feedUrl();
function gateOrigin() { const u = feedUrl(); return u ? new URL(u).origin : null; }

// ---- storage ----------------------------------------------------------------------------------------
const dir = () => app.getPath('userData');
const tokenFile = () => path.join(dir(), 'update-auth.enc');
const installFile = () => path.join(dir(), 'install-id');

function installId() {
  try {
    const v = fs.readFileSync(installFile(), 'utf8').trim();
    if (/^[A-Za-z0-9-]{16,64}$/.test(v)) return v;
  } catch { /* first run */ }
  const id = crypto.randomUUID();
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(installFile(), id);
  return id;
}
async function loadSaved() {
  try {
    if (!fs.existsSync(tokenFile())) return null;
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
    const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(tokenFile()));
    return JSON.parse(result);
  } catch { return null; }
}
const readSaved = () => savedToken;
async function save(token, email) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('This computer has no secure credential store available, so the update key cannot be saved safely.');
  }
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(tokenFile(), await safeStorage.encryptStringAsync(JSON.stringify({ token, email })), { mode: 0o600 });
  savedToken = { token, email };
}
function clearSaved() {
  savedToken = null;
  try { fs.rmSync(tokenFile(), { force: true }); } catch { /* already gone */ }
}

const hasToken = () => !!readSaved();
function authHeaders() {
  const s = readSaved();
  return s && s.token ? { Authorization: `Bearer ${s.token}` } : null;
}

// ---- gate calls -------------------------------------------------------------------------------------
async function post(pathname, body, headers = {}) {
  const origin = gateOrigin();
  if (!origin) throw new Error('This build has no update server.');
  const res = await cfg.fetch(origin + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  return { status: res.status, data: data || {} };
}

// ---- device-code flow -------------------------------------------------------------------------------
async function activate() {
  if (!isGated()) return getStatus();
  if (status.state === 'pending') return getStatus();
  const id = installId();
  let r;
  try { r = await post('/v1/device/code', { install_id: id }); }
  catch { setStatus({ state: 'error', message: 'Could not reach the Catalase server. Check your internet connection.' }); return getStatus(); }
  if (r.status !== 200 || !r.data.device_code) {
    setStatus({ state: 'error', message: r.status === 429 ? 'Too many attempts. Try again in a little while.' : 'Could not start activation.' });
    return getStatus();
  }
  session = { deviceCode: r.data.device_code, intervalS: Math.min(r.data.interval || 5, MAX_POLL_INTERVAL_S), expiresAt: Date.now() + (r.data.expires_in || 600) * 1000, installId: id };
  setStatus({ state: 'pending', userCode: r.data.user_code, message: null });
  try { await cfg.openExternal(r.data.verification_uri_complete || r.data.verification_uri); } catch { /* the code is shown in Settings regardless */ }
  schedulePoll();
  return getStatus();
}

function schedulePoll() {
  cfg.clearTimer(pollTimer);
  if (!session) return;
  pollTimer = cfg.setTimer(poll, session.intervalS * 1000 + 250);
}

async function poll() {
  if (!session) return;
  if (Date.now() > session.expiresAt) return finish({ state: 'inactive', message: 'The code expired. Choose Activate to try again.' });
  let r;
  try { r = await post('/v1/device/token', { device_code: session.deviceCode, install_id: session.installId }); }
  catch { return schedulePoll(); } // offline for a moment: keep trying until the code expires
  if (r.status === 200 && r.data.token) {
    try { await save(r.data.token, r.data.email || null); }
    catch (e) { return finish({ state: 'error', message: e.message }); }
    finish({ state: 'active', email: r.data.email || null, message: null });
    try { onActivated(); } catch { /* the first update check is a courtesy */ }
    return;
  }
  const code = r.data.error;
  if (code === 'authorization_pending') return schedulePoll();
  if (code === 'slow_down') { session.intervalS = Math.min(session.intervalS + 5, MAX_POLL_INTERVAL_S); return schedulePoll(); }
  if (code === 'install_limit') return finish({ state: 'error', message: r.data.message || 'This account already has the maximum number of activated installs.' });
  if (code === 'access_denied') return finish({ state: 'error', message: 'This account cannot activate updates.' });
  if (code === 'expired_token' || code === 'invalid_grant') return finish({ state: 'inactive', message: 'The code expired. Choose Activate to try again.' });
  return schedulePoll();
}

function finish(patch) {
  cfg.clearTimer(pollTimer);
  pollTimer = null;
  session = null;
  setStatus({ userCode: null, ...patch });
}

function cancel() {
  if (status.state === 'pending') finish({ state: 'inactive', message: null });
  return getStatus();
}

// Removes the local token and, best effort, tells the gate so the install slot is freed.
async function deactivate() {
  const headers = authHeaders();
  clearSaved();
  finish({ state: 'inactive', email: null, message: null });
  if (headers) { try { await post('/v1/tokens/self-revoke', {}, headers); } catch { /* offline: the slot frees when revoked on the site */ } }
  return getStatus();
}

// The gate answered 401/403 to an update request: the token was revoked, or the account suspended or deleted.
function onAuthRejected() {
  if (!hasToken()) return;
  clearSaved();
  setStatus({ state: 'inactive', email: null, message: 'Your update activation is no longer valid. Activate again to keep receiving updates.' });
}

function getStatus() { return { ...status, gated: isGated() }; }

module.exports = { configure, init, ready, isGated, gateOrigin, feedUrl, hasToken, authHeaders, activate, cancel, deactivate, onAuthRejected, getStatus, installId };
