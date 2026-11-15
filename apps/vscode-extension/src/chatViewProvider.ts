// Catalase VS Code extension — chat webview provider.
//
// Architecture: the WebSocket connection to ai-backend lives in the
// extension host (plain Node `ws`-less native WebSocket via Node 18+'s
// global fetch/WebSocket, same as the desktop renderer's browser
// WebSocket), NOT inside the webview. VS Code webviews run under a strict
// CSP that makes a raw `ws://` connection unreliable/blocked depending on
// the user's settings, and every other extension that talks to a backend
// service (e.g. language servers) keeps the actual socket in the
// extension host for the same reason. The webview only renders DOM and
// posts/receives structured messages — same separation of concerns as
// Electron's main/renderer split in the desktop app.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

// The ai-backend rejects connections without its per-run auth token (see
// packages/ai-backend/backend_auth.py). It writes the token to this
// user-private file at startup. Node's global WebSocket can't set headers on
// the upgrade request, so the token goes in a "catalase-token.<token>"
// subprotocol (not the URL: the backend's access log prints query strings).
const BACKEND_TOKEN_FILE = path.join(os.homedir(), '.catalase', 'backend-token');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Subprotocols to open the backend socket with. The token is only ever sent
// to a loopback host: catalase.backendUrl can be changed by settings, and a
// token sent anywhere else would let that host's web pages drive the user's
// local backend.
function backendTokenProtocols(wsUrl: string): string[] {
  let host: string;
  try {
    host = new URL(wsUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!LOOPBACK_HOSTS.has(host)) return [];
  try {
    const token = fs.readFileSync(BACKEND_TOKEN_FILE, 'utf-8').trim();
    return token ? [`catalase-token.${token}`] : [];
  } catch {
    return []; // backend not started yet -- the connect fails and the reconnect loop re-reads the file
  }
}

interface OutboundToWebview {
  type: 'token' | 'done' | 'error' | 'status' | 'userMessage';
  [key: string]: unknown;
}

export class CatalaseChatViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private ws?: WebSocket;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  // "Explain Selection" can fire before the sidebar view has ever been
  // opened (view resolution is lazy — VS Code only calls
  // resolveWebviewView once the user reveals it). Without a queue, the
  // postMessage in submitPrefilledMessage would silently no-op against an
  // undefined `this.view`, losing the prompt. Held here until
  // resolveWebviewView actually runs, then flushed.
  private pendingPrefill?: string;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg.type === 'send') {
        this.sendChatMessage(msg.text, msg.model);
      }
    });

    this.connect();

    webviewView.onDidDispose(() => {
      this.ws?.close();
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    });

    if (this.pendingPrefill) {
      const text = this.pendingPrefill;
      this.pendingPrefill = undefined;
      this.view.webview.postMessage({ type: 'prefill', text });
    }
  }

  submitPrefilledMessage(text: string): void {
    // Used by the "Explain Selection" command — posts into the webview as
    // if the user had typed and submitted it themselves, same pattern as
    // the desktop app's submitPrefilledMessage/requestSubmit approach, so
    // the webview's own send logic (model selection, etc.) still applies.
    // If the view hasn't been resolved yet (sidebar never opened this
    // session), queue it — resolveWebviewView flushes pendingPrefill once
    // the webview actually exists, instead of silently dropping it.
    if (this.view) {
      this.view.webview.postMessage({ type: 'prefill', text });
    } else {
      this.pendingPrefill = text;
    }
  }

  private config() {
    const cfg = vscode.workspace.getConfiguration('catalase');
    return {
      wsUrl: cfg.get<string>('backendUrl', 'ws://127.0.0.1:7432/'),
      defaultModel: cfg.get<string>('defaultModel', 'qwen2.5-coder:1.5b'),
    };
  }

  private connect(): void {
    const { wsUrl } = this.config();
    this.postToWebview({ type: 'status', text: 'connecting…' });
    try {
      this.ws = new WebSocket(wsUrl, backendTokenProtocols(wsUrl));
    } catch (err) {
      this.postToWebview({ type: 'status', text: `connection failed: ${(err as Error).message}` });
      this.scheduleReconnect();
      return;
    }

    this.ws.addEventListener('open', () => {
      this.postToWebview({ type: 'status', text: 'connected' });
    });

    this.ws.addEventListener('close', () => {
      this.postToWebview({ type: 'status', text: 'disconnected — retrying in 2s…' });
      this.scheduleReconnect();
    });

    this.ws.addEventListener('error', () => {
      this.postToWebview({ type: 'status', text: 'connection error — is ai-backend running?' });
    });

    this.ws.addEventListener('message', (event) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(event.data as string);
      } catch {
        return;
      }
      // Pass through the same message shape as main.py's WS protocol —
      // the webview's own script.js does the token/done/error rendering,
      // matching chatPanel.js's role in the desktop app.
      this.postToWebview(data as unknown as OutboundToWebview);
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, 2000);
  }

  private sendChatMessage(text: string, modelOverride?: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.postToWebview({ type: 'error', code: 'NOT_CONNECTED', message: 'Not connected to ai-backend.', hint: 'Start ai-backend (packages/ai-backend) and check the catalase.backendUrl setting.' });
      return;
    }
    const { defaultModel } = this.config();
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.ws.send(
      JSON.stringify({
        type: 'chat',
        message: text,
        model: modelOverride || defaultModel,
        root: workspaceRoot,
        session_id: 'vscode-extension', // single fixed session per VS Code window — no multi-tab session concept here, unlike the desktop app's per-workspace persisted id
      })
    );
  }

  private postToWebview(msg: OutboundToWebview): void {
    this.view?.webview.postMessage(msg);
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = String(Math.random()).slice(2);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; display: flex; flex-direction: column; height: 100vh; }
    #messages { flex: 1; overflow-y: auto; padding: 8px; }
    .bubble { margin: 6px 0; padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
    .user { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .assistant { background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-widget-border); }
    #status { padding: 4px 8px; font-size: 11px; color: var(--vscode-descriptionForeground); border-top: 1px solid var(--vscode-widget-border); }
    #form { display: flex; padding: 8px; gap: 6px; border-top: 1px solid var(--vscode-widget-border); }
    #input { flex: 1; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; border-radius: 4px; resize: none; font-family: inherit; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; }
  </style>
</head>
<body>
  <div id="messages"></div>
  <div id="status">connecting…</div>
  <form id="form">
    <textarea id="input" rows="1" placeholder="Ask Catalase…"></textarea>
    <button type="submit">Send</button>
  </form>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const messagesEl = document.getElementById('messages');
    const statusEl = document.getElementById('status');
    const formEl = document.getElementById('form');
    const inputEl = document.getElementById('input');
    let currentAssistantBubble = null;

    function appendUser(text) {
      const b = document.createElement('div');
      b.className = 'bubble user';
      b.textContent = text;
      messagesEl.appendChild(b);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    function startAssistant() {
      const b = document.createElement('div');
      b.className = 'bubble assistant';
      messagesEl.appendChild(b);
      currentAssistantBubble = b;
      return b;
    }
    function appendDelta(delta) {
      if (!currentAssistantBubble) startAssistant();
      currentAssistantBubble.textContent += delta;
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    formEl.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = inputEl.value.trim();
      if (!text) return;
      appendUser(text);
      startAssistant();
      statusEl.textContent = 'waiting for response…';
      vscodeApi.postMessage({ type: 'send', text });
      inputEl.value = '';
    });

    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        formEl.requestSubmit();
      }
    });

    window.addEventListener('message', (event) => {
      const data = event.data;
      if (data.type === 'status') {
        statusEl.textContent = data.text;
      } else if (data.type === 'token') {
        appendDelta(data.delta);
      } else if (data.type === 'done') {
        statusEl.textContent = 'done — model=' + data.model;
        currentAssistantBubble = null;
      } else if (data.type === 'error') {
        appendDelta('\\n[' + (data.code || 'error') + '] ' + data.message + (data.hint ? '\\n' + data.hint : ''));
        currentAssistantBubble = null;
      } else if (data.type === 'prefill') {
        inputEl.value = data.text;
        formEl.requestSubmit();
      }
    });
  </script>
</body>
</html>`;
  }
}
