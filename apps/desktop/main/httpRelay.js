// Catalase — main-process HTTP relay to the ai-backend.
//
// Same root cause and same fix shape as wsRelay.js's WebSocket relay (see
// that file's header for the full RCA): this machine's Electron/Chromium
// network stack doesn't just break WebSocket -- a renderer fetch() to the
// backend can also hang indefinitely under concurrent load (confirmed live,
// 2026-10-06: modelSelector.js's /ollama/models fetch(), called at app
// startup alongside several other concurrent requests, never resolved or
// rejected until forcibly aborted after 5s -- while the IDENTICAL fetch()
// called in isolation, after startup, resolved instantly). An isolated
// fetch() can still work fine; this relay exists for the startup-storm
// case where several requests race at once and Chromium's networking
// chokes. Routes a plain GET/POST through Node's own http module in the
// main process (proven reliable under this exact load -- the ai-backend
// itself handles many concurrent connections fine; only the Chromium
// renderer side is affected), returned to the renderer over one IPC round
// trip per request. Callers that want this reliability swap `fetch(url)`
// for `window.catalase.httpRelay.request(url)` -- see its JSDoc below for
// the response shape.
const { ipcMain } = require('electron');
const http = require('node:http');
const { backendAuthHeaders } = require('./backendToken.js');

const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = 7432;

function registerHttpRelayHandlers() {
  // request({ path, method, body }) -> { ok, status, json } | { ok: false, error }
  // `path` is the part after http://127.0.0.1:7432 (e.g. "/ollama/models?x=1").
  // `body`, if present, is JSON-stringified and sent with a matching
  // Content-Type -- every current caller only ever needs GET/POST+JSON, so
  // this deliberately doesn't try to be a general-purpose fetch replacement.
  ipcMain.handle('http-relay:request', (_event, { path, method = 'GET', body } = {}) => {
    return new Promise((resolve) => {
      const payload = body !== undefined ? JSON.stringify(body) : null;
      const req = http.request(
        {
          host: BACKEND_HOST,
          port: BACKEND_PORT,
          path,
          method,
          headers: {
            ...backendAuthHeaders(),
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json;
            try { json = JSON.parse(text); } catch { json = null; }
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text });
          });
        }
      );
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, error: 'timeout' });
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

module.exports = { registerHttpRelayHandlers };
