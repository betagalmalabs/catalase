// Minimal hand-rolled WebSocket server standing in for the real ai-backend
// (packages/ai-backend, normally `uvicorn main:app` on ws://127.0.0.1:7432/).
// No 'ws' package is present in this repo's node_modules and installing one
// just for a test sweep felt like the wrong tradeoff, so this implements
// just enough of RFC 6455 (server handshake, text-frame send, single-frame
// text-frame receive, close-frame) to let sweep-Budget-*.js scripts control
// exactly what the renderer's real WebSocket client sees -- deterministic
// fault injection (hang, malformed body, mid-stream drop, refused
// connection) that a live Python backend can't easily be made to do on cue.
//
// Exposes a tiny control API so test scripts can script server behavior
// per-connection.
const http = require('node:http');
const crypto = require('node:crypto');

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
}

function encodeFrame(payloadStr) {
  const payload = Buffer.from(payloadStr, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Deliberately truncated/garbage frame: valid frame header claiming N bytes
// but the payload is garbage (not valid UTF-8 JSON) -- exercises the
// renderer's un-try/catch'd JSON.parse(event.data) at chatPanel.js:704.
function encodeGarbageFrame(rawStr) {
  const payload = Buffer.from(rawStr, 'utf8');
  const header = Buffer.from([0x81, payload.length]);
  return Buffer.concat([header, payload]);
}

function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  let payload;
  if (masked) {
    const mask = buf.slice(offset, offset + 4);
    offset += 4;
    const data = buf.slice(offset, offset + len);
    payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = data[i] ^ mask[i % 4];
  } else {
    payload = buf.slice(offset, offset + len);
  }
  return { opcode, payload, total: offset + len };
}

// mode controls the server's behavior for the NEXT chat-triggering message:
//   'normal'    - respond with a token + done, like a real cheap local reply
//   'hang'      - accept the socket, never send ANY response to a chat send
//   'malformed' - send a garbage/truncated frame right after the client sends its chat message
//   'badstatus' - reject the HTTP upgrade itself with a non-101 status (simulates backend reachable but erroring at the protocol level)
//   'dropmidstream' - send one token then hard-destroy the TCP socket before 'done'
//   'refuse'    - server not listening at all (handled by simply not starting the server / closing it)
function createFakeBackend({ port = 7432 } = {}) {
  let mode = 'normal';
  let connections = [];
  let chatMessageCount = 0;

  const server = http.createServer((req, res) => {
    // /health used by main/aiBackend.js in packaged builds; harmless to answer here too.
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    if (mode === 'badstatus') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = acceptKey(key);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    connections.push(socket);
    // Electron force-closing the renderer (app.close()) or the OS reaping a
    // killed process resets these raw sockets -- without a listener here
    // that's an unhandled 'error' event, which is fatal to the whole node
    // process (not just this connection). Every mode needs this, not only
    // 'hang': tests routinely app.close() while a connection is still open.
    socket.on('error', () => {});

    if (mode === 'hang') {
      // Accept the connection but never answer anything sent on it.
      socket.on('data', () => {});
      return;
    }

    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const frame = decodeFrame(buffered);
        if (!frame || buffered.length < frame.total) break;
        buffered = buffered.slice(frame.total);
        if (frame.opcode === 0x8) {
          socket.end();
          continue;
        }
        if (frame.opcode !== 0x1) continue; // ignore ping/pong/binary
        let msg;
        try {
          msg = JSON.parse(frame.payload.toString('utf8'));
        } catch {
          continue;
        }
        handleMessage(socket, msg);
      }
    });
  });

  function handleMessage(socket, msg) {
    if (msg.type === 'chat') {
      chatMessageCount += 1;
      if (mode === 'malformed') {
        // Truncated JSON body inside a syntactically valid WS text frame --
        // the exact "backend returns a malformed/truncated response" case.
        socket.write(encodeGarbageFrame('{"type":"token","delta":"Hel'));
        return;
      }
      if (mode === 'dropmidstream') {
        socket.write(encodeFrame(JSON.stringify({ type: 'token', delta: 'partial answer', cumulative_cost: 0.001 })));
        setTimeout(() => socket.destroy(), 150); // hard TCP reset before 'done'/'budget_alert' ever arrives
        return;
      }
      if (mode === 'hang') {
        return; // never respond
      }
      // 'normal' and default: hard-capped budget response, matching the
      // real backend's main.py behavior at budget_remaining_before<=0 --
      // this is literally the "Real budget-cap-reached auto-switch" flow
      // scenarios #541-547 are boundary-testing the network robustness of.
      socket.write(
        encodeFrame(
          JSON.stringify({
            type: 'budget_alert',
            level: 'capped',
            message: `Session budget cap ($${(msg.budget_cap ?? 5).toFixed(2)}) reached — switched to a local model for this request.`,
            cumulative_cost: msg.budget_cap ?? 5,
            budget_cap: msg.budget_cap ?? 5,
          })
        )
      );
      socket.write(encodeFrame(JSON.stringify({ type: 'token', delta: '(local) ok', cumulative_cost: msg.budget_cap ?? 5 })));
      socket.write(
        encodeFrame(
          JSON.stringify({ type: 'done', model: 'qwen2.5-coder:1.5b', tier: 'local', total_cost: msg.budget_cap ?? 5, context_usage: null, user_turn_id: 1 })
        )
      );
    } else if (msg.type === 'get_usage') {
      socket.write(
        encodeFrame(
          JSON.stringify({ type: 'usage_report', cumulative_cost: msg.budget_cap ?? 5, budget_cap: msg.budget_cap ?? 5, lines: [] })
        )
      );
    }
  }

  return {
    // Retries the bind a few times -- a script that crashed mid-scenario
    // (before its own backend.close()) can leave the previous Electron
    // renderer alive for a moment, still hitting this port on its 2s
    // reconnect timer; that shows up as a transient EADDRINUSE/connection
    // race on the very next attempt, not a real "something else owns 7432".
    listen: () =>
      new Promise((resolve, reject) => {
        let attempts = 0;
        const tryListen = () => {
          attempts += 1;
          const onError = (err) => {
            server.removeListener('listening', onListening);
            if (err.code === 'EADDRINUSE' && attempts < 10) {
              setTimeout(tryListen, 400);
            } else {
              reject(err);
            }
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(port, '127.0.0.1');
        };
        tryListen();
      }),
    close: () =>
      new Promise((resolve) => {
        for (const s of connections) { try { s.destroy(); } catch {} }
        connections = [];
        server.close(() => resolve());
      }),
    setMode: (m) => { mode = m; },
    getChatMessageCount: () => chatMessageCount,
    destroyAllSockets: () => { for (const s of connections) { try { s.destroy(); } catch {} } connections = []; },
  };
}

module.exports = { createFakeBackend };
