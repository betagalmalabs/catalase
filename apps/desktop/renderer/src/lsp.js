// Catalase — minimal LSP client (renderer side). Talks JSON-RPC 2.0 to a
// real language server process (spawned by main/lspClient.js) over the IPC
// bridge in preload.js, and registers Monaco providers that translate
// Monaco's editor API calls into LSP requests. Not monaco-languageclient —
// see main/lspClient.js's header comment for why (that package's current
// version requires swapping out the monaco-editor package this app already
// uses everywhere).

const LANGUAGE_BY_EXTENSION = {
  '.py': 'python',
};

export function detectLspLanguage(filePath) {
  const dot = filePath.lastIndexOf('.');
  const ext = dot >= 0 ? filePath.slice(dot) : '';
  return LANGUAGE_BY_EXTENSION[ext] || null;
}

function toUri(filePath) {
  // file:// URIs need forward slashes and a leading slash before the drive
  // letter on Windows (file:///C:/path), matching LSP's own convention.
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

// Inverse of toUri — go-to-definition's response gives back a uri, and the
// target might be a DIFFERENT file than the one currently open (jumping
// into a library or another module), so it has to become a real path
// window.__catalaseOpenFileAtPath can open, not just an in-editor position.
function fromUri(uri) {
  const stripped = uri.replace(/^file:\/\//, '');
  // On Windows this leaves "/C:/path/to/file" -- drop the leading slash
  // before the drive letter; on POSIX toUri never added one, so
  // "/home/user/file" is already correct as-is.
  return /^\/[A-Za-z]:/.test(stripped) ? stripped.slice(1).replace(/\//g, '\\') : stripped;
}

const LSP_SEVERITY_TO_MONACO = { 1: 8, 2: 4, 3: 2, 4: 1 }; // Error/Warning/Info/Hint -> monaco.MarkerSeverity

export function createLspManager({ monaco }) {
  // language -> { serverId, nextId, pending: Map<id, {resolve,reject}>, openDocs: Set<uri>, disposeMessageListener }
  const servers = new Map();
  let providersRegistered = new Set();

  function send(serverState, message) {
    window.catalase.lsp.send(serverState.serverId, message);
  }

  function request(serverState, method, params) {
    return new Promise((resolve, reject) => {
      const id = serverState.nextId++;
      serverState.pending.set(id, { resolve, reject });
      send(serverState, { jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(serverState, method, params) {
    send(serverState, { jsonrpc: '2.0', method, params });
  }

  async function ensureServer(language, workspaceRoot) {
    const existing = servers.get(language);
    if (existing) return existing;

    const startResult = await window.catalase.lsp.start(language, workspaceRoot);
    if (startResult.error) {
      console.warn('[lsp] failed to start server:', startResult.error);
      return null;
    }

    const serverState = {
      serverId: startResult.serverId,
      nextId: 1,
      pending: new Map(),
      openDocs: new Set(),
      initialized: null,
    };
    servers.set(language, serverState);

    window.catalase.lsp.onMessage(({ serverId, message }) => {
      if (serverId !== serverState.serverId) return;
      handleMessage(serverState, message);
    });

    serverState.initialized = request(serverState, 'initialize', {
      processId: null,
      rootUri: toUri(workspaceRoot),
      capabilities: {
        textDocument: {
          hover: { contentFormat: ['plaintext', 'markdown'] },
          completion: { completionItem: { snippetSupport: false } },
          publishDiagnostics: {},
        },
      },
    }).then(() => {
      notify(serverState, 'initialized', {});
    });

    registerProvidersOnce(language);
    return serverState;
  }

  function handleMessage(serverState, message) {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = serverState.pending.get(message.id);
      if (!pending) return;
      serverState.pending.delete(message.id);
      if (message.error) pending.reject(message.error);
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      applyDiagnostics(message.params);
    }
    // Server->client requests (e.g. workspace/configuration) aren't answered
    // yet — pyright tolerates an unanswered request for basic diagnostics/
    // hover/completion to work, so this is a deliberate MVP gap, not a bug.
  }

  function applyDiagnostics({ uri, diagnostics }) {
    // Match by monaco.Uri.file()'s own toString() output — tabs.js creates
    // models via monaco.editor.createModel(content, language) without an
    // explicit URI (defaults to an inmemory:// scheme), so LSP-tracked
    // documents need their model created/looked-up via monaco.Uri.file()
    // consistently (see registerModelForLsp below) for this match to work.
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === uri);
    if (!model) return;
    const markers = diagnostics.map((d) => ({
      severity: LSP_SEVERITY_TO_MONACO[d.severity] || 4,
      startLineNumber: d.range.start.line + 1,
      startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1,
      endColumn: d.range.end.character + 1,
      message: d.message,
      source: d.source || 'pyright',
    }));
    monaco.editor.setModelMarkers(model, 'catalase-lsp', markers);
  }

  function registerProvidersOnce(language) {
    if (providersRegistered.has(language)) return;
    providersRegistered.add(language);

    monaco.languages.registerHoverProvider(language, {
      provideHover: async (model, position) => {
        const serverState = servers.get(language);
        if (!serverState) return null;
        try {
          const result = await request(serverState, 'textDocument/hover', {
            textDocument: { uri: toUri(model.uri.path) },
            position: { line: position.lineNumber - 1, character: position.column - 1 },
          });
          if (!result || !result.contents) return null;
          const contentsText = typeof result.contents === 'string'
            ? result.contents
            : result.contents.value || (Array.isArray(result.contents) ? result.contents.map((c) => c.value || c).join('\n') : '');
          if (!contentsText) return null;
          return { contents: [{ value: contentsText }] };
        } catch {
          return null;
        }
      },
    });

    // Go-to-definition — completes the LSP feature trio (diagnostics/hover
    // were already implemented; this was the one genuinely unbuilt piece,
    // confirmed via grep during a testing pass, 2026-09-11). Mirrors the
    // hover provider immediately above: same request shape, same
    // try/empty-on-failure posture.
    monaco.languages.registerDefinitionProvider(language, {
      provideDefinition: async (model, position) => {
        const serverState = servers.get(language);
        if (!serverState) return null;
        try {
          const result = await request(serverState, 'textDocument/definition', {
            textDocument: { uri: toUri(model.uri.path) },
            position: { line: position.lineNumber - 1, character: position.column - 1 },
          });
          // Spec allows Location | Location[] | LocationLink[] | null —
          // normalize to a flat array of {uri, range} so every shape a
          // real server sends (pyright uses plain Location[]) is handled
          // the same way.
          const locations = !result ? [] : Array.isArray(result) ? result : [result];
          return locations.map((loc) => {
            const range = loc.range || loc.targetRange;
            const uri = loc.uri || loc.targetUri;
            return {
              uri: monaco.Uri.parse(uri),
              range: {
                startLineNumber: range.start.line + 1,
                startColumn: range.start.character + 1,
                endLineNumber: range.end.line + 1,
                endColumn: range.end.character + 1,
              },
            };
          });
        } catch {
          return null;
        }
      },
    });

    monaco.languages.registerCompletionItemProvider(language, {
      triggerCharacters: ['.'],
      provideCompletionItems: async (model, position) => {
        const serverState = servers.get(language);
        if (!serverState) return { suggestions: [] };
        try {
          const result = await request(serverState, 'textDocument/completion', {
            textDocument: { uri: toUri(model.uri.path) },
            position: { line: position.lineNumber - 1, character: position.column - 1 },
          });
          const items = Array.isArray(result) ? result : result?.items || [];
          const word = model.getWordUntilPosition(position);
          const range = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: word.startColumn,
            endColumn: word.endColumn,
          };
          return {
            suggestions: items.map((item) => ({
              label: item.label,
              kind: monaco.languages.CompletionItemKind.Text,
              insertText: item.insertText || item.label,
              range,
            })),
          };
        } catch {
          return { suggestions: [] };
        }
      },
    });
  }

  async function notifyDocOpened(filePath, content, language, workspaceRoot) {
    const serverState = await ensureServer(language, workspaceRoot);
    if (!serverState) return;
    await serverState.initialized;
    const uri = toUri(filePath);
    if (serverState.openDocs.has(uri)) return;
    serverState.openDocs.add(uri);
    notify(serverState, 'textDocument/didOpen', {
      textDocument: { uri, languageId: language, version: 1, text: content },
    });
  }

  async function notifyDocChanged(filePath, content, language) {
    const serverState = servers.get(language);
    if (!serverState) return;
    await serverState.initialized;
    const uri = toUri(filePath);
    if (!serverState.openDocs.has(uri)) return;
    notify(serverState, 'textDocument/didChange', {
      textDocument: { uri, version: Date.now() },
      contentChanges: [{ text: content }],
    });
  }

  return { ensureServer, notifyDocOpened, notifyDocChanged };
}
