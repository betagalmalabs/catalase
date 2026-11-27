// Catalase — BYOK API key storage.
// Keys are encrypted at rest via Electron's safeStorage (OS-keychain-backed
// on Windows/macOS/Linux) and persisted as an encrypted blob in userData —
// never as plaintext JSON/YAML (spec Section 15 Quality Bar: zero plaintext
// key occurrences in any checked file). safeStorage ships with Electron
// itself, so this avoids adding the separate `keytar` native dependency.
//
// Storage shape (v0.0.5-alpha, multi-account):
//   { "<provider>": [ { id, name, key }, ... ] }
// Earlier versions stored one key per provider as { "<provider>": "sk-..." }.
// readAllEncrypted() transparently migrates any legacy string entry to a
// single-element array named "Default", so an older install's keys work on
// first launch without any user action.
const { app, safeStorage } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// 'zhipu' and 'zhipu_coding_plan' are deliberately separate slots even
// though both are Zhipu/Z.ai keys: the plain API-key host and the coding-
// plan host (api.z.ai/api/coding/paas/v4) are different hosts with
// different billing, and a key valid on one gets "insufficient balance" on
// the other (see coding_plan_providers.py's module docstring). Sharing one
// slot meant saving a key for either use silently clobbered/misrouted the
// other — a real bug found live (2026-09-13) when a user asked whether the
// two "have the same path in settings."
const PROVIDERS = ['anthropic', 'openai', 'google', 'zhipu', 'zhipu_coding_plan', 'openrouter'];

function storePath() {
  return path.join(app.getPath('userData'), 'catalase-keys.enc');
}

// Linux only: which secret store safeStorage encrypted the file with
// (gnome_libsecret, kwallet5, ...), written next to it on every save. When a
// session can't reach that store -- no keyring daemon running, a different
// desktop -- Electron falls back to its 'basic_text' backend and still
// reports encryption as available, so the file simply fails to decrypt. That
// is temporary, and the keys come back once the keyring does.
function backendRecordPath() {
  return path.join(app.getPath('userData'), 'catalase-keys.backend');
}

function currentBackend() {
  if (process.platform !== 'linux' || typeof safeStorage.getSelectedStorageBackend !== 'function') return null;
  try {
    return safeStorage.getSelectedStorageBackend();
  } catch {
    return null;
  }
}

function recordedBackend() {
  try {
    return fs.readFileSync(backendRecordPath(), 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

// Why a decrypt failure is the keyring's absence rather than a bad file, or
// null when it isn't. A failure under 'basic_text' of a file not written
// under it means the real keyring wrote it (files saved before this record
// existed have none, so they count too); a recorded store that differs
// from this session's means the same.
function keyringUnavailableMessage() {
  const current = currentBackend();
  if (!current) return null;
  const recorded = recordedBackend();
  const unavailable = (current === 'basic_text' && recorded !== 'basic_text') || (recorded && recorded !== current);
  if (!unavailable) return null;
  const store = recorded ? `the system keyring (${recorded})` : 'the system keyring';
  return `Your saved API keys are encrypted with ${store}, which isn't available in this session (Catalase is using ${current}). `
    + 'Start or unlock the keyring, then restart Catalase. If that keyring is gone for good, choose "Replace saved keys": '
    + 'the old file is kept next to the new one, not deleted.';
}

// Thrown by setKey() while the keyring is unavailable; the Settings panel
// recognises the code and offers "Replace saved keys" (replaceUnreadable).
const KEYRING_UNAVAILABLE = 'KEYRING_UNAVAILABLE';

// A file that genuinely can't be used (written under another Windows user
// or machine, truncated by a crash mid-write, or decrypting to something
// that isn't an object of keys) used to throw on every call: the Settings
// panel rendered no key rows at all, and setKey() read the file before
// writing, so the user could never save a key again. Move it aside rather
// than deleting it -- it may still be readable elsewhere -- and carry on as
// if no keys were stored.
function moveAside(file, err) {
  const aside = `${file}.unreadable-${Date.now()}`;
  try {
    fs.renameSync(file, aside);
    console.error(`[settingsStore] key store could not be read (${err.message}); moved it to ${aside}`);
  } catch (renameErr) {
    // Locked (antivirus, indexer) or read-only: leave it where it is. The
    // next save writes a temp file and renames it over this one, which
    // replaces it -- or reports that rename's own error to the user.
    console.error(`[settingsStore] key store could not be read (${err.message}) or moved aside (${renameErr.message})`);
  }
  return {};
}

// forWrite: the caller is about to save the result back. While the keyring
// is unavailable that save would overwrite keys that are only temporarily
// unreadable, so it throws instead (setKey's IPC handler shows the message).
// replaceUnreadable: the user chose to start over -- for a keyring that is
// never coming back (moved from GNOME to KDE, or to a desktop with none) the
// block above would otherwise last forever. The file is moved aside, not
// deleted, so the keys can still be recovered where that keyring exists.
async function readAllEncrypted({ forWrite = false, replaceUnreadable = false } = {}) {
  const file = storePath();
  if (!fs.existsSync(file)) return {};
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('OS keychain encryption is not available on this system.');
  }
  const buf = fs.readFileSync(file);
  if (buf.length === 0) return {};
  let text;
  try {
    ({ result: text } = await safeStorage.decryptStringAsync(buf));
  } catch (err) {
    const keyringMessage = keyringUnavailableMessage();
    if (!keyringMessage) return moveAside(file, err);
    if (forWrite && replaceUnreadable) {
      moveAside(file, err);
      // The user was told the old file is kept: if it couldn't be moved,
      // the save would rename over it, so stop instead.
      if (fs.existsSync(file)) throw new Error(`Could not move the saved key file aside (${file}); nothing was changed.`);
      return {};
    }
    if (forWrite) throw Object.assign(new Error(keyringMessage), { code: KEYRING_UNAVAILABLE });
    console.error(`[settingsStore] ${keyringMessage}`);
    return {}; // leave the file alone: readable again once the keyring is back
  }
  try {
    const keys = JSON.parse(text);
    // Valid JSON is not enough: null, an array or a string would make every
    // keys[provider] lookup below throw or misbehave.
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys)) {
      throw new Error(`expected an object of keys, got ${Array.isArray(keys) ? 'an array' : keys === null ? 'null' : typeof keys}`);
    }
    return normalizeShape(keys);
  } catch (err) {
    return moveAside(file, err); // decrypted fine, so the content itself is bad
  }
}

// Migrate legacy `{provider: "sk-..."}` entries to `{provider: [{id, name, key}]}`.
// A value that is already an array of well-formed entries is passed through;
// an unexpected value is dropped (safer than crashing every subsequent call).
function normalizeShape(keys) {
  const out = {};
  for (const [provider, value] of Object.entries(keys)) {
    if (typeof value === 'string' && value) {
      out[provider] = [{ id: 'default', name: 'Default', key: value }];
    } else if (Array.isArray(value)) {
      const clean = value.filter((e) => e && typeof e === 'object' && typeof e.key === 'string' && e.key);
      // Backfill id/name on entries that are missing them (hand-edited blob,
      // partial migration). The id has to be stable across loads, so use a
      // deterministic hash of the key tail rather than a fresh random one.
      for (const e of clean) {
        if (!e.id) e.id = 'k' + crypto.createHash('sha256').update(e.key).digest('hex').slice(0, 8);
        if (!e.name) e.name = 'Default';
      }
      if (clean.length) out[provider] = clean;
    }
  }
  return out;
}

function newAccountId() {
  return 'k' + crypto.randomBytes(4).toString('hex');
}

async function writeAllEncrypted(keys) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('OS keychain encryption is not available on this system.');
  }
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(keys));
  // Write-then-rename so a crash mid-write leaves the previous file intact
  // instead of a truncated one that no longer decrypts.
  const file = storePath();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, encrypted);
  fs.renameSync(tmp, file);
  const backend = currentBackend();
  if (backend) {
    try {
      fs.writeFileSync(backendRecordPath(), backend);
    } catch (err) {
      console.error(`[settingsStore] could not record the keyring backend: ${err.message}`);
    }
  }
}

function maskKey(key) {
  if (!key) return null;
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

// ---- Multi-account API (preferred, v0.0.5-alpha+) ----

async function _listKeyAccounts() {
  const keys = await readAllEncrypted();
  const result = {};
  for (const provider of PROVIDERS) {
    const entries = keys[provider] || [];
    result[provider] = entries.map((e) => ({ id: e.id, name: e.name, masked: maskKey(e.key), configured: Boolean(e.key) }));
  }
  return result;
}

// Create (no id) or update (id matches an existing entry). name must be
// non-empty and unique per provider; an empty value deletes the entry
// instead (simpler for the UI's "clear and save" path).
async function _setKeyAccount(provider, { id, name, key } = {}, { replaceUnreadable = false } = {}) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  if (!name || typeof name !== 'string') throw new Error('name is required');
  const trimmedName = name.trim();
  if (!trimmedName) throw new Error('name cannot be blank');
  const keys = await readAllEncrypted({ forWrite: true, replaceUnreadable });
  const list = Array.isArray(keys[provider]) ? [...keys[provider]] : [];
  const existingIdx = id ? list.findIndex((e) => e.id === id) : -1;
  if (!key) {
    if (existingIdx >= 0) list.splice(existingIdx, 1);
    if (list.length) keys[provider] = list; else delete keys[provider];
    await writeAllEncrypted(keys);
    return { id: id || null, deleted: true };
  }
  const dupNameIdx = list.findIndex((e, i) => i !== existingIdx && e.name.toLowerCase() === trimmedName.toLowerCase());
  if (dupNameIdx >= 0) throw new Error(`An account named "${trimmedName}" already exists for ${provider}.`);
  const entry = { id: id || newAccountId(), name: trimmedName, key };
  if (existingIdx >= 0) list[existingIdx] = entry; else list.push(entry);
  keys[provider] = list;
  await writeAllEncrypted(keys);
  return { id: entry.id, name: entry.name, masked: maskKey(key), configured: true };
}

async function _deleteKeyAccount(provider, id) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  if (!id) throw new Error('id is required');
  const keys = await readAllEncrypted({ forWrite: true });
  const list = Array.isArray(keys[provider]) ? keys[provider].filter((e) => e.id !== id) : [];
  if (list.length) keys[provider] = list; else delete keys[provider];
  await writeAllEncrypted(keys);
  return { ok: true };
}

async function _renameKeyAccount(provider, id, name) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  if (!id) throw new Error('id is required');
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('name cannot be blank');
  const keys = await readAllEncrypted({ forWrite: true });
  const list = Array.isArray(keys[provider]) ? [...keys[provider]] : [];
  const idx = list.findIndex((e) => e.id === id);
  if (idx < 0) throw new Error(`No account ${id} for ${provider}.`);
  const dup = list.findIndex((e, i) => i !== idx && e.name.toLowerCase() === trimmed.toLowerCase());
  if (dup >= 0) throw new Error(`An account named "${trimmed}" already exists for ${provider}.`);
  list[idx] = { ...list[idx], name: trimmed };
  keys[provider] = list;
  await writeAllEncrypted(keys);
  return { id, name: trimmed };
}

// For outbound requests. accountId omitted = first account (legacy fallback).
async function _getKeyAccount(provider, accountId) {
  const keys = await readAllEncrypted();
  const list = keys[provider] || [];
  if (!list.length) return null;
  if (!accountId) return list[0].key || null;
  const entry = list.find((e) => e.id === accountId);
  return entry ? entry.key : null;
}

async function _getFirstKeyAccount(provider) {
  const keys = await readAllEncrypted();
  const list = keys[provider] || [];
  return list[0] || null;
}

// ---- Legacy single-key shims (kept so pre-0.0.5 callers keep working) ----
// Each delegates to the first configured account for that provider.

async function _listKeys() {
  const keys = await readAllEncrypted();
  const result = {};
  for (const provider of PROVIDERS) {
    const first = (keys[provider] || [])[0];
    result[provider] = { configured: Boolean(first), masked: first ? maskKey(first.key) : null };
  }
  return result;
}

async function _setKey(provider, value, opts = {}) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  const first = await _getFirstKeyAccount(provider);
  if (!value) {
    if (first) await _deleteKeyAccount(provider, first.id);
    return { configured: false, masked: null };
  }
  const result = await _setKeyAccount(provider, { id: first ? first.id : undefined, name: first ? first.name : 'Default', key: value }, opts);
  return { configured: true, masked: result.masked };
}

async function _getKey(provider) {
  return _getKeyAccount(provider);
}

async function _getAllKeysRaw() {
  // Legacy shape: {provider: "sk-..."} of the first account's key per provider.
  const keys = await readAllEncrypted();
  const out = {};
  for (const [provider, list] of Object.entries(keys)) {
    if (list && list[0] && list[0].key) out[provider] = list[0].key;
  }
  return out;
}


// ---- Public API ----
// Every function returns a promise: safeStorage's synchronous methods are
// deprecated in Electron, so keys are read and written with its async ones.
// Each call is a read-modify-write on one file, which the old synchronous
// code made atomic by accident. Async calls could interleave (two saves in
// quick succession would each read the file, then the second write would drop
// the first's change), so they run one at a time through this queue.
let queue = Promise.resolve();
function serialized(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {}); // a failed call must not block the next one
  return run;
}
const listKeyAccounts = (...args) => serialized(() => _listKeyAccounts(...args));
const setKeyAccount = (...args) => serialized(() => _setKeyAccount(...args));
const deleteKeyAccount = (...args) => serialized(() => _deleteKeyAccount(...args));
const renameKeyAccount = (...args) => serialized(() => _renameKeyAccount(...args));
const getKeyAccount = (...args) => serialized(() => _getKeyAccount(...args));
const getFirstKeyAccount = (...args) => serialized(() => _getFirstKeyAccount(...args));
const listKeys = (...args) => serialized(() => _listKeys(...args));
const setKey = (...args) => serialized(() => _setKey(...args));
const getKey = (...args) => serialized(() => _getKey(...args));
const getAllKeysRaw = (...args) => serialized(() => _getAllKeysRaw(...args));

module.exports = {
  PROVIDERS, KEYRING_UNAVAILABLE,
  // Multi-account API (preferred)
  listKeyAccounts, setKeyAccount, deleteKeyAccount, renameKeyAccount, getKeyAccount, getFirstKeyAccount,
  // Legacy shims
  listKeys, setKey, getKey, getAllKeysRaw,
};
