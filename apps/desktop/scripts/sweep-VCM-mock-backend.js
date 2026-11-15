// Catalase -- controllable mock ai-backend for VCM network-boundary sweep
// (scenarios #605-618, area "VCM"). Binds 127.0.0.1:7432 (same address the
// real dev ai-backend uses) and lets a test script pick, per request,
// exactly which network-boundary condition to simulate via the `mode`
// query param on /__control__/set-mode:
//   normal      - well-formed success response
//   hang        - accepts the connection, never responds at all
//   malformed   - returns 200 with truncated/invalid JSON
//   bad-status  - returns an unexpected HTTP status code (500)
//   drop        - sends partial headers+body then destroys the socket
//                 before completing the response (connection drop)
//
// Endpoints mocked: POST /vcm/snapshot, GET /vcm/restore-prompt -- the only
// two VCM HTTP calls the renderer makes (vcmClient.js). Not started by
// anything else -- launched standalone by the sweep runner, which stops the
// real dev ai-backend first if one is running.
const http = require('node:http');
const url = require('node:url');

let currentMode = { snapshot: 'normal', restorePrompt: 'normal' };
let requestLog = [];

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  requestLog.push({ path: parsed.pathname, query: parsed.query, method: req.method, time: Date.now() });

  if (parsed.pathname === '/__control__/set-mode') {
    currentMode[parsed.query.key] = parsed.query.mode;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: currentMode }));
    return;
  }
  if (parsed.pathname === '/__control__/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(requestLog));
    return;
  }
  if (parsed.pathname === '/__control__/reset-log') {
    requestLog = [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (parsed.pathname === '/vcm/snapshot' && req.method === 'POST') {
    const mode = currentMode.snapshot;
    if (mode === 'hang') return; // never respond -- socket stays open
    if (mode === 'bad-status') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'simulated 500' } }));
      return;
    }
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"png": "snap.png", "file_count": 12, "trunc'); // truncated mid-JSON
      return;
    }
    if (mode === 'drop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"png": "snap.png", "file_count":');
      setTimeout(() => res.destroy(), 50); // drop the connection before completing
      return;
    }
    // normal
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      png: '.catalase/context/snapshot_mock.png',
      json: '.catalase/context/snapshot_mock.json',
      txt: '.catalase/context/snapshot_mock.txt',
      summary: 'Mock summary of recent work.',
      file_count: 12,
      experimental: true,
    }));
    return;
  }

  if (parsed.pathname === '/vcm/restore-prompt' && req.method === 'GET') {
    const mode = currentMode.restorePrompt;
    if (mode === 'hang') return;
    if (mode === 'bad-status') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'simulated 500' } }));
      return;
    }
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"summary": "partial mock summ');
      return;
    }
    if (mode === 'drop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"summary": "partial before drop"');
      setTimeout(() => res.destroy(), 50);
      return;
    }
    if (mode === 'no-snapshot') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NO_SNAPSHOT', message: 'No VCM snapshot found.' } }));
      return;
    }
    // normal
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      png_path: 'snapshot_mock.png',
      decisions: [{ type: 'decision', text: 'Mock decision', created_at: Date.now() / 1000 }],
      summary: 'Mock summary of recent work for restore.',
      text_fallback_prompt: 'Resume context: Mock summary of recent work for restore.',
      experimental: true,
    }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found in mock' }));
});

const PORT = 7432;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[vcm-mock-backend] listening on 127.0.0.1:${PORT}`);
});

process.on('message', (msg) => {
  if (msg && msg.type === 'set-mode') {
    currentMode[msg.key] = msg.mode;
    process.send({ type: 'mode-set', key: msg.key, mode: msg.mode });
  }
  if (msg && msg.type === 'shutdown') {
    server.close(() => process.exit(0));
  }
});

module.exports = { server };
