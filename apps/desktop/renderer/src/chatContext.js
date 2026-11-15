// Catalase — shared "effective chat context" store (1.0.22).
//
// Chat conversations live in one of two roots: the open project's own
// PMPStore, or the global/default store (`__catalase_global__`, served from
// the app-level data dir). Until now the choice was implicit — global ONLY
// when no folder was open (see chatPanel.js's old private fallback wrapper).
// This module makes the choice explicit and user-toggleable: a 💬 Default
// chat switch in the chat toolbar routes chat to the global context even
// while a project folder is open, without touching the Explorer/git panels.
//
// Why a shared module and not chatPanel-internal state: the Conversations
// panel and Agent Office panel each receive their own `getWorkspaceRoot`
// closure from main.js. If only chatPanel knew about the override, the
// Conversations list would filter to the project's sessions while chat was
// actually in the global context (and vice versa), and Agent Office would
// key activity to the wrong session family. Every consumer must ask THIS
// module for the effective root, so all three stay in agreement.

export const GLOBAL_WORKSPACE_ROOT = '__catalase_global__';

const STORAGE_KEY = 'catalase.chatContext.mode';
const MODES = { PROJECT: 'project', GLOBAL: 'global' };

let mode = MODES.PROJECT;
try {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === MODES.GLOBAL || stored === MODES.PROJECT) mode = stored;
} catch {
  // localStorage unavailable (fresh profile, tests) — project default is correct
}

const listeners = new Set();

export function getChatContextMode() {
  return mode;
}

// effectiveRoot(realWorkspaceRoot): the one function every consumer calls.
// - mode 'project': the real open folder (or the global sentinel when no
//   folder is open — the original no-folder behavior, unchanged).
// - mode 'global': ALWAYS the sentinel, even with a folder open — that is
//   the entire point of the toggle.
export function getEffectiveChatRoot(realWorkspaceRoot) {
  if (mode === MODES.GLOBAL) return GLOBAL_WORKSPACE_ROOT;
  return realWorkspaceRoot || GLOBAL_WORKSPACE_ROOT;
}

export function isInGlobalChatContext() {
  return mode === MODES.GLOBAL;
}

// setMode(next, { force }): 'global' switches chat to the default context;
// 'project' returns it to the open folder (no-op when none is open — global
// IS the no-folder context, so the button should hide rather than flip to
// a mode that does nothing). Returns the resulting mode so callers can sync
// their UI without re-deriving it.
export function setChatContextMode(next, { force = false } = {}) {
  if (next !== MODES.GLOBAL && next !== MODES.PROJECT) return mode;
  if (next === mode && !force) return mode;
  mode = next;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // non-fatal — the in-memory mode still applies for this session
  }
  for (const fn of [...listeners]) {
    try {
      fn(mode);
    } catch {
      // one listener failing must not break the others
    }
  }
  return mode;
}

export function onChatContextChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// resetToProjectForFolderOpen(): called by main.js's setOnFolderOpened flow —
// explicitly opening a folder is an explicit project intent, so a stale
// 'global' toggle from a previous session must not silently swallow the new
// folder's chat context. (The user can always toggle back.)
export function resetToProjectForFolderOpen() {
  if (mode === MODES.GLOBAL) setChatContextMode(MODES.PROJECT, { force: true });
}
