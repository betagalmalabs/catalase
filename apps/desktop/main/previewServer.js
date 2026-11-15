// Catalase — built-in static preview server (main process, 1.0.22).
//
// Serves the open workspace's files over http://127.0.0.1:<ephemeral port>
// so the renderer's preview tab can render HTML demos with working relative
// asset paths (a file:// iframe cannot resolve a workspace file's ./style.css
// or /img.png references; a real origin can). Node's own http module -- no
// dependency, same pattern as httpRelay.js.
//
// Security posture (this serves the user's project to localhost):
// - Binds 127.0.0.1 ONLY -- never 0.0.0.0, so nothing off-machine can reach it.
// - Ephemeral port each start; the URL is not predictable across sessions.
// - Path-traversal guard: every request path is resolved and must stay
//   inside the workspace root, or it gets a 403. Encoded sequences (%2e%2e),
//   backslashes, and absolute-looking paths are all normalized by
//   path.resolve before the containment check. The file actually served is
//   then checked again by its real path, with symlinks and junctions
//   resolved: a link committed to a cloned repo (docs -> ~) would otherwise
//   serve anything on disk to whatever page the repo's own HTML loads.
// - Host header must be 127.0.0.1:<port> or localhost:<port>. Binding to
//   loopback does not stop a web page in the user's browser: a site can
//   re-point its own hostname at 127.0.0.1 (DNS rebinding), find the port,
//   and read files same-origin. Its requests still carry its own hostname
//   in Host, so those get a 403.
// - The served root is the workspace main has open, never a path the
//   renderer passes in.
// - Directory requests resolve to index.html when present, else a tiny
//   generated directory listing (read-only, escaped).
// - No write routes, no CORS need (same-origin iframe), no caching beyond
//   no-cache so preview reloads always reflect the file on disk.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

let server = null;
let currentRoot = null;
let currentRealRoot = null; // currentRoot with links resolved, for the real-path check
let currentPort = null;

// path.relative rather than startsWith(root + sep): with a drive root (C:\)
// that string ends in a separator already, so `root + sep` matched nothing
// and every request got a 403. relative() also compares Windows paths case-
// insensitively, and returns an absolute path for another drive.
function isInside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realPathOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function directoryListing(dirAbs, urlPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return '<h1>Preview</h1><p>Directory is empty.</p>';
  }
  const items = entries
    .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
    .map((e) => {
      // Per segment: encodeURI leaves '#' and '?' alone, so 'notes#1.html'
      // would link to '/notes' with a fragment.
      const href = path.posix.join(urlPath, e.name).split('/').map(encodeURIComponent).join('/') + (e.isDirectory() ? '/' : '');
      const icon = e.isDirectory() ? '📁' : '📄';
      return `<li><a href="${escapeHtml(href)}">${icon} ${escapeHtml(e.name)}</a></li>`;
    })
    .join('\n');
  return `<h1>Preview — ${escapeHtml(urlPath || '/')}</h1><ul>${items}</ul>`;
}

function hostAllowed(hostHeader) {
  const host = String(hostHeader || '').toLowerCase();
  return host === `127.0.0.1:${currentPort}` || host === `localhost:${currentPort}`;
}

function handleRequest(req, res) {
  if (!hostAllowed(req.headers.host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden: unexpected Host.');
    return;
  }
  if (!currentRoot) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Preview server has no workspace open.');
    return;
  }
  try {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad request path.');
      return;
    }
    // Strip the URL query already handled above; normalize and CONTAIN.
    const rel = urlPath.replace(/^\/+/, '') || '';
    const forbidden = () => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden: path escapes the workspace.');
    };
    const abs = path.resolve(currentRoot, rel);
    if (!isInside(currentRoot, abs)) {
      forbidden();
      return;
    }

    // From here on only real paths are used, so what was checked is what
    // gets read (a link can't be swapped in between the check and the read
    // of the path it named).
    let target = realPathOrNull(abs);
    if (!target) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found in workspace: ' + rel);
      return;
    }
    if (!isInside(currentRealRoot, target)) {
      forbidden();
      return;
    }
    let stat = fs.statSync(target);
    if (stat.isDirectory()) {
      const indexFile = realPathOrNull(path.join(target, 'index.html'));
      if (indexFile) {
        if (!isInside(currentRealRoot, indexFile)) {
          forbidden();
          return;
        }
        target = indexFile;
        stat = fs.statSync(indexFile);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Catalase Preview</title><body style="font-family:Segoe UI,sans-serif;background:#1e1e1e;color:#ddd;padding:24px">${directoryListing(target, urlPath)}</body>`);
        return;
      }
    }

    const ext = path.extname(target).toLowerCase();
    // Stream errors are asynchronous, so the try/catch below never sees
    // them, and an 'error' with no listener is an uncaught exception in the
    // main process. The file can vanish or be locked (EBUSY/EPERM while a
    // build tool rewrites it) between the stat above and this read. Headers
    // go out only once the file has actually opened, so that case still
    // gets a proper error response; a failure mid-transfer ends the response
    // instead of leaving the iframe waiting on a Content-Length it never gets.
    const stream = fs.createReadStream(target);
    stream.on('open', () => {
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
      });
      stream.pipe(res);
    });
    stream.on('error', (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain' });
      res.end((err.code === 'ENOENT' ? 'Not found in workspace: ' + rel : 'Could not read file: ' + err.message));
    });
    // The iframe navigating away mid-transfer: stop reading the file.
    res.on('close', () => stream.destroy());
  } catch (err) {
    try {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Preview server error: ' + err.message);
    } catch {
      // response already gone -- nothing more to do
    }
  }
}

// start(root): binds an ephemeral 127.0.0.1 port and serves `root`. Re-start
// with a new root is cheap; the port changes only if the server restarts,
// which the renderer notices via preview:info before opening a preview tab.
//
// listen() completes asynchronously, so a second start() (or a stop()) can
// arrive before the first one's server is listening (folder-open fires it,
// and a CLI or last-session root can fire it again right after). Each call
// therefore works on its own `srv`: a server that has been replaced by the
// time it binds closes itself instead of reading the newer server's not-yet-
// assigned address -- which threw in the main process -- and staying bound
// with nothing referring to it. Whether that listen callback fires at all
// after close() differs between Node versions (Node 24 cancels the listen),
// so the replaced call's promise is settled by stop() itself, with null.
let pendingStart = null; // { srv, resolve } of a start() still binding

function start(root) {
  stop();
  currentRoot = path.resolve(root);
  currentRealRoot = realPathOrNull(currentRoot) || currentRoot;
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleRequest);
    server = srv;
    pendingStart = { srv, resolve };
    srv.on('error', (err) => {
      if (server === srv) {
        server = null;
        currentPort = null;
      }
      if (pendingStart && pendingStart.srv === srv) pendingStart = null;
      reject(err);
    });
    // Port 0 = OS-assigned ephemeral port: no collisions with 7432 or
    // anything else the user runs, and nothing off-machine can guess-and-
    // reach a well-known port.
    srv.listen(0, '127.0.0.1', () => {
      if (server !== srv) {
        srv.close(); // replaced while binding (its promise is already settled)
        return;
      }
      pendingStart = null;
      currentPort = srv.address().port;
      resolve({ port: currentPort, root: currentRoot });
    });
  });
}

function stop() {
  if (pendingStart) {
    pendingStart.resolve(null); // superseded before it finished binding
    pendingStart = null;
  }
  if (server) {
    try {
      server.close();
    } catch {
      // already closed
    }
  }
  server = null;
  currentRoot = null;
  currentRealRoot = null;
  currentPort = null;
}

function info() {
  return server && currentRoot && currentPort ? { port: currentPort, root: currentRoot } : null;
}

// What preview:start answers. A structured result, because a bare null used
// to mean three different things:
//   { ok: true, port, root }                  serving
//   { ok: false, reason: 'no-workspace' }     main has not recorded a folder yet (retry)
//   { ok: false, reason: 'superseded' }       a newer start or a stop replaced this one (fine)
//   { ok: false, reason: 'bind-failed', message }  the server could not listen
async function startForWorkspace(root) {
  if (!root) return { ok: false, reason: 'no-workspace' };
  try {
    const info = await start(root);
    return info ? { ok: true, ...info } : { ok: false, reason: 'superseded' };
  } catch (err) {
    return { ok: false, reason: 'bind-failed', message: err && err.message };
  }
}

function registerPreviewHandlers() {
  const { ipcMain } = require('electron');
  const workspace = require('./workspace.js');
  // The renderer's argument is ignored: serving whatever folder it names
  // would put any directory on disk on localhost. Main's own open folder is
  // the one the renderer means anyway (it calls this on folder-open).
  ipcMain.handle('preview:start', () => startForWorkspace(workspace.getWorkspaceRoot()));
  ipcMain.handle('preview:stop', () => {
    stop();
    return true;
  });
  ipcMain.handle('preview:info', () => info());
}

module.exports = { registerPreviewHandlers, start, startForWorkspace, stop, info };
