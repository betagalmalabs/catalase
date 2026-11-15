// Catalase — CLI coding-plan account login flow (v0.0.8-alpha).
//
// Replaces the external-console login flow shipped in 0.0.6/0.0.7-alpha.
// That flow spawned `claude auth login` inside a brand-new OS console
// window (cmd.exe /K on Windows) and asked the user to paste the browser's
// one-time authorization code back into it. Reported broken live:
//   1. Legacy conhost.exe (what `start cmd.exe /K` opens) does not
//      reliably support Ctrl+V — "Enable Ctrl key shortcuts" is off by
//      default on stock Windows, and even when on, the long code string
//      (it contains a '#') got mangled going through console paste.
//   2. Even when something WAS typed, there was no feedback loop to
//      Catalase at all — a black console window the user has to alt-tab
//      to, with no indication the app knows anything happened.
//
// This module replaces the console entirely with a plain (non-PTY,
// non-visible) child process Catalase owns end-to-end:
//   - stdout/stderr are parsed for the OAuth URL, which is opened
//     automatically via shell.openExternal — no "did the browser open?"
//     guessing game.
//   - stdout/stderr are also parsed for the CLI's "paste your code" prompt;
//     when detected, the renderer shows a normal HTML <input> right inside
//     the Settings row. Clipboard paste into a plain <input> always works
//     (standard Electron/Chromium behavior) — unlike a console window.
//   - the authorization code is written directly to the child's own stdin
//     pipe, never through a shell, so the code's '#' character needs no
//     escaping and cannot be misinterpreted.
//   - every state transition (URL found / awaiting code / done) is pushed
//     to the renderer over IPC so the Settings UI shows live status
//     instead of "go look at a terminal window".
'use strict';

const { ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const cliProfiles = require('./cliProfiles.js');

// key = `${providerId}::${profileId}`
const activeLogins = new Map();

const URL_RE = /https?:\/\/\S+/;
// Known prompt text from Claude Code CLI's `claude auth login` flow
// (observed live: "Paste code here if prompted > "). Matched loosely
// ("paste" + up to 20 chars + "code") so minor rewording in a future CLI
// version doesn't silently stop working.
const AWAITING_CODE_RE = /paste.{0,20}code/i;
// The CLI's own failure/success phrasing. Not authoritative by itself —
// the process exit code is the final word — but surfacing the CLI's own
// words the instant it reports them beats waiting for exit.
const FAILURE_RE = /login failed|invalid.{0,10}code|request failed|authentication error/i;
const SUCCESS_RE = /login successful|logged in|authentication successful/i;
// If the CLI refuses to run non-interactively over plain pipes (a real
// possibility this module can't rule out without a live test against every
// CLI version), surface that specific, actionable explanation instead of a
// generic failure.
const TTY_REQUIRED_RE = /not a tty|requires? an interactive terminal|interactive mode (is )?required/i;

function safeSend(sender, channel, payload) {
  if (!sender || sender.isDestroyed()) return;
  try { sender.send(channel, payload); } catch { /* frame gone */ }
}

function keyFor(providerId, profileId) {
  return `${providerId}::${profileId}`;
}

function buildEnv(homeOverride) {
  const env = { ...process.env };
  if (!homeOverride) return env;
  env.HOME = homeOverride;
  if (process.platform === 'win32') {
    env.USERPROFILE = homeOverride;
    env.APPDATA = path.join(homeOverride, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(homeOverride, 'AppData', 'Local');
  } else {
    env.XDG_CONFIG_HOME = path.join(homeOverride, '.config');
    env.XDG_DATA_HOME = path.join(homeOverride, '.local', 'share');
  }
  return env;
}

function registerCliLoginHandlers() {
  ipcMain.handle('cliLogin:start', (event, { providerId, profileId, loginCommand }) => {
    const key = keyFor(providerId, profileId);
    const existing = activeLogins.get(key);
    if (existing) {
      try { existing.child.kill(); } catch { /* already dead */ }
      activeLogins.delete(key);
    }

    const cmd = (loginCommand || '').trim();
    if (!cmd) return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: 'loginCommand is required' } };
    // loginCommand is a hardcoded per-provider constant the renderer picks
    // from a fixed list (currently only "claude auth login"), never
    // free-form user input — but reject shell metacharacters anyway as
    // defense-in-depth against a compromised renderer. shell:true below is
    // required for Windows .cmd/.bat shims (npm-installed CLIs resolve to
    // a .cmd file, which Node's spawn cannot exec directly without a shell)
    // — this guard is what keeps that shell safe to use.
    if (/[;&|`$><\r]/.test(cmd)) {
      return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: 'loginCommand contains disallowed characters' } };
    }

    // Resolved server-side from the profile store, never trusted from the
    // renderer — a compromised renderer otherwise could point the sandboxed
    // env at an arbitrary directory of its choosing.
    let homeDir;
    try {
      homeDir = cliProfiles.getProfileHomeDir(providerId, profileId);
    } catch (err) {
      return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: err.message } };
    }
    if (!homeDir) {
      return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: `Unknown profile ${profileId} for ${providerId}` } };
    }

    let child;
    try {
      child = spawn(cmd, [], {
        shell: true,
        env: buildEnv(homeDir),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: `Could not start sign-in: ${err.message}` } };
    }

    const sender = event.sender;
    const state = { child, sender, buffer: '', urlOpened: false, awaitingCodeSent: false, done: false };
    activeLogins.set(key, state);

    function finish(ok, message) {
      if (state.done) return;
      state.done = true;
      safeSend(sender, 'cliLogin:result', { providerId, profileId, ok, message });
    }

    function handleChunk(chunk) {
      const text = chunk.toString('utf-8');
      state.buffer += text;
      safeSend(sender, 'cliLogin:output', { providerId, profileId, text });

      if (!state.urlOpened) {
        const m = state.buffer.match(URL_RE);
        if (m) {
          state.urlOpened = true;
          shell.openExternal(m[0]).catch(() => { /* the cliLogin:output text already carries the same URL for a manual click */ });
          safeSend(sender, 'cliLogin:url', { providerId, profileId, url: m[0] });
        }
      }
      if (!state.awaitingCodeSent && AWAITING_CODE_RE.test(state.buffer)) {
        state.awaitingCodeSent = true;
        safeSend(sender, 'cliLogin:awaitingCode', { providerId, profileId });
      }
      if (TTY_REQUIRED_RE.test(text)) {
        finish(false, `This CLI needs direct terminal access to sign in. Open a terminal yourself, set HOME to:\n${homeDir}\nthen run: ${cmd}`);
      } else if (FAILURE_RE.test(text)) {
        finish(false, state.buffer.trim().slice(-500));
      } else if (SUCCESS_RE.test(text)) {
        finish(true, state.buffer.trim().slice(-500));
      }
    }

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    child.on('error', (err) => {
      finish(false, `Could not run sign-in: ${err.message}`);
      activeLogins.delete(key);
    });
    child.on('exit', (code) => {
      activeLogins.delete(key);
      if (state.done) return; // already reported via a text-pattern match above
      const ok = code === 0;
      finish(ok, ok ? 'Login process exited normally.' : (state.buffer.trim().slice(-500) || `Process exited with code ${code}.`));
    });

    return { ok: true };
  });

  ipcMain.handle('cliLogin:submitCode', (_event, { providerId, profileId, code }) => {
    const state = activeLogins.get(keyFor(providerId, profileId));
    if (!state) return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: 'No sign-in in progress for this account.' } };
    const trimmed = (code || '').trim();
    if (!trimmed) return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: 'Enter the code first.' } };
    try {
      // Written directly to the child's own stdin pipe — never through a
      // shell — so the code's '#' character (Claude Code's code#state
      // format) needs no escaping and cannot be misinterpreted.
      state.child.stdin.write(`${trimmed}\n`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: { code: 'CLI_LOGIN_ERROR', message: err.message } };
    }
  });

  ipcMain.handle('cliLogin:cancel', (_event, { providerId, profileId }) => {
    const key = keyFor(providerId, profileId);
    const state = activeLogins.get(key);
    if (state) {
      try { state.child.kill(); } catch { /* already dead */ }
      activeLogins.delete(key);
    }
    return { ok: true };
  });
}

function killCliLoginsFor(webContentsId) {
  for (const [key, state] of activeLogins) {
    if (state.sender.id === webContentsId) {
      try { state.child.kill(); } catch { /* already dead */ }
      activeLogins.delete(key);
    }
  }
}

// Kill the sign-in child (if any) for ONE profile. Called before profile
// deletion: the child's sandboxed HOME points inside the profile dir, and
// on Windows any open handle in the tree makes rmSync fail with EPERM.
function killCliLoginFor(providerId, profileId) {
  const key = keyFor(providerId, profileId);
  const state = activeLogins.get(key);
  if (state) {
    try { state.child.kill(); } catch { /* already dead */ }
    activeLogins.delete(key);
  }
}

function killAllCliLogins() {
  for (const state of activeLogins.values()) {
    try { state.child.kill(); } catch { /* already dead */ }
  }
  activeLogins.clear();
}

module.exports = { registerCliLoginHandlers, killCliLoginsFor, killAllCliLogins, killCliLoginFor };
