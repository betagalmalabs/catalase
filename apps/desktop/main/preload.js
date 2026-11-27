// Preload script — the only place the renderer gets access to main-process
// capabilities, via contextBridge. Keeps contextIsolation:true / nodeIntegration:false
// intact (never expose ipcRenderer or Node APIs directly to the renderer).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('catalase', {
  onMenuCommand: (callback) => {
    const channels = [
      'menu:newFile', 'menu:openFile', 'menu:openFolder', 'menu:newProject', 'menu:closeFolder', 'menu:save', 'menu:saveAs', 'menu:closeTab',
      'menu:find', 'menu:replace', 'menu:selectAll', 'menu:copyLineDown', 'menu:moveLineUp', 'menu:moveLineDown',
      'menu:toggleExplorer', 'menu:toggleTerminal', 'menu:toggleChat', 'menu:toggleMarketplace', 'menu:toggleSettings',
      'menu:nextTab', 'menu:prevTab', 'menu:goToLine', 'menu:focusTerminal',
      'menu:checkForUpdates',
    ];
    // NOTE: this array is the renderer's entire menu-IPC subscription. A
    // channel that menu.js sends but that is missing here is silently
    // dropped -- the menu item looks fine and does nothing, with no error
    // anywhere. That is exactly how 'menu:toggleMarketplace' stayed dead
    // (sent by menu.js, handled in renderer/src/main.js, never subscribed).
    // When adding a menu item, add its channel here too.
    const listeners = channels.map((channel) => {
      const listener = () => callback(channel);
      ipcRenderer.on(channel, listener);
      return [channel, listener];
    });
    return () => listeners.forEach(([channel, listener]) => ipcRenderer.removeListener(channel, listener));
  },

  getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  openFile: () => ipcRenderer.invoke('file:open'),
  openPath: (filePath) => ipcRenderer.invoke('file:openPath', { filePath }),
  // Binary read for PDF/image preview tabs -- returns { filePath, mimeType,
  // base64 } instead of the utf-8 text openPath() returns.
  openBinary: (filePath) => ipcRenderer.invoke('file:openBinary', { filePath }),
  saveFile: (payload) => ipcRenderer.invoke('file:save', payload),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  workspace: {
    openFolder: () => ipcRenderer.invoke('workspace:openFolder'),
    readDir: (dirPath) => ipcRenderer.invoke('workspace:readDir', { dirPath }),
    gitStatus: () => ipcRenderer.invoke('workspace:gitStatus'),
    createFile: (dirPath, name) => ipcRenderer.invoke('workspace:createFile', { dirPath, name }),
    createFolder: (dirPath, name) => ipcRenderer.invoke('workspace:createFolder', { dirPath, name }),
    renameEntry: (oldPath, newPath) => ipcRenderer.invoke('workspace:renameEntry', { oldPath, newPath }),
    deleteEntry: (targetPath, isDirectory) => ipcRenderer.invoke('workspace:deleteEntry', { targetPath, isDirectory }),
    // Pushed by the main process when the root was set via CLI argument OR
    // when Close Folder fires (payload.root === null in that case).
    onRootChanged: (callback) => ipcRenderer.on('workspace:root-changed', (_e, payload) => callback(payload)),
    pickParentDir: () => ipcRenderer.invoke('workspace:pickParentDir'),
    newProject: (parentDir, name) => ipcRenderer.invoke('workspace:newProject', { parentDir, name }),
    closeFolder: () => ipcRenderer.invoke('workspace:closeFolder'),
    getViewMode: () => ipcRenderer.invoke('workspace:getViewMode'),
    setViewMode: (mode) => ipcRenderer.invoke('workspace:setViewMode', { mode }),
  },

  git: {
    getChanges: () => ipcRenderer.invoke('git:getChanges'),
    getCurrentBranch: () => ipcRenderer.invoke('git:getCurrentBranch'),
    listBranches: () => ipcRenderer.invoke('git:listBranches'),
    checkoutBranch: (branch) => ipcRenderer.invoke('git:checkoutBranch', { branch }),
    createBranch: (branch) => ipcRenderer.invoke('git:createBranch', { branch }),
    push: (opts) => ipcRenderer.invoke('git:push', opts),
    createPullRequest: (opts) => ipcRenderer.invoke('git:createPullRequest', opts),
    stageFile: (relPath) => ipcRenderer.invoke('git:stageFile', { relPath }),
    stageAll: () => ipcRenderer.invoke('git:stageAll'),
    unstageFile: (relPath) => ipcRenderer.invoke('git:unstageFile', { relPath }),
    discardFile: (relPath) => ipcRenderer.invoke('git:discardFile', { relPath }),
    getDiff: (relPath, staged) => ipcRenderer.invoke('git:getDiff', { relPath, staged }),
    getStagedDiff: () => ipcRenderer.invoke('git:getStagedDiff'),
    commit: (message) => ipcRenderer.invoke('git:commit', { message }),
  },

  preferences: {
    getAll: () => ipcRenderer.invoke('preferences:getAll'),
    setSection: (section, values) => ipcRenderer.invoke('preferences:setSection', { section, values }),
  },

  // Auto-updater (main/updater.js). State shape: { status, version, percent,
  // message, checkedAt }; status is one of idle | checking | downloading |
  // downloaded | current | error | unsupported.
  updater: {
    getState: () => ipcRenderer.invoke('updater:getState'),
    check: () => ipcRenderer.invoke('updater:check'),
    install: () => ipcRenderer.invoke('updater:install'),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('updater:state', listener);
      return () => ipcRenderer.removeListener('updater:state', listener);
    },
  },

  // Activation for official updates (main/updateAuth.js). Status: { state: inactive | pending | active | error,
  // email, userCode, message, gated }.
  updateAuth: {
    getStatus: () => ipcRenderer.invoke('updateAuth:getStatus'),
    activate: () => ipcRenderer.invoke('updateAuth:activate'),
    cancel: () => ipcRenderer.invoke('updateAuth:cancel'),
    deactivate: () => ipcRenderer.invoke('updateAuth:deactivate'),
    onStatus: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('updateAuth:status', listener);
      return () => ipcRenderer.removeListener('updateAuth:status', listener);
    },
  },

  errorLog: {
    append: (entry) => ipcRenderer.invoke('errorLog:append', entry),
    path: () => ipcRenderer.invoke('errorLog:path'),
    read: () => ipcRenderer.invoke('errorLog:read'),
  },

  settings: {
    listKeys: () => ipcRenderer.invoke('settings:listKeys'),
    // replaceUnreadable: only after the user chose "Replace saved keys" for
    // a key file whose keyring is unavailable (error code KEYRING_UNAVAILABLE).
    setKey: (provider, value, { replaceUnreadable = false } = {}) => ipcRenderer.invoke('settings:setKey', { provider, value, replaceUnreadable }),
    // testKey accepts an optional accountId (saved-account path) OR an inline
    // key (unsaved-add/edit path). Either, or neither.
    testKey: (provider, opts = {}) => ipcRenderer.invoke('settings:testKey', { provider, ...opts }),
    // discoverModels lists a saved key's live models from the provider's own
    // /models endpoint (backend /providers/models). accountId optional —
    // falls back to the first account. The raw key never reaches the
    // renderer: main.js reads it from safeStorage and posts it to the
    // backend itself, so this returns model ids only.
    discoverModels: (provider, opts = {}) => ipcRenderer.invoke('settings:discoverModels', { provider, ...opts }),
    // Returns the raw stored key so the renderer can attach it to a single
    // outgoing chat request to the ai-backend. Never logged, never rendered
    // — settings:listKeys / listKeyAccounts are the only channels that return
    // masked display values for the Settings UI.
    getKeyForRequest: (provider, accountId) => ipcRenderer.invoke('settings:getKeyForRequest', { provider, accountId }),

    // ---- Multi-account API (v0.0.5-alpha+) ----
    listKeyAccounts: () => ipcRenderer.invoke('settings:listKeyAccounts'),
    // id omitted -> create a new account; otherwise update the one with that id.
    setKeyAccount: (provider, { id, name, key, replaceUnreadable = false } = {}) =>
      ipcRenderer.invoke('settings:setKeyAccount', { provider, id, name, key, replaceUnreadable }),
    deleteKeyAccount: (provider, id) => ipcRenderer.invoke('settings:deleteKeyAccount', { provider, id }),
    renameKeyAccount: (provider, id, name) => ipcRenderer.invoke('settings:renameKeyAccount', { provider, id, name }),
  },

  // CLI coding-plan profiles (v0.0.6-alpha+). Each provider can hold N
  // named profiles, each with its own sandboxed HOME dir. See
  // main/cliProfiles.js for the storage layout; see the Settings panel
  // for the + Add / Rename / Delete / Login UI.
  cliProfiles: {
    listAll: () => ipcRenderer.invoke('cliProfiles:listAll'),
    list: (providerId) => ipcRenderer.invoke('cliProfiles:list', { providerId }),
    create: (providerId, name) => ipcRenderer.invoke('cliProfiles:create', { providerId, name }),
    rename: (providerId, profileId, name) => ipcRenderer.invoke('cliProfiles:rename', { providerId, profileId, name }),
    delete: (providerId, profileId) => ipcRenderer.invoke('cliProfiles:delete', { providerId, profileId }),
    getHomeDir: (providerId, profileId) => ipcRenderer.invoke('cliProfiles:getHomeDir', { providerId, profileId }),
  },

  // CLI account sign-in (v0.0.8-alpha). Runs the vendor's login command
  // (e.g. "claude auth login") invisibly with the profile's sandboxed HOME,
  // auto-opens the OAuth URL it prints, and collects the one-time
  // authorization code through a normal in-app input instead of a console
  // window (see main/cliLogin.js for the full rationale). Events fire in
  // order: onUrl (browser opened) -> onAwaitingCode (show the code input,
  // if the CLI needs one) -> onResult (done, ok or failed). onOutput fires
  // for every raw chunk, useful for a debug/advanced log view.
  cliLogin: {
    start: (providerId, profileId, loginCommand) =>
      ipcRenderer.invoke('cliLogin:start', { providerId, profileId, loginCommand }),
    submitCode: (providerId, profileId, code) =>
      ipcRenderer.invoke('cliLogin:submitCode', { providerId, profileId, code }),
    cancel: (providerId, profileId) => ipcRenderer.invoke('cliLogin:cancel', { providerId, profileId }),
    onOutput: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('cliLogin:output', listener);
      return () => ipcRenderer.removeListener('cliLogin:output', listener);
    },
    onUrl: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('cliLogin:url', listener);
      return () => ipcRenderer.removeListener('cliLogin:url', listener);
    },
    onAwaitingCode: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('cliLogin:awaitingCode', listener);
      return () => ipcRenderer.removeListener('cliLogin:awaitingCode', listener);
    },
    onResult: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('cliLogin:result', listener);
      return () => ipcRenderer.removeListener('cliLogin:result', listener);
    },
  },

  // Backend readiness -- the shared "is the AI backend usable yet?" state the
  // renderer previously had no way to ask about (see main/backendReadiness.js).
  // Subscribe FIRST, then call getState(): a transition landing between the
  // two would otherwise be lost, and reclaimStalePort() can reach 'ready'
  // before the renderer bundle has finished parsing.
  backend: {
    getState: () => ipcRenderer.invoke('backend:getState'),
    onStateChanged: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('backend:state-changed', listener);
      return () => ipcRenderer.removeListener('backend:state-changed', listener);
    },
    retry: () => ipcRenderer.invoke('backend:retry'),
    logPath: () => ipcRenderer.invoke('backend:logPath'),
    getToken: () => ipcRenderer.invoke('backend:getToken'),
  },

  lsp: {
    start: (language, workspaceRoot) => ipcRenderer.invoke('lsp:start', { language, workspaceRoot }),
    stop: (serverId) => ipcRenderer.invoke('lsp:stop', { serverId }),
    send: (serverId, message) => ipcRenderer.send('lsp:toServer', { serverId, message }),
    onMessage: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('lsp:fromServer', listener);
      return () => ipcRenderer.removeListener('lsp:fromServer', listener);
    },
    onServerExit: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('lsp:serverExit', listener);
      return () => ipcRenderer.removeListener('lsp:serverExit', listener);
    },
  },

  terminal: {
    create: (size) => ipcRenderer.invoke('terminal:create', size),
    write: (data) => ipcRenderer.send('terminal:write', data),
    resize: (size) => ipcRenderer.send('terminal:resize', size),
    onData: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('terminal:data', listener);
      return () => ipcRenderer.removeListener('terminal:data', listener);
    },
    onExit: (callback) => {
      const listener = (_event, code) => callback(code);
      ipcRenderer.on('terminal:exit', listener);
      return () => ipcRenderer.removeListener('terminal:exit', listener);
    },
    onPromptDetected: (callback) => {
      const listener = (_event, match) => callback(match);
      ipcRenderer.on('terminal:promptDetected', listener);
      return () => ipcRenderer.removeListener('terminal:promptDetected', listener);
    },
    onPromptResolved: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('terminal:promptResolved', listener);
      return () => ipcRenderer.removeListener('terminal:promptResolved', listener);
    },
  },

  vcm: {
    // Tells the main process the on-close snapshot POST (see vcmClient.js)
    // has settled -- succeeded or failed, either way -- so before-quit's
    // grace window (main.js) can stop waiting and proceed with teardown
    // immediately instead of sitting out its full timeout (bug B2 fix).
    snapshotDone: () => ipcRenderer.send('vcm:snapshot-done'),
    // Pushed by main.js's before-quit handler while the window is still
    // fully alive, asking the renderer to take the on-close snapshot right
    // now -- not gated behind beforeunload/window-closing at all (bug B2
    // real fix, 1.0.9: beforeunload fires far too late in this app's quit
    // sequence to be a usable trigger for this).
    onTakeSnapshotNow: (callback) => ipcRenderer.on('vcm:take-snapshot-now', () => callback()),
  },

  // Chat WebSocket relay (1.0.22 workaround): this machine's Electron/
  // Chromium WebSocket hangs forever on any local connection regardless of
  // target server, port, profile, or network config (see wsRelay.js's own
  // header comment for the full RCA) -- the real connection lives in the
  // main process (a real Node process, confirmed working) via the `ws`
  // package, relayed here over IPC instead of the renderer opening its own
  // browser WebSocket at all. chatPanel.js wraps this in a small shim
  // (IpcRelayWebSocket) that presents the same addEventListener/send/
  // readyState surface a real WebSocket has, so the rest of that file's
  // logic is unchanged.
  wsRelay: {
    connect: () => ipcRenderer.invoke('ws-relay:connect'),
    send: (data) => ipcRenderer.invoke('ws-relay:send', data),
    close: () => ipcRenderer.invoke('ws-relay:close'),
    getReadyState: () => ipcRenderer.invoke('ws-relay:readyState'),
    onEvent: (callback) => {
      const listener = (_e, payload) => callback(payload);
      ipcRenderer.on('ws-relay:event', listener);
      return () => ipcRenderer.removeListener('ws-relay:event', listener);
    },
  },

  // HTTP relay (1.0.22 workaround, same RCA as wsRelay above): a renderer
  // fetch() to the backend can also hang indefinitely under concurrent
  // startup load on this machine's broken Chromium networking -- routes
  // the request through the main process's real Node http client instead.
  // Returns { ok, status, json, text } | { ok: false, error } -- see
  // httpRelay.js's own doc comment for the exact shape.
  httpRelay: {
    request: (path, opts) => ipcRenderer.invoke('http-relay:request', { path, ...opts }),
  },

  // Built-in preview server (main/previewServer.js): serves the open
  // workspace over http://127.0.0.1:<ephemeral port> so the renderer's
  // preview tab can render project HTML with working relative assets.
  // start(root) re-binds per folder-open; info() returns { port, root } or
  // null when no server is running (no workspace open).
  preview: {
    // Takes no argument: main serves its own open workspace folder.
    start: () => ipcRenderer.invoke('preview:start'),
    stop: () => ipcRenderer.invoke('preview:stop'),
    info: () => ipcRenderer.invoke('preview:info'),
  },
});
