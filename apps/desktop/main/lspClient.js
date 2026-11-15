// Catalase — Language Server Protocol bridge (main process).
// Spawns a real language server (pyright to start) as a child process and
// bridges its stdio JSON-RPC (LSP's own Content-Length-framed wire format)
// to the renderer over Electron IPC. Deliberately NOT monaco-languageclient
// + @codingame/monaco-vscode-editor-api — that stack requires replacing the
// plain `monaco-editor` package already wired into every editor surface in
// this app (main.js, tabs.js, gitPanel.js's diff view) with a much heavier,
// differently-architected distribution. This hand-rolled bridge is the same
// "spawn a real process, pipe it through IPC" shape as terminal.js/node-pty.
const { ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// server id -> { proc, buffer, webContentsId }
const servers = new Map();

// Runs an npm package's bin script with this app's own Node runtime
// (Electron's binary in ELECTRON_RUN_AS_NODE mode) instead of the
// node_modules/.bin shim. On Windows that shim is a .cmd file, which needs
// `shell: true` to run: an install path containing a space then split the
// command, and kill() only ended the cmd.exe wrapper, leaving the real
// language server running after every restart and on quit. Spawning the
// script directly needs no shell, and kill() reaches the server itself.
//
// In a packaged build the package sits inside app.asar. package.json's
// build.asarUnpack copies pyright out to app.asar.unpacked, and the server
// runs from there: pyright reads its typeshed stubs from disk and starts
// worker threads by file path, which an asar archive does not reliably
// support.
function nodePackageBin(packageName, binName) {
  const packageDir = path.join(__dirname, '..', 'node_modules', packageName);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf-8'));
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin && manifest.bin[binName];
  if (!bin) throw new Error(`${packageName} has no '${binName}' executable.`);
  return unpackedPath(path.join(packageDir, bin));
}

function unpackedPath(filePath) {
  const marker = `${path.sep}app.asar${path.sep}`;
  if (!filePath.includes(marker)) return filePath; // dev: plain node_modules
  const unpacked = filePath.replace(marker, `${path.sep}app.asar.unpacked${path.sep}`);
  return fs.existsSync(unpacked) ? unpacked : filePath;
}

const LANGUAGE_SERVERS = {
  python: {
    script: () => nodePackageBin('pyright', 'pyright-langserver'),
    args: ['--stdio'],
  },
};

// LSP frames each JSON-RPC message as `Content-Length: N\r\n\r\n<N bytes>`
// over stdio — this is the protocol's own wire format, not something
// Catalase invented, so any spec-compliant language server speaks it.
function encodeMessage(message) {
  const json = JSON.stringify(message);
  const contentLength = Buffer.byteLength(json, 'utf-8');
  return `Content-Length: ${contentLength}\r\n\r\n${json}`;
}

// Chunks of a message whose header has been read are only collected until
// the whole body is there, then joined once: joining on every chunk re-
// copied the buffer each time, so a multi-MB diagnostics or completion
// payload arriving in 64KB chunks cost quadratic time on the main process.
function makeFrameParser(onMessage) {
  let buffer = Buffer.alloc(0);
  let pending = []; // chunks after `buffer`, not yet joined
  let pendingLength = 0;
  let needed = 0; // bytes the message in progress needs, once its header is read
  return function feed(chunk) {
    if (needed && buffer.length + pendingLength + chunk.length < needed) {
      pending.push(chunk);
      pendingLength += chunk.length;
      return;
    }
    buffer = Buffer.concat([buffer, ...pending, chunk]);
    pending = [];
    pendingLength = 0;
    needed = 0;
    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd).toString('utf-8');
      const match = header.match(/Content-Length: (\d+)/i);
      if (!match) {
        // Malformed frame — drop the buffer rather than spinning forever on
        // a header we can't parse.
        buffer = Buffer.alloc(0);
        return;
      }
      const contentLength = parseInt(match[1], 10);
      const messageStart = headerEnd + 4;
      const messageEnd = messageStart + contentLength;
      if (buffer.length < messageEnd) {
        needed = messageEnd; // wait for more data
        return;
      }
      const messageJson = buffer.slice(messageStart, messageEnd).toString('utf-8');
      buffer = buffer.slice(messageEnd);
      try {
        onMessage(JSON.parse(messageJson));
      } catch (err) {
        // A single malformed message shouldn't kill the whole bridge —
        // log and keep parsing subsequent frames.
        console.error('[lspClient] failed to parse server message:', err);
      }
    }
  };
}

function startServer(webContents, { language, workspaceRoot }) {
  const config = LANGUAGE_SERVERS[language];
  if (!config) {
    throw new Error(`No language server configured for '${language}'.`);
  }
  const serverId = `${webContents.id}:${language}`;
  stopServer(serverId); // replace any existing instance for this webContents+language

  const proc = spawn(process.execPath, [config.script(), ...config.args], {
    cwd: workspaceRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  });

  const feed = makeFrameParser((message) => {
    if (!webContents.isDestroyed()) {
      webContents.send('lsp:fromServer', { serverId, message });
    }
  });

  proc.stdout.on('data', feed);
  proc.stderr.on('data', (data) => {
    console.error(`[lspClient:${language}]`, data.toString('utf-8'));
  });
  // Writing to a server that has just died (before its 'exit' is handled)
  // fails with EPIPE on stdin. With no listener that would be an uncaught
  // exception in the main process; the 'exit' handler below already reports
  // the crash to the renderer, so the write error only needs logging.
  proc.stdin.on('error', (err) => {
    console.error(`[lspClient:${language}] write to server failed:`, err.message);
  });
  // A restart reuses the same serverId, and the replaced process's exit
  // arrives after the new one is registered -- only the process currently
  // registered under this id may report an exit or remove the entry, or the
  // new server would be silently dropped (same guard as terminal.js).
  const isCurrent = () => servers.get(serverId)?.proc === proc;
  proc.on('exit', (code) => {
    if (!isCurrent()) return;
    if (!webContents.isDestroyed()) {
      webContents.send('lsp:serverExit', { serverId, code });
    }
    servers.delete(serverId);
  });
  proc.on('error', (err) => {
    if (!isCurrent()) return;
    if (!webContents.isDestroyed()) {
      webContents.send('lsp:serverError', { serverId, message: err.message });
    }
  });

  servers.set(serverId, { proc, webContentsId: webContents.id });
  return serverId;
}

function sendToServer(serverId, message) {
  const entry = servers.get(serverId);
  if (!entry || entry.proc.killed) return false;
  entry.proc.stdin.write(encodeMessage(message), 'utf-8');
  return true;
}

function stopServer(serverId) {
  const entry = servers.get(serverId);
  if (!entry) return;
  entry.proc.kill();
  servers.delete(serverId);
}

function stopServersFor(webContentsId) {
  for (const [serverId, entry] of servers) {
    if (entry.webContentsId === webContentsId) {
      entry.proc.kill();
      servers.delete(serverId);
    }
  }
}

function stopAllServers() {
  for (const entry of servers.values()) {
    entry.proc.kill();
  }
  servers.clear();
}

function registerLspHandlers() {
  ipcMain.handle('lsp:start', (event, { language, workspaceRoot }) => {
    try {
      const serverId = startServer(event.sender, { language, workspaceRoot });
      return { serverId };
    } catch (err) {
      return { error: { code: 'LSP_START_FAILED', message: err.message, hint: `Is ${language} language server support installed?` } };
    }
  });

  ipcMain.on('lsp:toServer', (_event, { serverId, message }) => {
    sendToServer(serverId, message);
  });

  ipcMain.handle('lsp:stop', (_event, { serverId }) => {
    stopServer(serverId);
    return { ok: true };
  });
}

module.exports = { registerLspHandlers, stopServersFor, stopAllServers, makeFrameParser };
