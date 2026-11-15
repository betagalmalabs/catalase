// Catalase — CLI coding-plan profile storage (v0.0.6-alpha).
//
// Each CLI coding-plan provider (claude-code-cli, openai-codex-cli,
// gemini-cli, etc.) can hold N named profiles, each with its own sandboxed
// HOME directory. A profile is a scoped credential dir:
//
//   <userData>/cli-profiles/<provider-id>/<profile-id>/
//     ├── meta.json           {name, created_at, provider_id}
//     └── HOME/               <- becomes the CLI's HOME / USERPROFILE
//
// When the backend spawns the CLI, it sets HOME (POSIX) or USERPROFILE +
// APPDATA + LOCALAPPDATA (Windows) to this dir, so the CLI's own
// `<cli> login` writes credentials into the sandbox instead of the real
// user HOME. The CLI's os.homedir() / tilde expansion then looks ONLY at
// that sandbox for the next run — clean account separation with zero
// vendor-side changes required.
//
// "Default" profile: if a provider has no profiles yet, listProfiles()
// returns a synthetic entry pointing at the real user HOME so pre-0.0.6
// users who already signed in with `claude login` keep working without
// re-authenticating. The real default is only persisted once the user
// explicitly creates a second profile (at which point the synthetic one
// is materialized as a real "Default" entry alongside it).

const { app } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Keep in sync with coding_plan_providers.py's CODING_PLAN_PROVIDERS.
// A profile for a provider not in this whitelist is rejected to prevent
// a renderer bug from creating orphan dirs under arbitrary provider names.
const SUPPORTED_PROVIDERS = [
  'claude-code-cli',
  'openai-codex-cli',
  'gemini-cli',
  'qwen-code-cli',
  'amazon-q-cli',
  'opencode-cli',
  'antigravity-cli',
  'kilo-cli',
  'github-copilot-cli',
];

function rootDir() {
  return path.join(app.getPath('userData'), 'cli-profiles');
}

function providerDir(providerId) {
  return path.join(rootDir(), providerId);
}

function profileDir(providerId, profileId) {
  return path.join(providerDir(providerId), profileId);
}

function profileHomeDir(providerId, profileId) {
  return path.join(profileDir(providerId, profileId), 'HOME');
}

function profileMetaPath(providerId, profileId) {
  return path.join(profileDir(providerId, profileId), 'meta.json');
}

function newProfileId() {
  return 'p' + crypto.randomBytes(4).toString('hex');
}

function assertProvider(providerId) {
  if (!SUPPORTED_PROVIDERS.includes(providerId)) {
    throw new Error(`Unknown CLI provider: ${providerId}`);
  }
}

function readMeta(providerId, profileId) {
  try {
    const raw = fs.readFileSync(profileMetaPath(providerId, profileId), 'utf-8');
    const meta = JSON.parse(raw);
    if (!meta || typeof meta !== 'object') return null;
    return meta;
  } catch {
    return null;
  }
}

// Windows locks a directory tree while ANY handle inside it is open — the
// still-running `claude` process from a sign-in attempt, an antivirus scan,
// the search indexer. A bare rmSync then fails with EPERM ("Permission
// denied" — reported live when deleting a profile right after a failed
// login). maxRetries/retryDelay gives short-lived locks a chance to clear;
// callers handle the still-locked case via a tombstone (see deleteProfile).
function removeDirBestEffort(dir) {
  // Bounded to ~400ms worst case: this runs synchronously on the explicit
  // delete click, so it must never freeze main the way the original 5x150ms
  // on a fully-locked tree did (~3s, felt like a hang). Still-locked dirs
  // fall through to the async sweep via tombstone.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

// A tombstoned profile is logically deleted but its dir is still on disk
// (locked at delete time). listProfiles hides it; physical removal happens
// in an ASYNC background sweep — never synchronously on the list path.
// The first version ran fs.rmSync's retry loop inline on every
// listProfiles() call, which BLOCKED the main process for ~3s per locked
// tombstone — and listProfiles fires from Settings open, profile save, and
// the model selector's 30s background refresh, so a permanently locked dir
// froze the whole app in a repeating ~3s stutter that read as a hang
// (reported live: "typing does nothing, tool stops responding").
const pendingCleanups = new Set(); // `${providerId}/${profileId}` — a sweep is in flight

function tombstone(providerId, profileId) {
  const meta = readMeta(providerId, profileId);
  try {
    fs.writeFileSync(
      profileMetaPath(providerId, profileId),
      JSON.stringify({ ...(meta || {}), deleted: true, deleted_at: new Date().toISOString() }),
    );
    return true;
  } catch {
    return false; // dir too locked even for a metadata write — caller reports the raw error
  }
}

function isTombstoned(providerId, profileId) {
  return readMeta(providerId, profileId)?.deleted === true;
}

// Async, off-the-main-loop removal attempt for one tombstoned dir. One
// in-flight attempt per dir: on success the dir is gone (nothing more to
// do); on failure (still locked) the marker is released so the next
// listProfiles() can schedule a fresh attempt. fs.promises.rm with retries
// is non-blocking throughout.
function scheduleCleanup(providerId, profileId) {
  const key = `${providerId}/${profileId}`;
  if (pendingCleanups.has(key)) return;
  pendingCleanups.add(key);
  const dir = profileDir(providerId, profileId);
  const timer = setTimeout(() => {
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
      .catch(() => pendingCleanups.delete(key)); // still locked — retry on a later list
  }, 0);
  if (typeof timer.unref === 'function') timer.unref();
}

function listProfileIds(providerId) {
  const dir = providerDir(providerId);
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).filter((entry) => {
      const full = path.join(dir, entry);
      try { return fs.statSync(full).isDirectory(); } catch { return false; }
    });
  } catch {
    return [];
  }
}

// Returns the per-provider list used by the UI and the model selector.
// Each entry: {id, name, homeDir, isDefault}.
//
// isDefault=true means "the synthetic entry pointing at the real user HOME";
// its id is the literal string 'default' and its homeDir is os.homedir().
// Once the user creates a real profile, the synthetic one is auto-materialized
// alongside it so the signed-in CLI session isn't orphaned.
function listProfiles(providerId) {
  assertProvider(providerId);
  const ids = listProfileIds(providerId);
  if (!ids.length) {
    // No real profiles yet — expose the synthetic default so Settings and
    // the model selector show one row and the chat path keeps working
    // against whichever account `claude` is currently signed into.
    return [{ id: 'default', name: 'Default', homeDir: os.homedir(), isDefault: true }];
  }
  const out = [];
  for (const id of ids) {
    if (isTombstoned(providerId, id)) {
      // Logically deleted earlier (dir was locked). Physical removal runs in
      // the async background sweep — never inline here (see scheduleCleanup's
      // comment for the main-process-freeze regression this prevents).
      scheduleCleanup(providerId, id);
      continue;
    }
    const meta = readMeta(providerId, id);
    out.push({
      id,
      name: meta?.name || id,
      homeDir: profileHomeDir(providerId, id),
      isDefault: false,
    });
  }
  // Every real profile is tombstoned (or its dir vanished between reads):
  // fall back to the synthetic default rather than an empty list.
  if (!out.length) {
    return [{ id: 'default', name: 'Default', homeDir: os.homedir(), isDefault: true }];
  }
  // Stable alphabetical sort so the UI order doesn't jitter between calls.
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// Same shape as listProfiles but for every provider at once — the single
// IPC round-trip the Settings UI needs to paint the whole section.
function listAllProfiles() {
  const out = {};
  for (const p of SUPPORTED_PROVIDERS) out[p] = listProfiles(p);
  return out;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// Creates a new profile dir and writes meta.json. Returns the full entry
// (matching listProfiles' shape) so the caller can immediately pass the
// homeDir to a terminal-spawn step for the login flow.
//
// If this is the FIRST real profile for a provider, also materialize a
// real "Default" entry pointing at the real user HOME — otherwise the
// already-signed-in CLI session would silently disappear from the UI
// (replaced by the new synthetic-vs-real split).
function createProfile(providerId, name) {
  assertProvider(providerId);
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('name is required');

  const existing = listProfileIds(providerId);
  // Tombstoned profiles are logically gone — their name is free again even
  // though the locked dir may still be on disk waiting for cleanup.
  const live = existing.filter((id) => !isTombstoned(providerId, id));
  const existingNames = live.map((id) => (readMeta(providerId, id)?.name || id).toLowerCase());

  // Case-insensitive duplicate check across BOTH real and (if present)
  // synthetic default — this is the user-visible namespace.
  if (!live.length && trimmed.toLowerCase() === 'default') {
    // The synthetic default already exists under this name; the user
    // probably meant "create the default as a real profile too", which
    // is a no-op (every provider already shows a Default entry). Reject
    // with a clear message rather than silently create a profile whose
    // name collides with the synthetic one.
    throw new Error('A profile named "Default" already exists.');
  }
  if (existingNames.includes(trimmed.toLowerCase())) {
    throw new Error(`A profile named "${trimmed}" already exists.`);
  }

  // Materialize the Default entry on first real profile creation. Its id
  // is 'default' to match the synthetic one so references from WS payloads
  // round-trip unchanged.
  if (!live.length) {
    const defaultDir = profileDir(providerId, 'default');
    ensureDir(profileHomeDir(providerId, 'default'));
    fs.writeFileSync(
      profileMetaPath(providerId, 'default'),
      JSON.stringify({
        name: 'Default',
        provider_id: providerId,
        created_at: new Date().toISOString(),
        // homeDir is the REAL user HOME for the default entry — no sandbox
        // so the existing signed-in CLI session stays reachable. Recorded
        // in meta.json so getProfileHomeDir() knows not to use the sandbox
        // path for this one.
        home_override: os.homedir(),
      }),
    );
  }

  const id = newProfileId();
  ensureDir(profileHomeDir(providerId, id));
  fs.writeFileSync(
    profileMetaPath(providerId, id),
    JSON.stringify({ name: trimmed, provider_id: providerId, created_at: new Date().toISOString() }),
  );
  return { id, name: trimmed, homeDir: profileHomeDir(providerId, id), isDefault: false };
}

function renameProfile(providerId, profileId, name) {
  assertProvider(providerId);
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('name cannot be blank');
  if (profileId === 'default' && !fs.existsSync(profileMetaPath(providerId, 'default'))) {
    throw new Error('Cannot rename the synthetic Default profile; create a real profile first.');
  }
  const meta = readMeta(providerId, profileId);
  if (!meta) throw new Error(`No profile ${profileId} for ${providerId}.`);
  // Duplicate-name guard (case-insensitive, excluding the profile being
  // renamed; tombstoned profiles don't own their name anymore).
  const otherNames = listProfileIds(providerId)
    .filter((id) => id !== profileId && !isTombstoned(providerId, id))
    .map((id) => (readMeta(providerId, id)?.name || id).toLowerCase());
  if (otherNames.includes(trimmed.toLowerCase())) {
    throw new Error(`A profile named "${trimmed}" already exists.`);
  }
  fs.writeFileSync(profileMetaPath(providerId, profileId), JSON.stringify({ ...meta, name: trimmed }));
  return { id: profileId, name: trimmed };
}

// Permanently removes the profile dir and its sandboxed HOME. Caller is
// responsible for confirming with the user — this signs them out of that
// account (any CLI session stored in the sandbox HOME is gone with it).
//
// Windows can hold a handle inside the tree open (the `claude` process from
// a sign-in attempt, antivirus, the indexer), making rmSync fail with EPERM
// — reported live as "delete failed: EPERM, Permission denied". Strategy:
//   1. retry the removal for ~1s (maxRetries/retryDelay) — clears transient
//      locks;
//   2. if STILL locked, tombstone the profile (deleted: true in meta.json)
//      and report success — the profile vanishes from the UI immediately,
//      its name is freed for reuse, and every later listProfiles() pass
//      retries the physical removal until the lock clears;
//   3. only if even the meta.json write fails does the user see the error.
function deleteProfile(providerId, profileId) {
  assertProvider(providerId);
  if (profileId === 'default' && !fs.existsSync(profileMetaPath(providerId, 'default'))) {
    throw new Error('Cannot delete the synthetic Default profile; it reflects the real user HOME.');
  }
  const dir = profileDir(providerId, profileId);
  if (!fs.existsSync(dir)) return { ok: true, deleted: false };
  try {
    removeDirBestEffort(dir);
    return { ok: true, deleted: true };
  } catch {
    if (tombstone(providerId, profileId)) {
      return { ok: true, deleted: true, deferred: true };
    }
    throw new Error(
      'The profile folder is locked by another process (a sign-in window still open, or antivirus). ' +
      'Close leftover sign-in windows and try again.'
    );
  }
}

// Used by chatPanel to build the WS payload: looks up the exact HOME dir
// the backend should set for a given (provider, profile) pair. Returns
// null if the profile doesn't exist (caller falls back to the parent env).
function getProfileHomeDir(providerId, profileId) {
  assertProvider(providerId);
  if (!profileId || profileId === 'default') {
    const meta = readMeta(providerId, 'default');
    if (meta?.deleted) return null;
    // A materialized Default entry records the real user HOME under
    // home_override so we don't accidentally sandbox it.
    if (meta?.home_override) return meta.home_override;
    return os.homedir();
  }
  if (isTombstoned(providerId, profileId)) return null;
  if (!fs.existsSync(profileMetaPath(providerId, profileId))) return null;
  return profileHomeDir(providerId, profileId);
}

module.exports = {
  SUPPORTED_PROVIDERS,
  listProfiles,
  listAllProfiles,
  createProfile,
  renameProfile,
  deleteProfile,
  getProfileHomeDir,
};
