// Real end-to-end test of CatalaseChatViewProvider against a real
// ai-backend WebSocket (must be running on 127.0.0.1:7432, same
// requirement as the desktop app's own smoke test) — no mocking of the
// WebSocket or the WS protocol itself, only the `vscode` module surface
// (which doesn't exist outside the Extension Development Host).
const Module = require('module');
const path = require('path');
const vscodeMock = require('./vscode-mock.js');

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return path.join(__dirname, 'vscode-mock.js');
  return originalResolve.call(this, request, ...args);
};

let passed = 0;
let failed = 0;
function pass(msg) {
  passed++;
  console.log(`[vscode-ext-test] PASS: ${msg}`);
}
function fail(msg) {
  failed++;
  console.error(`[vscode-ext-test] FAIL: ${msg}`);
}

async function main() {
  const { CatalaseChatViewProvider } = require('../dist-test/chatViewProvider.js');

  const provider = new CatalaseChatViewProvider({ fsPath: __dirname });
  provider.resolveWebviewView(vscodeMock.__fakeWebviewView);

  // Wait for the real WebSocket to connect to the real ai-backend.
  let connected = false;
  for (let i = 0; i < 20 && !connected; i++) {
    await new Promise((r) => setTimeout(r, 300));
    connected = vscodeMock.__fakeWebviewView.webview._posted.some(
      (m) => m.type === 'status' && m.text === 'connected'
    );
  }
  if (connected) {
    pass('Extension host connected to the real ai-backend WebSocket');
  } else {
    fail('Extension host never reached "connected" status — is ai-backend running on 127.0.0.1:7432?');
    process.exit(1);
  }

  vscodeMock.__fakeWebviewView.webview._posted = [];
  vscodeMock.__simulateReceive({ type: 'send', text: 'Say OK.' });

  let doneMsg = null;
  for (let i = 0; i < 30 && !doneMsg; i++) {
    await new Promise((r) => setTimeout(r, 500));
    doneMsg = vscodeMock.__fakeWebviewView.webview._posted.find((m) => m.type === 'done');
  }
  const tokenMsgs = vscodeMock.__fakeWebviewView.webview._posted.filter((m) => m.type === 'token');
  if (doneMsg && tokenMsgs.length > 0) {
    pass(`Real chat round trip through the extension host produced ${tokenMsgs.length} token event(s) and a done event (model=${doneMsg.model})`);
  } else {
    fail(`Chat round trip did not complete as expected (tokens=${tokenMsgs.length}, done=${!!doneMsg})`);
  }

  // submitPrefilledMessage (Explain Selection command's entry point) must
  // post a 'prefill' message the webview script picks up and auto-submits.
  vscodeMock.__fakeWebviewView.webview._posted = [];
  provider.submitPrefilledMessage('Explain this code from `foo.py:L1`:\n\n```\nprint(1)\n```');
  const prefillMsg = vscodeMock.__fakeWebviewView.webview._posted.find((m) => m.type === 'prefill');
  if (prefillMsg && prefillMsg.text.includes('foo.py:L1')) {
    pass('submitPrefilledMessage posted a real prefill message with the file:line reference');
  } else {
    fail(`submitPrefilledMessage did not post the expected prefill message (got: ${JSON.stringify(vscodeMock.__fakeWebviewView.webview._posted)})`);
  }

  console.log(`\n[vscode-ext-test] ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('[vscode-ext-test] THREW:', err);
  process.exit(1);
});
