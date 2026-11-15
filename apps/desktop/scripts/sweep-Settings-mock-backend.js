// Catalase — controllable mock ai-backend for Settings network-boundary
// sweep (scenarios #475-495). Binds 127.0.0.1:7432 (same address the real
// dev ai-backend uses) and lets a test script pick, per request, exactly
// which network-boundary condition to simulate via the `mode` query param:
//   normal            - well-formed success response
//   hang              - accepts connection, never responds (client must time out / user must cancel)
//   malformed         - returns 200 with truncated/invalid JSON (or truncated NDJSON mid-stream)
//   bad-status        - returns an unexpected HTTP status code (500)
//   drop-mid-stream   - starts a legit NDJSON stream then abruptly closes the socket before the final line
//   error-event       - returns a well-formed NDJSON stream containing an {error:...} progress line (real backend failure shape)
//
// Not started by anything else -- launched standalone by the sweep scripts,
// which stop the real dev ai-backend first (see sweep-Settings-run.js).
const http = require('node:http');
const url = require('node:url');

let currentMode = { ollamaPull: 'normal', cliInstall: 'normal', testKey: 'normal' };
let requestLog = [];

function setMode(key, mode) {
  currentMode[key] = mode;
}

function ndjson(res, lines, opts = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  let i = 0;
  const interval = opts.interval || 40;
  const timer = setInterval(() => {
    if (i >= lines.length) {
      clearInterval(timer);
      if (opts.dropBeforeEnd) {
        res.destroy(); // simulate connection dropping before the final event
      } else {
        res.end();
      }
      return;
    }
    res.write(lines[i] + '\n');
    i += 1;
  }, interval);
}

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  requestLog.push({ path: parsed.pathname, query: parsed.query, time: Date.now() });

  if (parsed.pathname === '/__control__/set-mode') {
    setMode(parsed.query.key, parsed.query.mode);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: currentMode }));
    return;
  }
  if (parsed.pathname === '/__control__/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(requestLog));
    return;
  }

  if (parsed.pathname === '/ollama/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
    return;
  }

  if (parsed.pathname === '/ollama/pull') {
    const mode = currentMode.ollamaPull;
    if (mode === 'hang') {
      // never respond at all -- socket stays open, no headers even sent
      return;
    }
    if (mode === 'bad-status') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
      return;
    }
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end('{"status": "pulling manifest", "complet'); // truncated mid-JSON, connection closes normally
      return;
    }
    if (mode === 'drop-mid-stream') {
      ndjson(res, [
        JSON.stringify({ status: 'pulling manifest' }),
        JSON.stringify({ status: 'downloading', total: 100, completed: 40 }),
      ], { dropBeforeEnd: true });
      return;
    }
    if (mode === 'error-event') {
      ndjson(res, [
        JSON.stringify({ status: 'pulling manifest' }),
        JSON.stringify({ error: 'model not found' }),
      ]);
      return;
    }
    // normal / retry-after-fail (retry just calls this again in 'normal' mode)
    ndjson(res, [
      JSON.stringify({ status: 'pulling manifest' }),
      JSON.stringify({ status: 'downloading', total: 100, completed: 50 }),
      JSON.stringify({ status: 'success', total: 100, completed: 100 }),
    ]);
    return;
  }

  if (parsed.pathname === '/claude-code-cli/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ installed: false, logged_in: false }));
    return;
  }

  if (parsed.pathname === '/claude-code-cli/install') {
    const mode = currentMode.cliInstall;
    if (mode === 'hang') return;
    if (mode === 'bad-status') {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end('{"status": "progress", "line": "npm install @anthropic-a');
      return;
    }
    if (mode === 'drop-mid-stream') {
      ndjson(res, [
        JSON.stringify({ status: 'progress', line: 'npm install @anthropic-ai/claude-code' }),
        JSON.stringify({ status: 'progress', line: 'added 42 packages' }),
      ], { dropBeforeEnd: true });
      return;
    }
    if (mode === 'error-event') {
      ndjson(res, [
        JSON.stringify({ status: 'progress', line: 'npm install @anthropic-ai/claude-code' }),
        JSON.stringify({ status: 'error', error: 'npm ERR! network timeout' }),
      ]);
      return;
    }
    ndjson(res, [
      JSON.stringify({ status: 'progress', line: 'npm install @anthropic-ai/claude-code' }),
      JSON.stringify({ status: 'progress', line: 'added 42 packages in 3s' }),
    ]);
    return;
  }

  if (parsed.pathname === '/settings/test-key' && req.method === 'POST') {
    const mode = currentMode.testKey;
    if (mode === 'hang') return; // never respond
    if (mode === 'bad-status') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok": true, "mod'); // truncated JSON -- body.json() will throw
      return;
    }
    if (mode === 'error-event') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'INVALID_KEY', message: 'The provided API key was rejected by the provider.' } }));
      return;
    }
    // normal
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let provider = 'anthropic';
      try { provider = JSON.parse(body).provider || provider; } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, model: `${provider}-test-model` }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found in mock' }));
});

const PORT = 7432;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-backend] listening on 127.0.0.1:${PORT}`);
});

process.on('message', (msg) => {
  if (msg && msg.type === 'set-mode') {
    setMode(msg.key, msg.mode);
    process.send({ type: 'mode-set', key: msg.key, mode: msg.mode });
  }
  if (msg && msg.type === 'shutdown') {
    server.close(() => process.exit(0));
  }
});

module.exports = { server, setMode };
