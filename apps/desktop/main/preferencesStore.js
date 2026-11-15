// Catalase — general app preferences (editor/privacy/budget/AI behaviour).
// Separate from settingsStore.js (BYOK keys): these are plain, non-secret
// values, so no safeStorage encryption needed — just a JSON file in
// userData, which is exactly the "via UI, zero JSON/YAML editing" spec
// requirement from the user's side (they never touch this file directly;
// it's an implementation detail behind the Settings panel).
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  editor: {
    theme: 'vs-dark',
    fontSize: 14,
    tabSize: 2,
    // Ghost-text AI suggestions. On by default — it is the feature most
    // users expect from an AI editor — but a toggle exists because on
    // CPU-only hardware the latency can make it feel like lag rather than
    // help (see /api/complete/latency-expectations).
    inlineCompletion: true,
    // null = use the backend's default (qwen2.5-coder:1.5b). Overridable so
    // a user with spare headroom can point completions at a larger model
    // without changing which model chat uses.
    inlineCompletionModel: null,
  },
  privacy: {
    localOnlyMode: false,
  },
  budget: {
    defaultCapUsd: 5.0,
  },
  aiBehaviour: {
    defaultModel: 'qwen2.5-coder:1.5b',
  },
  workspace: {
    // Last folder opened via Open Folder / drag-drop — reopened
    // automatically on next launch (see main.js's app.whenReady) instead of
    // always starting at the folder picker. null = no folder opened yet
    // (fresh install), so the picker still shows on first run.
    lastOpenedRoot: null,
  },
  ui: {
    // Drag-and-drop panel order (panelOrder.js). Previously localStorage-
    // only, which Chromium's LevelDB storage backend does not guarantee is
    // fsync'd to disk the instant setItem() returns -- a real, reported gap
    // (B8): a drag immediately followed by a fast quit could lose the
    // reorder. Routed through this main-process file (written synchronously
    // via fs.writeFileSync, immune to renderer-process teardown timing)
    // instead, the same durable mechanism workspace.lastOpenedRoot already
    // uses for the same class of small persisted UI-state value. null = no
    // persisted order yet, so panelOrder.js falls back to its own default.
    panelOrder: null,
  },
  updates: {
    // Background update checks (see updater.js): 30 s after launch, then every
    // 6 h. Turning this off never blocks a manual check from Settings > About
    // or Help > Check for Updates, and an update is never installed without
    // the user clicking "Restart to update".
    autoCheck: true,
    // Release channel (release/VERSIONING.md): 'alpha' | 'beta' | 'stable', or
    // null to follow the installed build's own channel.
    channel: null,
  },
  history: {
    // Conversation retention (1.0.22): a session nobody has touched in this
    // many days auto-ARCHIVES (not deletes -- pmp_store.py's
    // prune_inactive_sessions) the next time its store is opened. Applies
    // identically to the new global, folder-independent chat store and
    // every per-project store -- same mechanism, not two policies. null =
    // keep forever, skips pruning entirely; there is no hidden, fixed
    // cutoff the user can't see or change. /remember records are never
    // touched by this -- only disposable conversation turns.
    retentionDays: 90,
  },
};

function storePath() {
  return path.join(app.getPath('userData'), 'catalase-preferences.json');
}

function readAll() {
  const file = storePath();
  if (!fs.existsSync(file)) return structuredClone(DEFAULTS);
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // Shallow-merge each section over the defaults so a preferences file
    // written by an older version (missing a newer key) doesn't produce
    // `undefined` values instead of falling back sensibly.
    return {
      editor: { ...DEFAULTS.editor, ...stored.editor },
      privacy: { ...DEFAULTS.privacy, ...stored.privacy },
      budget: { ...DEFAULTS.budget, ...stored.budget },
      aiBehaviour: { ...DEFAULTS.aiBehaviour, ...stored.aiBehaviour },
      workspace: { ...DEFAULTS.workspace, ...stored.workspace },
      ui: { ...DEFAULTS.ui, ...stored.ui },
      history: { ...DEFAULTS.history, ...stored.history },
      updates: { ...DEFAULTS.updates, ...stored.updates },
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

function writeAll(prefs) {
  fs.writeFileSync(storePath(), JSON.stringify(prefs, null, 2), 'utf-8');
}

function getAll() {
  return readAll();
}

function setSection(section, values) {
  if (!(section in DEFAULTS)) {
    throw new Error(`Unknown preferences section: ${section}`);
  }
  if (section === 'updates' && values && 'channel' in values && values.channel !== null
      && !require('./releaseChannel.js').CHANNELS.includes(values.channel)) {
    throw new Error(`Unknown release channel: ${values.channel}`);
  }
  const prefs = readAll();
  prefs[section] = { ...prefs[section], ...values };
  writeAll(prefs);
  return prefs[section];
}

module.exports = { getAll, setSection, DEFAULTS };
