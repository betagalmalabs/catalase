// Catalase — PTY terminal IPC handlers, extracted from main.js so
// scripts/smoke-test.js can register the real implementation without
// pulling in file:open/file:save (which the test stubs separately with
// canned content, since native OS dialogs can't be automated).
const { ipcMain } = require('electron');
const pty = require('node-pty');
const { createPromptWatcher } = require('./promptDetector.js');

const ptyProcesses = new Map(); // webContents.id -> pty process
const promptWatchers = new Map(); // webContents.id -> prompt watcher

function shellForPlatform() {
  return process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
}

// event.sender.isDestroyed() right before send() doesn't fully close the
// race -- the underlying render frame can be disposed in the gap between
// that check and the actual send, especially during fast window teardown
// while PTY output is still arriving (confirmed live via sweep-Terminal-01.js:
// "Error sending from webFrameMain: Render frame was disposed before
// WebFrameMain could be accessed" firing from this exact call site despite
// the pre-check already being there). A synchronous pre-check can narrow
// the window but not close it; wrapping the send itself is the only way to
// make this unconditionally safe.
function safeSend(sender, channel, payload) {
  if (sender.isDestroyed()) return;
  try {
    sender.send(channel, payload);
  } catch {
    // frame disposed between the check and the send -- nothing to do,
    // the window is gone and there's no one left to notify
  }
}

function registerTerminalHandlers() {
  ipcMain.handle('terminal:create', (event, { cols, rows }) => {
    const webContentsId = event.sender.id;
    const existing = ptyProcesses.get(webContentsId);
    if (existing) {
      existing.kill();
    }
    const existingWatcher = promptWatchers.get(webContentsId);
    if (existingWatcher) {
      existingWatcher.dispose();
      promptWatchers.delete(webContentsId);
    }

    let shell;
    try {
      shell = pty.spawn(shellForPlatform(), [], {
        name: 'xterm-256color',
        cols: cols || 80,
        rows: rows || 24,
        cwd: process.env.HOME || process.env.USERPROFILE,
        // The integrated terminal must not inherit ELECTRON_RUN_AS_NODE.
        // When Catalase itself was launched from an environment that set it
        // (VS Code's extension host sets it for every spawned process, and
        // users routinely open editors from a VS Code terminal), every Node
        // CLI started in this terminal would silently run in plain Node
        // mode — breaking inspect/debug flags and Electron-based tools.
        env: (() => { const e = { ...process.env }; delete e.ELECTRON_RUN_AS_NODE; return e; })(),
      });
    } catch (err) {
      // pty.spawn throws synchronously if the shell binary can't be found
      // or the native module failed to load — surface this instead of
      // letting the IPC call reject with an opaque native error.
      throw new Error(`Could not start a shell (${shellForPlatform()}): ${err.message}`);
    }

    ptyProcesses.set(webContentsId, shell);

    // Interactive-prompt detection (spec Section 2: addresses the
    // "terminal hang" failure mode) — watches this PTY's own output for
    // known prompt shapes plus a quiet period, and notifies the renderer
    // distinctly from normal terminal:data so an AI-agent-driven command
    // that's actually blocked waiting for human input can be surfaced
    // instead of silently hanging.
    const watcher = createPromptWatcher({
      onPromptDetected: (match) => {
        safeSend(event.sender, 'terminal:promptDetected', match);
      },
    });
    promptWatchers.set(webContentsId, watcher);

    shell.onData((data) => {
      // Guard against a stale callback from a PREVIOUS shell for this same
      // webContentsId still firing after a replacement terminal:create --
      // node-pty's kill() doesn't fire onExit synchronously, so the old
      // shell's own onData/onExit closures stay live for a window after a
      // 2nd terminal:create has already spawned and registered a new one.
      if (ptyProcesses.get(webContentsId) !== shell) return;
      safeSend(event.sender, 'terminal:data', data);
      watcher.feed(data);
    });

    shell.onExit(({ exitCode }) => {
      // Real bug found live (sweep-Terminal-01.js #592-594): without this
      // guard, an old shell's delayed exit (after being kill()'d by a
      // later terminal:create for the SAME window) deletes the map entry
      // the NEW shell just registered under the identical webContentsId
      // key, and disposes the NEW prompt watcher too -- silently killing
      // all future input/output for the terminal the user is actually
      // looking at, with a misleading "[process exited]" message for a
      // process the UI never showed as the current one.
      if (ptyProcesses.get(webContentsId) !== shell) return;
      safeSend(event.sender, 'terminal:exit', exitCode);
      ptyProcesses.delete(webContentsId);
      const w = promptWatchers.get(webContentsId);
      if (w) {
        w.dispose();
        promptWatchers.delete(webContentsId);
      }
    });

    return { pid: shell.pid };
  });

  ipcMain.on('terminal:write', (event, data) => {
    const shell = ptyProcesses.get(event.sender.id);
    if (shell) {
      shell.write(data);
    }
    // Any input from the user (or a forwarded response to a detected
    // prompt) counts as the prompt being resolved — reset the watcher so
    // it doesn't immediately re-fire on the command's own echo of what was
    // just typed, and so a genuinely new prompt later gets its own fresh
    // quiet-period detection instead of being suppressed by the old one.
    // Notified server-side (not left to the renderer's own local xterm
    // keystroke handler) because terminal:write can also be called
    // programmatically — an AI agent forwarding a typed-elsewhere response
    // to a detected prompt, not just a human typing directly into the
    // xterm widget — and the banner needs to clear either way.
    const watcher = promptWatchers.get(event.sender.id);
    if (watcher) {
      watcher.reset();
      if (!event.sender.isDestroyed()) {
        event.sender.send('terminal:promptResolved');
      }
    }
  });

  ipcMain.on('terminal:resize', (event, { cols, rows }) => {
    const shell = ptyProcesses.get(event.sender.id);
    if (shell) {
      shell.resize(cols, rows);
    }
  });
}

function killTerminalFor(webContentsId) {
  const existing = ptyProcesses.get(webContentsId);
  if (existing) {
    existing.kill();
    ptyProcesses.delete(webContentsId);
  }
  const watcher = promptWatchers.get(webContentsId);
  if (watcher) {
    watcher.dispose();
    promptWatchers.delete(webContentsId);
  }
}

function killAllTerminals() {
  for (const shell of ptyProcesses.values()) {
    shell.kill();
  }
  ptyProcesses.clear();
  for (const watcher of promptWatchers.values()) {
    watcher.dispose();
  }
  promptWatchers.clear();
}

module.exports = { registerTerminalHandlers, killTerminalFor, killAllTerminals };
