// Catalase — Electron main process.
// How long Chromium took to hand control to this file (process start -> here).
const mainEnteredMs = Math.round(process.uptime() * 1000);
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { registerTerminalHandlers, killTerminalFor, killAllTerminals } = require('./terminal.js');
const settingsStore = require('./settingsStore.js');
const cliProfiles = require('./cliProfiles.js');
const { registerCliLoginHandlers, killCliLoginsFor, killAllCliLogins, killCliLoginFor } = require('./cliLogin.js');
const preferencesStore = require('./preferencesStore.js');
const workspace = require('./workspace.js');
const gitPanel = require('./gitPanel.js');
const prPanel = require('./prPanel.js');
const { installMenu } = require('./menu.js');
const { registerLspHandlers, stopServersFor, stopAllServers } = require('./lspClient.js');
const { startBundledBackend, stopBundledBackend, resumeAfterAbortedShutdown, retryBackendStart, backendLogPath } = require('./aiBackend.js');
const backendReadiness = require('./backendReadiness.js');
const { appendError, logSessionHeader, logPath } = require('./errorLog.js');
const { createTeardown } = require('./teardown.js');
const { registerWsRelayHandlers, closeWsRelayFor } = require('./wsRelay.js');
const { registerHttpRelayHandlers } = require('./httpRelay.js');
const previewServer = require('./previewServer.js');
const { getBackendToken } = require('./backendToken.js');
const updater = require('./updater.js');
const updateAuth = require('./updateAuth.js');
const pkg = require('../package.json');
console.log(`[startup] main.js entered at ${mainEnteredMs} ms; its modules were loaded by ${Math.round(process.uptime() * 1000)} ms`);

registerTerminalHandlers();
registerCliLoginHandlers();
registerLspHandlers();
registerWsRelayHandlers();
registerHttpRelayHandlers();
previewServer.registerPreviewHandlers();

// Backend readiness (see main/backendReadiness.js for the full RCA).
// PULL + PUSH, both required: reclaimStalePort() can resolve to 'ready'
// before the renderer bundle has even parsed, so a push-only design would
// lose that transition entirely. The renderer subscribes first, then pulls.
ipcMain.handle('backend:getState', () => backendReadiness.getState());
ipcMain.handle('backend:retry', () => retryBackendStart());
ipcMain.handle('backend:logPath', () => backendLogPath());
// The renderer's direct fetch() calls to the backend need the auth token
// too (renderer/public/backend-auth.js attaches it); the preview iframe is
// a different origin and has no access to window.catalase.
ipcMain.handle('backend:getToken', () => getBackendToken());
// Shutting the backend down cleanly is async (it's asked to exit via HTTP so
// it can clean up its own PyInstaller temp dir -- see aiBackend.js), but
// before-quit is synchronous: without preventing the default the app would
// exit immediately and we'd be back to leaving an orphaned server process and
// a stranded ~150MB %TEMP%\_MEI dir behind. So: cancel the first quit, tear
// down, then quit for real. The flag stops the second app.quit() from
// re-entering this handler forever.
// B2 fix (real, 1.0.9): the renderer's on-close VCM snapshot needs to be
// requested WHILE the window is still fully alive, not from beforeunload --
// a 1.0.5/1.0.7 attempt at this waited for the renderer's OWN beforeunload
// handler to fire and signal vcm:snapshot-done, but that's circular:
// Electron only fires beforeunload once the window actually starts closing,
// which here only happens via the SECOND app.quit() below, itself gated
// behind this same wait already resolving. Confirmed via a real timing
// trace against the packaged app: beforeunload fired ~4.6s after app.close()
// was called, long after the grace window below had already timed out --
// so the wait always burned its full duration for nothing, and the backend
// was torn down before the renderer's fire-and-forget snapshot POST had
// anything left to reach. Fixed by actively pushing a "snapshot now" request
// to the renderer here (see 'vcm:take-snapshot-now' below) while the window
// is still untouched, instead of passively waiting on beforeunload.
// B9 fix (1.0.10): 2500ms was sized for a WARM snapshot render, but the
// on-close snapshot is routinely the FIRST one for a project (a session's
// first quit is typically also its first close) -- and the first snapshot
// pays matplotlib's one-time import+backend-init+first-render cost, measured
// 4.5-6.8s on the reporter's machine. The grace window used to appear to
// work anyway purely because aiBackend.js's own separate 3000ms graceful-
// backend-exit wait (stopBundledBackend, see aiBackend.js) ran AFTER this
// one expired and often (not reliably) gave the in-flight write just enough
// extra time to land -- an accidental, unbounded-in-practice safety margin,
// not a real fix. The backend itself now also pre-warms matplotlib at
// startup (vcm_engine.py's warm_up_matplotlib(), called from main.py) so a
// real snapshot request is normally fast regardless -- this constant is
// raised as a genuine safety net for whatever legitimately isn't
// instant (a large real project's repo-map read + PNG render), not to paper
// over the cold-start cost the backend-side fix already eliminates.
const VCM_SNAPSHOT_GRACE_MS = 6000; // bounded so quit never hangs; matches the slow end of measured first-snapshot latency, not the fast warm case
// Tracking whether the signal already arrived -- not just holding a
// callback to fire later -- means a fast reply (e.g. no workspace open,
// which resolves almost instantly) can never race ahead of this promise
// being constructed and get dropped on the floor.
let snapshotAlreadyDone = false;
let snapshotDoneResolve = null;
ipcMain.on('vcm:snapshot-done', () => {
  snapshotAlreadyDone = true;
  if (snapshotDoneResolve) snapshotDoneResolve();
});
function waitForSnapshotOrTimeout() {
  if (snapshotAlreadyDone) return Promise.resolve();
  return new Promise((resolve) => {
    snapshotDoneResolve = resolve;
    setTimeout(resolve, VCM_SNAPSHOT_GRACE_MS);
  });
}

// Everything that must stop before this process exits OR before an update
// installer starts (updater.js calls this through its prepare hook: the
// Windows installer cannot overwrite resources\ai-backend\ai-backend.exe
// while the backend is running). Runs once; later callers share the result.
// recover() undoes it when the installer could not start. Terminals and
// language servers are not restored; they reopen on demand. See teardown.js.
const teardown = createTeardown({
  steps: async ({ isCurrent }) => {
    // Ask the renderer to snapshot right now, while its window is still fully
    // alive and interactive -- not gated behind beforeunload/window-closing at
    // all. If there's no window (never created, or already destroyed), there's
    // nothing to ask and nothing to wait for.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vcm:take-snapshot-now');
    } else {
      snapshotAlreadyDone = true;
    }
    await waitForSnapshotOrTimeout();
    snapshotDoneResolve = null;
    // A recovery that gave up waiting on this teardown has started a new
    // cycle: do not stop what it just started.
    if (!isCurrent()) return;
    updater.stop();
    killAllTerminals();
    killAllCliLogins();
    stopAllServers();
    try {
      await stopBundledBackend({ isCurrent });
    } catch (err) {
      console.error('[ai-backend] shutdown failed:', err.message);
    }
  },
  resume: () => resumeAfterAbortedShutdown(),
  reset: () => {
    snapshotAlreadyDone = false;
    snapshotDoneResolve = null;
  },
});
const performTeardown = () => teardown.perform();
const recoverFromFailedInstall = () => teardown.recover();
// Quit safety nets. Every teardown step is individually bounded, so a quit
// should always finish, but on Ubuntu 26.04 the app was seen staying alive
// after its window closed and the backend had stopped, until Ctrl+C in the
// terminal. Two limits make that impossible whatever the cause:
//   * teardown may take at most QUIT_TEARDOWN_CEILING_MS (the longest honest
//     run is ~12 s: the snapshot grace period plus the backend's stop waits);
//   * once the real quit has begun, the process is forced out after
//     QUIT_FORCE_EXIT_MS if it is still here. Teardown has finished (or hit its
//     ceiling) by then, so nothing is left worth waiting for.
// The force-exit logs which resources were still open, so a stall that does
// happen names its own cause.
const QUIT_TEARDOWN_CEILING_MS = 20000;
const QUIT_FORCE_EXIT_MS = 5000;
let quitCeilingHit = false;
let forceExitArmed = false;
function armForceExit(after) {
  if (forceExitArmed) return;
  forceExitArmed = true;
  setTimeout(() => {
    let open = 'unknown';
    try { open = process.getActiveResourcesInfo().join(', '); } catch { /* older Node */ }
    console.error(`[quit] still running ${QUIT_FORCE_EXIT_MS} ms after ${after}; forcing exit. Open resources: ${open}`);
    app.exit(0);
  }, QUIT_FORCE_EXIT_MS);
}
app.on('will-quit', () => {
  // The quit is real (the installer is taking over), so the updater's
  // "install never started" watchdog must not fire during shutdown.
  updater.markQuitting();
  armForceExit('will-quit');
});
app.on('before-quit', (event) => {
  // A quit is under way either way: with the teardown still running it just
  // finishes first. Marked here so the install watchdog waits it out (bounded
  // by its extensions) instead of reporting a failed install; see updater.js.
  updater.markQuitBegun();
  if (teardown.complete || quitCeilingHit) return;
  event.preventDefault();
  let ceilingTimer;
  const ceiling = new Promise((resolve) => {
    ceilingTimer = setTimeout(() => {
      quitCeilingHit = true;
      console.error(`[quit] teardown still running after ${QUIT_TEARDOWN_CEILING_MS} ms; quitting anyway`);
      resolve();
    }, QUIT_TEARDOWN_CEILING_MS);
  });
  Promise.race([performTeardown(), ceiling]).then(() => {
    clearTimeout(ceilingTimer);
    app.quit();
  });
});

// Pop-out for the in-app Browser preview tab (sandboxed iframe -- no real
// devtools, no extensions) into the user's actual default OS browser.
// http(s)/file only, deliberately not a passthrough for arbitrary schemes
// (electron.shell.openExternal on an unvalidated URL is a known vector for
// e.g. a crafted app:// or custom-protocol handoff).
ipcMain.handle('shell:openExternal', async (_event, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { error: 'Only http(s) URLs can be opened externally.' };
  }
  await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('workspace:openFolder', async () => {
  const root = await workspace.pickWorkspaceFolder();
  if (!root) return null;
  return { root };
});

ipcMain.handle('workspace:readDir', async (_event, { dirPath }) => {
  return workspace.readDirEntries(dirPath);
});

ipcMain.handle('workspace:createFile', async (_event, { dirPath, name }) => {
  return workspace.createFile(dirPath, name);
});

ipcMain.handle('workspace:createFolder', async (_event, { dirPath, name }) => {
  return workspace.createFolder(dirPath, name);
});

ipcMain.handle('workspace:renameEntry', async (_event, { oldPath, newPath }) => {
  return workspace.renameEntry(oldPath, newPath);
});

ipcMain.handle('workspace:deleteEntry', async (_event, { targetPath, isDirectory }) => {
  return workspace.deleteEntry(targetPath, isDirectory);
});

ipcMain.handle('workspace:gitStatus', async () => {
  return workspace.getGitStatus(workspace.getWorkspaceRoot());
});

// Reads the root from workspace.getWorkspaceRoot() server-side rather than
// trusting a renderer-supplied path -- same posture as workspace:gitStatus
// above -- so a compromised/buggy renderer can't write a view-mode file
// into an arbitrary directory.
ipcMain.handle('workspace:getViewMode', async () => {
  return workspace.getViewMode(workspace.getWorkspaceRoot());
});

ipcMain.handle('workspace:setViewMode', async (_event, { mode }) => {
  return workspace.setViewMode(workspace.getWorkspaceRoot(), mode);
});

// Build metadata (+date.sha) written by scripts/write-build-info.js at package
// time. Absent in a dev run, which is fine.
function readBuildInfo() {
  try {
    return JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, 'build-info.json'), 'utf8')).build || null;
  } catch { return null; }
}

ipcMain.handle('app:getInfo', () => {
  // Powers the Settings > About section (version + runtime info + license
  // line). app.getVersion() reads from package.json's "version", which is
  // the same number the installer is built from — one source of truth.
  return {
    version: app.getVersion(),
    // Human-facing release name ("0.0.01-Alpha"). The machine version above
    // must stay strict semver (leading zeros are invalid), so the display
    // label is kept separately in package.json's "releaseLabel".
    label: pkg.releaseLabel || app.getVersion(),
    channel: require('./releaseChannel.js').channelOf(app.getVersion()),
    build: readBuildInfo(),
    electron: process.versions.electron,
    node: process.versions.node,
  };
});

// Auto-updater (see updater.js). The renderer pulls the state on open and is
// pushed every change; install goes through the same teardown as quitting.
ipcMain.handle('updater:getState', () => updater.getState());
ipcMain.handle('updater:check', () => updater.checkForUpdates());
ipcMain.handle('updater:install', () => updater.installUpdate());
// Activation for official updates (main/updateAuth.js).
ipcMain.handle('updateAuth:getStatus', () => updateAuth.getStatus());
ipcMain.handle('updateAuth:activate', () => updateAuth.activate());
ipcMain.handle('updateAuth:cancel', () => updateAuth.cancel());
ipcMain.handle('updateAuth:deactivate', async () => {
  const status = await updateAuth.deactivate();
  updater.checkForUpdates(); // shows the "activate" state straight away
  return status;
});

ipcMain.handle('workspace:pickParentDir', async () => {
  // A separate, model-only dialog (not pickWorkspaceFolder) -- New Project
  // picks a LOCATION to create a new folder inside, not a folder to open
  // directly, so it must not also assign it as the workspace root the way
  // pickWorkspaceFolder does. Electron's dialog module has no first-class
  // "create new folder here" dialog on any platform, so this two-step
  // picker-then-prompt flow (see promptDialog.js on the renderer side for
  // the name-entry step) is the closest available approximation.
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (result.canceled || result.filePaths.length === 0) return null;
  return { parentDir: result.filePaths[0] };
});

ipcMain.handle('workspace:newProject', async (_event, { parentDir, name }) => {
  return workspace.createProject(parentDir, name);
});

ipcMain.handle('workspace:closeFolder', async () => {
  workspace.closeWorkspaceRoot();
  // The built-in preview server serves the open workspace -- with no
  // workspace there is nothing to serve, so stop it rather than leaving a
  // listener up that can only answer 503s (and, worse, would keep serving
  // the CLOSED folder's files if it were left running).
  previewServer.stop();
  // Reuses the exact 'workspace:root-changed' push event already sent for
  // CLI-argument root assignment (see the bottom of this file), rather than
  // inventing a new channel -- fileTree.js's existing onRootChanged listener
  // already knows how to reset the UI to "no folder open" from this event.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('workspace:root-changed', { root: null });
  }
  return { ok: true };
});

function requireWorkspaceRoot() {
  const root = workspace.getWorkspaceRoot();
  if (!root) {
    return { root: null, error: { code: 'NO_WORKSPACE', message: 'No folder is open.', hint: 'Use Open Folder first.' } };
  }
  return { root };
}

ipcMain.handle('git:getChanges', async () => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.getChanges(root);
});

ipcMain.handle('git:getCurrentBranch', async () => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.getCurrentBranch(root);
});

ipcMain.handle('git:listBranches', async () => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.listBranches(root);
});

ipcMain.handle('git:checkoutBranch', async (_event, { branch }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.checkoutBranch(root, branch);
});

ipcMain.handle('git:createBranch', async (_event, { branch }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.createAndCheckoutBranch(root, branch);
});

ipcMain.handle('git:push', async (_event, { remote, branch, setUpstream } = {}) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.push(root, { remote, branch, setUpstream });
});

ipcMain.handle('git:createPullRequest', async (_event, { title, body, baseBranch } = {}) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return prPanel.createPullRequest(root, { title, body, baseBranch });
});

ipcMain.handle('git:stageFile', async (_event, { relPath }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.stageFile(root, relPath);
});

ipcMain.handle('git:stageAll', async () => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.stageAll(root);
});

ipcMain.handle('git:unstageFile', async (_event, { relPath }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.unstageFile(root, relPath);
});

ipcMain.handle('git:discardFile', async (_event, { relPath }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.discardFile(root, relPath);
});

ipcMain.handle('git:getDiff', async (_event, { relPath, staged }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.getDiff(root, relPath, { staged });
});

ipcMain.handle('git:commit', async (_event, { message }) => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.commit(root, message);
});

ipcMain.handle('git:getStagedDiff', async () => {
  const { root, error } = requireWorkspaceRoot();
  if (error) return { error };
  return gitPanel.getStagedDiff(root);
});

ipcMain.handle('preferences:getAll', () => preferencesStore.getAll());

// Renderer errors are shown as a toast, but a toast is gone the moment the
// app closes — which is why the only way to report the Monaco worker bug
// was to screenshot it. These land in a real file the user can read or
// attach to a bug report. Local-only: nothing is uploaded anywhere.
ipcMain.handle('errorLog:append', (_event, entry) => {
  appendError({ ...entry, source: 'renderer' });
  return { ok: true };
});
ipcMain.handle('errorLog:path', () => logPath());
ipcMain.handle('errorLog:read', async () => {
  try {
    return { ok: true, contents: await fs.readFile(logPath(), 'utf-8') };
  } catch (err) {
    // A missing file is the normal case on a healthy install, not a failure.
    if (err.code === 'ENOENT') return { ok: true, contents: '' };
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('preferences:setSection', (_event, { section, values }) => {
  try {
    return { ok: true, result: preferencesStore.setSection(section, values) };
  } catch (err) {
    return { ok: false, error: { code: 'PREFERENCES_ERROR', message: err.message } };
  }
});

ipcMain.handle('settings:listKeys', () => settingsStore.listKeys());

ipcMain.handle('settings:setKey', async (_event, { provider, value, replaceUnreadable }) => {
  try {
    return { ok: true, result: await settingsStore.setKey(provider, value, { replaceUnreadable: replaceUnreadable === true }) };
  } catch (err) {
    const code = err.code === settingsStore.KEYRING_UNAVAILABLE ? err.code : 'KEY_STORE_ERROR';
    return { ok: false, error: { code, message: err.message } };
  }
});

// Multi-account API (v0.0.5-alpha+). Accepts an optional accountId on every
// operation; without one the legacy single-key handlers above still route to
// the provider's first account via settingsStore's shims.
ipcMain.handle('settings:listKeyAccounts', () => settingsStore.listKeyAccounts());

ipcMain.handle('settings:setKeyAccount', async (_event, { provider, id, name, key, replaceUnreadable }) => {
  try {
    return { ok: true, result: await settingsStore.setKeyAccount(provider, { id, name, key }, { replaceUnreadable: replaceUnreadable === true }) };
  } catch (err) {
    const code = err.code === settingsStore.KEYRING_UNAVAILABLE ? err.code : 'KEY_STORE_ERROR';
    return { ok: false, error: { code, message: err.message } };
  }
});

ipcMain.handle('settings:deleteKeyAccount', async (_event, { provider, id }) => {
  try {
    return { ok: true, result: await settingsStore.deleteKeyAccount(provider, id) };
  } catch (err) {
    return { ok: false, error: { code: 'KEY_STORE_ERROR', message: err.message } };
  }
});

ipcMain.handle('settings:renameKeyAccount', async (_event, { provider, id, name }) => {
  try {
    return { ok: true, result: await settingsStore.renameKeyAccount(provider, id, name) };
  } catch (err) {
    return { ok: false, error: { code: 'KEY_STORE_ERROR', message: err.message } };
  }
});

ipcMain.handle('settings:getKeyForRequest', (_event, { provider, accountId }) => {
  // accountId optional — settingsStore falls back to the first account.
  return settingsStore.getKeyAccount(provider, accountId);
});

ipcMain.handle('settings:testKey', async (_event, { provider, accountId, key: inlineKey }) => {
  // inlineKey lets the UI test an unsaved key during add/edit. accountId
  // tests a saved one. Neither provided -> fall back to first account.
  const key = inlineKey || await settingsStore.getKeyAccount(provider, accountId);
  if (!key) {
    return { ok: false, error: { code: 'NO_KEY', message: 'No key stored for this provider.', hint: 'Add a key first, then test it.' } };
  }
  try {
    const res = await fetch('http://127.0.0.1:7432/settings/test-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Catalase-Token': getBackendToken() || '' },
      body: JSON.stringify({ provider, key }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      return { ok: false, error: body.error || { code: 'TEST_FAILED', message: 'Key test failed.' } };
    }
    return { ok: true, model: body.model };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'BACKEND_UNREACHABLE',
        message: 'Could not reach the ai-backend to test this key.',
        hint: 'Make sure the ai-backend process is running on port 7432.',
      },
    };
  }
});

// Live model discovery: asks the ai-backend to list what this saved key can
// actually use, from the provider's own GET /models endpoint. Drives the
// Model dropdown's live rows so the picker tracks what the provider serves
// (e.g. new GLM ids) instead of a hardcoded list frozen at release time.
// Same key-handling posture as settings:testKey above: the raw key is read
// from safeStorage here in the main process and only ever sent to the local
// backend, never back to the renderer.
ipcMain.handle('settings:discoverModels', async (_event, { provider, accountId }) => {
  const key = await settingsStore.getKeyAccount(provider, accountId);
  if (!key) {
    return { ok: false, error: { code: 'NO_KEY', message: 'No key stored for this provider.', hint: 'Add a key first, then test it.' } };
  }
  try {
    const res = await fetch('http://127.0.0.1:7432/providers/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Catalase-Token': getBackendToken() || '' },
      body: JSON.stringify({ provider, key }),
    });
    const body = await res.json();
    if (!res.ok || body.error) {
      return { ok: false, error: body.error || { code: 'DISCOVERY_FAILED', message: 'Model discovery failed.' } };
    }
    return { ok: true, models: body.models || [] };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'BACKEND_UNREACHABLE',
        message: 'Could not reach the ai-backend to discover models.',
        hint: 'Make sure the ai-backend process is running on port 7432.',
      },
    };
  }
});

// ---- CLI coding-plan profiles (v0.0.6-alpha) ----
// Named profiles per CLI provider (claude-code-cli, codex, gemini, etc.).
// Each profile owns a sandboxed HOME dir so the vendor CLI's
// `<cli> login` writes credentials into that sandbox instead of the real
// user HOME — clean account separation without any vendor-side changes.

ipcMain.handle('cliProfiles:listAll', () => {
  try {
    return { ok: true, result: cliProfiles.listAllProfiles() };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

ipcMain.handle('cliProfiles:list', (_event, { providerId }) => {
  try {
    return { ok: true, result: cliProfiles.listProfiles(providerId) };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

ipcMain.handle('cliProfiles:create', (_event, { providerId, name }) => {
  try {
    return { ok: true, result: cliProfiles.createProfile(providerId, name) };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

ipcMain.handle('cliProfiles:rename', (_event, { providerId, profileId, name }) => {
  try {
    return { ok: true, result: cliProfiles.renameProfile(providerId, profileId, name) };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

ipcMain.handle('cliProfiles:delete', (_event, { providerId, profileId }) => {
  try {
    // Kill any sign-in child for this profile first: its HOME points inside
    // the profile dir, and on Windows an open handle in the tree makes the
    // removal fail with EPERM (the live "delete failed: EPERM" report).
    killCliLoginFor(providerId, profileId);
    return { ok: true, result: cliProfiles.deleteProfile(providerId, profileId) };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

ipcMain.handle('cliProfiles:getHomeDir', (_event, { providerId, profileId }) => {
  try {
    return { ok: true, homeDir: cliProfiles.getProfileHomeDir(providerId, profileId) };
  } catch (err) {
    return { ok: false, error: { code: 'CLI_PROFILE_ERROR', message: err.message } };
  }
});

// cliProfiles:launchLogin (0.0.6/0.0.7-alpha: spawned an external OS console
// window and asked the user to paste a code into it) is removed in
// 0.0.8-alpha — replaced by main/cliLogin.js's cliLogin:start/submitCode/
// cancel, which runs the CLI invisibly and collects the one-time code
// through a normal in-app <input> instead of a console window. See
// cliLogin.js's header comment for the full rationale.

let mainWindow = null;

// Compared as filesystem paths, not URL strings, so percent-encoding
// differences between Chromium and Node can't cause a false mismatch.
function isAppIndexUrl(url, indexPath) {
  if (!/^file:/i.test(url)) return false;
  try {
    const target = path.resolve(fileURLToPath(url.split('#')[0].split('?')[0]));
    return process.platform === 'win32'
      ? target.toLowerCase() === path.resolve(indexPath).toLowerCase()
      : target === path.resolve(indexPath);
  } catch {
    return false;
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 680,
    title: 'Catalase',
    // Electron's default window background is WHITE and paints before the
    // page's own CSS does on first show, and can show through at window
    // edges during a resize/repaint — visible as a white band bleeding in
    // near the top of the window, right where #global-toolbar's fixed
    // positioning sits closest to the frame (user screenshot, 2026-09-11:
    // circled a white sliver above/around the toolbar in an otherwise dark
    // app). Matching the dark theme's own --bg (#0d0d0d) means any such gap
    // reads as dark, not a jarring white flash, in every theme this app
    // ships (the other themes' actual intent is closer to this dark
    // default than to Electron's white one regardless).
    backgroundColor: '#0d0d0d',
    icon: app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Electron's default since 20, stated explicitly so it can't silently
      // regress -- preload.js only requires 'electron', which sandboxed
      // preloads allow.
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow = win;

  const indexPath = path.join(__dirname, '..', 'renderer', 'dist', 'index.html');

  // This window carries the preload bridge (terminal, fs, git IPC), so it
  // must only ever show the app's own page. window.open()/target="_blank"
  // (e.g. marketplace "View on HuggingFace" links, or a popup from the
  // Browser tab's iframe) would otherwise create a NEW BrowserWindow that
  // inherits these webPreferences -- preload included -- around arbitrary
  // web content. Hand http(s) to the OS browser instead; deny everything.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  // Same reasoning for top-level navigation away from index.html (a link
  // without target, a drag-dropped URL, location.href = ...). Reloads of
  // the app page itself (Ctrl+R) are still allowed.
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppIndexUrl(url, indexPath)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  win.loadFile(indexPath);

  // Re-send backend state on every load, mirroring how the workspace root is
  // re-pushed on did-finish-load below. Covers Ctrl+R / win.reload(): a fresh
  // page has no memory of transitions that already fired, and without this it
  // would sit behind the startup overlay forever waiting for a 'ready' that
  // already happened. (Same reload hazard wsRelay.js was bitten by.)
  win.webContents.on('did-finish-load', () => backendReadiness.sendCurrentState());
  // Same for the open folder: a reloaded page starts with "No folder open",
  // so push the folder main holds AT THIS LOAD (not the one opened at
  // launch). Registered here, for every window, rather than only when the
  // app started with a folder -- otherwise launching empty, opening a folder
  // and pressing Ctrl+R left the page empty while git and view-mode IPC kept
  // using that folder. Nothing to send when no folder is open: a fresh page
  // already shows that state.
  win.webContents.on('did-finish-load', () => {
    const root = workspace.getWorkspaceRoot();
    if (root) win.webContents.send('workspace:root-changed', { root });
  });

  win.webContents.on('destroyed', () => {
    killTerminalFor(win.webContents.id);
    killCliLoginsFor(win.webContents.id);
    stopServersFor(win.webContents.id);
    closeWsRelayFor(win.webContents.id);
    if (mainWindow === win) mainWindow = null;
  });

  // DIAGNOSTIC (2026-10-13): a renderer crash was reported as a permanently
  // blank window with ZERO trace anywhere -- no error-log entry, nothing.
  // There was no handler for this event at all. Logging the real reason/exit
  // code first; once the cause is identified this becomes a real recovery
  // path (reload or show a visible "renderer crashed" state) rather than
  // just a log line.
  win.webContents.on('render-process-gone', (_event, details) => {
    appendError({
      source: 'main',
      kind: 'RENDERER_PROCESS_GONE',
      message: `reason=${details.reason} exitCode=${details.exitCode}`,
      detail: JSON.stringify(details),
    });
  });
  win.on('unresponsive', () => {
    appendError({ source: 'main', kind: 'RENDERER_UNRESPONSIVE', message: 'window became unresponsive' });
  });
}

installMenu(() => mainWindow);

ipcMain.handle('file:open', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  const filePath = result.filePaths[0];
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return { filePath, content };
  } catch (err) {
    // Surface a structured, actionable error instead of letting the IPC
    // promise reject with a raw Node error object the renderer can't
    // render sensibly (spec UX-09: what went wrong + what to do next).
    return { error: describeFileError(err, filePath) };
  }
});

// Binary read for the built-in doc viewers (PDF/image preview tabs, 1.0.22)
// -- file:openPath above always reads 'utf-8', which corrupts anything
// non-text (a JPEG's raw bytes reinterpreted as UTF-8 both mangles the data
// AND can throw on invalid sequences). Returns base64 + a best-guess MIME
// type from the extension so the renderer can build a data: URI directly;
// no new dependency needed for something this small.
const BINARY_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
ipcMain.handle('file:openBinary', async (_event, { filePath }) => {
  try {
    const buf = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const canonicalPath = await fs.realpath(filePath).catch(() => filePath);
    return {
      filePath: canonicalPath,
      mimeType: BINARY_MIME_BY_EXT[ext] || 'application/octet-stream',
      base64: buf.toString('base64'),
    };
  } catch (err) {
    return { error: describeFileError(err, filePath) };
  }
});

ipcMain.handle('file:openPath', async (_event, { filePath }) => {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    // realpath (not the raw input path) so every caller that ends up
    // opening the SAME real file always gets back the identical string,
    // regardless of what casing/form the request arrived in. Without this,
    // the file tree's original open ("C:\...\main.py") and a path Monaco's
    // go-to-definition later hands back for the identical file
    // ("c:\...\main.py" — Monaco always lowercases the Windows drive
    // letter in its own URIs) looked like two different files to
    // tabs.js's openFiles Map, which is keyed by this exact string.
    // monaco.editor.createModel() then threw "Cannot add model because it
    // already exists!" on Monaco's OWN case-insensitive URI collision —
    // uncaught, silently aborting the rest of openFileAtPath before it
    // could move the cursor, so same-file go-to-definition jumped nowhere.
    // Found via a live go-to-definition repro (2026-09-11).
    const canonicalPath = await fs.realpath(filePath).catch(() => filePath);
    return { filePath: canonicalPath, content };
  } catch (err) {
    return { error: describeFileError(err, filePath) };
  }
});

ipcMain.handle('file:save', async (_event, { filePath, content }) => {
  let targetPath = filePath;
  if (!targetPath) {
    const result = await dialog.showSaveDialog({});
    if (result.canceled || !result.filePath) {
      return { saved: false };
    }
    targetPath = result.filePath;
  }
  try {
    await fs.writeFile(targetPath, content, 'utf-8');
    return { saved: true, filePath: targetPath };
  } catch (err) {
    return { saved: false, error: describeFileError(err, targetPath, { isWrite: true }) };
  }
});

// REAL BUG FOUND & FIXED (2026-09-14, found via the 780-sweep's Cross-
// cutting/paths area, scenario #716 — beyond-OS-max-path-length save): a
// save's ENOENT means the PARENT DIRECTORY doesn't exist (you can't create
// a new file inside a folder that isn't there) — but the shared read/write
// error mapper always said "File not found: ... may have been moved or
// deleted," which is backwards for a save: nothing was ever there to be
// moved or deleted, and the confusing wording was flagged directly by the
// sweep as "failed as expected but error text is unhelpful." isWrite lets
// the two real call shapes (open a file that vanished vs. save into a
// directory that was never there) get their own correct, non-misleading
// wording without duplicating the rest of this mapper.
function describeFileError(err, filePath, { isWrite = false } = {}) {
  if (err.code === 'ENOENT') {
    return isWrite
      ? { code: 'FOLDER_NOT_FOUND', message: `The folder for ${filePath} does not exist.`, hint: 'Choose a location that exists, or create the folder first.' }
      : { code: 'FILE_NOT_FOUND', message: `File not found: ${filePath}`, hint: 'The file may have been moved or deleted.' };
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return { code: 'PERMISSION_DENIED', message: `Permission denied: ${filePath}`, hint: 'Check the file/folder permissions and try again.' };
  }
  if (err.code === 'ENOSPC') {
    return { code: 'DISK_FULL', message: 'Not enough disk space to save this file.', hint: 'Free up space and try again.' };
  }
  return { code: 'UNKNOWN_FILE_ERROR', message: `Could not access ${filePath}: ${err.message}`, hint: 'Check the file path and try again.' };
}


// A workspace path passed as a CLI argument (Catalase.exe <folder>)
// opens without the native folder dialog. This is what automation harnesses
// and "open with" integrations need — driving the Win32 open-folder dialog
// programmatically is unreliable (it's a modal IFileDialog that takes
// foreground focus; UIA/SendKeys approaches misfire into whatever window
// actually has focus). The first argument that exists on disk as a directory
// wins; Electron's own switches (leading "--") and missing paths are skipped.
// Falls back to the last folder opened in a previous session (real,
// repeatedly-reported friction: the app had to be pointed at the same
// folder on every single launch, since currentWorkspaceRoot was only ever
// an in-memory variable with no persistence — see workspace.js's
// rememberLastOpenedRoot/getLastOpenedRoot). A CLI-argument folder always
// wins when both are present — an explicit "open this folder" beats a
// remembered one.
function openWorkspaceFromArgvOrLastSession() {
  const fsSync = require('node:fs');
  const arg = process.argv.slice(1).find(
    (a) => !a.startsWith('--') && (() => { try { return fsSync.statSync(a).isDirectory(); } catch { return false; } })()
  );
  const root = arg || workspace.getLastOpenedRoot();
  if (!root) return;
  const result = workspace.setWorkspaceRoot(root);
  if (!result.ok) {
    appendError({ source: 'main', kind: 'WORKSPACE_ARGV_REJECTED', message: result.error.message });
    return;
  }
  // The renderer may still be loading -- send now in case it has already
  // finished; createWindow()'s did-finish-load handler sends it on the first
  // load and on every reload after it.
  if (mainWindow) mainWindow.webContents.send('workspace:root-changed', { root: workspace.getWorkspaceRoot() });
}

app.whenReady().then(async () => {
  const sinceStart = () => `${Math.round(process.uptime() * 1000)} ms`;
  console.log(`[startup] app ready after ${sinceStart()}`);
  // A slow launch on one Linux desktop was traced to ~43 s between "app ready"
  // and the backend starting, with no code between them that should take that
  // long. If the main process is stuck (a blocking system call, a desktop
  // service that never answers), say so with the time, for the first 3 minutes.
  {
    let last = Date.now();
    const watch = setInterval(() => {
      const now = Date.now();
      const stalled = now - last - 1000;
      last = now;
      if (stalled > 2000) console.log(`[startup] main process was unresponsive for ~${Math.round(stalled)} ms (now ${sinceStart()} after start)`);
      if (process.uptime() > 180) clearInterval(watch);
    }, 1000);
    watch.unref();
  }
  // Stamps app/OS/version context into the log first, so any error
  // recorded afterwards is self-describing when a user sends the file.
  logSessionHeader();

  // Main-process crashes previously vanished with the process. A renderer
  // bug at least produced a visible toast; anything thrown here left no
  // trace at all once the app closed.
  process.on('uncaughtException', (err) => {
    appendError({ source: 'main', kind: 'UNCAUGHT_EXCEPTION', message: err.message, detail: err.stack });
  });
  process.on('unhandledRejection', (reason) => {
    appendError({
      source: 'main',
      kind: 'UNHANDLED_REJECTION',
      message: reason instanceof Error ? reason.message : String(reason),
      detail: reason instanceof Error ? reason.stack : undefined,
    });
  });

  // Started in PARALLEL with window creation, deliberately NOT awaited.
  //
  // This used to `await startBundledBackend()` before createWindow(), so the
  // renderer's first connect attempt would land on an already-healthy
  // backend. The cost of that was invisible while the backend started fast
  // -- but startBundledBackend() waits up to 15s for health, and when the
  // backend is slow (or reclaimStalePort() just killed an orphan and the
  // replacement is still unpacking its PyInstaller bundle), the user stared
  // at NOTHING for the full timeout: no window, no splash, no error, just an
  // app that looked like it failed to launch. Measured live (2026-10-06,
  // packaged 1.0.22 startup trace): 15.16s between "about to call
  // startBundledBackend()" and "createWindow() done" -- the entire
  // waitForHealth budget burned before the window was even created.
  //
  // Awaiting was never actually load-bearing: chatPanel.js has always had a
  // 2s auto-reconnect loop with a real status indicator for exactly this
  // case ("Connection dropped — retrying…"), so a window that opens before
  // the backend is ready self-heals within seconds and SHOWS that it is
  // doing so. An empty screen communicates nothing. Any startup failure is
  // still logged by startBundledBackend() itself; .catch() here keeps an
  // unexpected rejection from becoming a silent unhandled rejection.
  // Must be registered BEFORE startBundledBackend(): that call is not
  // awaited, so its first readiness transition can fire microseconds later --
  // potentially before createWindow() below has even assigned mainWindow.
  // The getter is lazy for exactly that reason, and the renderer's initial
  // backend:getState pull covers anything broadcast before it subscribed.
  backendReadiness.setWindowGetter(() => mainWindow);
  startBundledBackend().catch((err) => {
    appendError({ source: 'main', kind: 'BACKEND_START_FAILED', message: err.message, detail: err.stack });
  });
  console.log(`[startup] creating window at ${sinceStart()}`);
  createWindow();
  console.log(`[startup] window created at ${sinceStart()}`);
  openWorkspaceFromArgvOrLastSession();
  console.log(`[startup] workspace restored at ${sinceStart()}`);
  updateAuth.init({
    onStatus: (s) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updateAuth:status', s); },
    onActivate: () => updater.checkForUpdates(),
  });
  updater.init({
    onState: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updater:state', state);
    },
    prepare: () => performTeardown(),
    recover: () => recoverFromFailedInstall(),
  });
  console.log(`[startup] updater started at ${sinceStart()}`);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}).catch((err) => {
  appendError({ source: 'main', kind: 'WHEN_READY_CHAIN_FAILED', message: err instanceof Error ? err.message : String(err), detail: err instanceof Error ? err.stack : undefined });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
