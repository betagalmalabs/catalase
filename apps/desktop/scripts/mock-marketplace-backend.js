// Controllable fake ai-backend for Marketplace network boundary-condition
// tests (#456-462). Serves /marketplace/models normally, then serves
// /marketplace/models/:id/install according to process.env.MOCK_MODE:
//   - 'hang'        : accepts the connection, never writes/ends (simulates a
//                     hung backend that accepted the request but never responds)
//   - 'malformed'   : writes a truncated/invalid JSON line then ends
//   - 'badstatus'   : responds with an unexpected HTTP status code (500)
//   - 'dropmidway'  : writes one valid progress line then destroys the socket
//                     (simulates connection dropping before the final event)
//   - 'retryok'     : first request fails (500), second (retry) succeeds fully
//   - anything else : normal, well-formed streaming success
const http = require('node:http');

let retryAttempt = 0;
const MOCK_MODE = process.env.MOCK_MODE || 'ok';
const PORT = 7432;

const MODELS = [
  // ollama_tag is required for a model to render a real Install button
  // (marketplacePanel.js's isInstallable check) -- a real curated
  // CatalogModel entry always has one; a fixture without it renders as an
  // external-link-only "View on HuggingFace" row instead, which broke this
  // whole sweep's install/cancel scenarios once that distinction was added
  // (found live re-running this sweep after that change).
  { id: 'qwen2.5-coder-1.5b', name: 'Qwen2.5-Coder 1.5B', ollama_tag: 'qwen2.5-coder:1.5b', description: 'test model', size_gb: 1.0, tags: ['coding'], fit: 'preferred', fit_reason: 'fits', installed: true, source: 'curated', verified: true },
  { id: 'mock-model-a', name: 'Mock Model A', ollama_tag: 'mock-model-a:latest', description: 'a model for network fault injection', size_gb: 2.0, tags: ['test'], fit: 'preferred', fit_reason: 'fits', installed: false, source: 'curated', verified: true },
];

const server = http.createServer((req, res) => {
  // Matched on pathname alone, not the full req.url -- the real
  // renderMarketplace() now fetches '/marketplace/models?include_hidden=true'
  // (added for the "Show hidden" feature's fetch-everything-upfront design),
  // and an exact-string match against req.url silently 404'd on that query
  // string, which this mock's own fixtures were never updated to tolerate.
  const pathname = req.url.split('?')[0];
  if (pathname === '/marketplace/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: MODELS }));
    return;
  }
  const installMatch = req.url.match(/^\/marketplace\/models\/([^/]+)\/install$/);
  if (installMatch) {
    if (MOCK_MODE === 'hang') {
      // Accept connection, send headers, then never write body content or end.
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      // deliberately no res.write/res.end — simulates accepted-but-never-responds
      return;
    }
    if (MOCK_MODE === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      // Truncated JSON *with* a terminating newline -- this is the case
      // that reaches JSON.parse() in the renderer's line-by-line loop (a
      // truncated line with no trailing '\n' at all never reaches parse --
      // see mode 'malformed-no-newline' below, which is the more severe,
      // silently-discarded variant).
      res.write('{"status": "downloading", "completed": 10, "total"\n');
      res.end();
      return;
    }
    if (MOCK_MODE === 'malformed-no-newline') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"status": "downloading", "completed": 10, "total"'); // truncated JSON, no newline, connection then just ends
      res.end();
      return;
    }
    if (MOCK_MODE === 'badstatus') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable — unexpected upstream failure');
      return;
    }
    if (MOCK_MODE === 'dropmidway') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ status: 'downloading', completed: 50, total: 100 }) + '\n');
      setTimeout(() => { req.socket.destroy(); }, 300); // hard drop, no final event
      return;
    }
    if (MOCK_MODE === 'retryok') {
      retryAttempt++;
      if (retryAttempt === 1) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('internal error, try again');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ status: 'downloading', completed: 50, total: 100 }) + '\n');
      setTimeout(() => {
        res.write(JSON.stringify({ status: 'success', completed: 100, total: 100 }) + '\n');
        res.end();
      }, 200);
      return;
    }
    // 'ok' / default: slow-ish but well-formed success stream, so cancel
    // mid-flight tests have time to click Cancel before it finishes.
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ status: 'starting', completed: 0, total: 100 }) + '\n');
    let pct = 0;
    const interval = setInterval(() => {
      pct += 10;
      if (pct >= 100) {
        clearInterval(interval);
        res.write(JSON.stringify({ status: 'success', completed: 100, total: 100 }) + '\n');
        res.end();
        return;
      }
      res.write(JSON.stringify({ status: 'downloading', completed: pct, total: 100 }) + '\n');
    }, 400);
    req.on('close', () => clearInterval(interval)); // real abort() cancellation from client
    return;
  }
  if (req.method === 'DELETE' && pathname === '/marketplace/models/installed') {
    // Matches main.py's real contract exactly (see
    // packages/ai-backend/tests/test_marketplace_delete_route.py): 200 +
    // {"status":"deleted"} for a tag that's actually installed, 502 +
    // {"detail": "'<tag>' is not installed."} otherwise. Added because
    // sweep-Marketplace-delete.js's "hits the real backend" assertion was
    // actually hitting THIS mock the whole time -- dev-mode sweeps never
    // auto-start the real ai-backend (main/aiBackend.js's
    // startBundledBackend() is a deliberate no-op when app.isPackaged is
    // false), so whichever process binds port 7432 first wins, and this
    // mock starts before the Electron app even launches. Giving the mock
    // the real route's exact contract makes that assertion test what it
    // always should have: the renderer's own handling of the response
    // shape, not a race against an unstarted process.
    const url = new URL(req.url, 'http://127.0.0.1');
    const tag = url.searchParams.get('ollama_tag');
    if (tag === 'qwen2.5-coder:1.5b') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'deleted' }));
    } else {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: `'${tag}' is not installed.` }));
    }
    return;
  }
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: 'mock' }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-marketplace-backend] listening on ${PORT}, mode=${MOCK_MODE}`);
});
