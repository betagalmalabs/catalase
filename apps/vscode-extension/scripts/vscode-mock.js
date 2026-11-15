// Minimal fake of the `vscode` module surface CatalaseChatViewProvider
// actually touches — just enough to load and exercise the real
// extension code outside the VS Code Extension Development Host, which
// this environment can't launch. Not a general-purpose vscode mock; add
// to it only as chatViewProvider.ts grows to use more of the API.
const listeners = { didReceiveMessage: [], didDispose: [] };

const fakeWebview = {
  options: {},
  html: '',
  cspSource: 'vscode-webview://fake',
  postMessage(msg) {
    fakeWebview._posted.push(msg);
    return Promise.resolve(true);
  },
  onDidReceiveMessage(cb) {
    listeners.didReceiveMessage.push(cb);
  },
  _posted: [],
};

const fakeWebviewView = {
  webview: fakeWebview,
  onDidDispose(cb) {
    listeners.didDispose.push(cb);
  },
};

module.exports = {
  window: {
    showInformationMessage: () => {},
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => module.exports.__config[key] ?? fallback,
    }),
    workspaceFolders: undefined,
  },
  commands: {
    executeCommand: () => {},
    registerCommand: () => ({ dispose: () => {} }),
  },
  __config: {},
  __fakeWebviewView: fakeWebviewView,
  __simulateReceive: (msg) => listeners.didReceiveMessage.forEach((cb) => cb(msg)),
};
