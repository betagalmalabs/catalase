// Catalase — native application menu bar (File/Edit/Selection/View/Go/Run).
// Menu items send an IPC message the renderer listens for and dispatches to
// the same command functions already wired to keyboard shortcuts in
// renderer/src/main.js — one command implementation, two entry points
// (menu click and keybinding), not duplicated logic.
const { Menu, app, shell } = require('electron');

function send(win, channel) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel);
  }
}

function buildMenu(getWindow) {
  const isMac = process.platform === 'darwin';

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New File', accelerator: 'CmdOrCtrl+N', click: () => send(getWindow(), 'menu:newFile') },
        { label: 'Open File...', accelerator: 'CmdOrCtrl+O', click: () => send(getWindow(), 'menu:openFile') },
        { label: 'Open Folder...', click: () => send(getWindow(), 'menu:openFolder') },
        { label: 'New Project...', click: () => send(getWindow(), 'menu:newProject') },
        { label: 'Close Folder', click: () => send(getWindow(), 'menu:closeFolder') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send(getWindow(), 'menu:save') },
        { label: 'Save As...', accelerator: 'CmdOrCtrl+Shift+S', click: () => send(getWindow(), 'menu:saveAs') },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => send(getWindow(), 'menu:closeTab') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { label: 'Find', accelerator: 'CmdOrCtrl+F', click: () => send(getWindow(), 'menu:find') },
        { label: 'Replace', accelerator: 'CmdOrCtrl+H', click: () => send(getWindow(), 'menu:replace') },
      ],
    },
    {
      label: 'Selection',
      submenu: [
        { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => send(getWindow(), 'menu:selectAll') },
        { label: 'Copy Line Down', accelerator: 'Shift+Alt+Down', click: () => send(getWindow(), 'menu:copyLineDown') },
        { label: 'Move Line Up', accelerator: 'Alt+Up', click: () => send(getWindow(), 'menu:moveLineUp') },
        { label: 'Move Line Down', accelerator: 'Alt+Down', click: () => send(getWindow(), 'menu:moveLineDown') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle File Explorer', click: () => send(getWindow(), 'menu:toggleExplorer') },
        { label: 'Toggle Terminal', accelerator: 'CmdOrCtrl+`', click: () => send(getWindow(), 'menu:toggleTerminal') },
        { label: 'Toggle Chat Panel', click: () => send(getWindow(), 'menu:toggleChat') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Go',
      submenu: [
        { label: 'Next Tab', accelerator: 'CmdOrCtrl+Tab', click: () => send(getWindow(), 'menu:nextTab') },
        { label: 'Previous Tab', accelerator: 'CmdOrCtrl+Shift+Tab', click: () => send(getWindow(), 'menu:prevTab') },
        { label: 'Go to Line...', accelerator: 'CmdOrCtrl+G', click: () => send(getWindow(), 'menu:goToLine') },
      ],
    },
    {
      label: 'Run',
      submenu: [
        { label: 'Focus Terminal', click: () => send(getWindow(), 'menu:focusTerminal') },
      ],
    },
    {
      label: 'Marketplace',
      submenu: [
        { label: 'Show Marketplace', click: () => send(getWindow(), 'menu:toggleMarketplace') },
      ],
    },
    {
      label: 'Preferences',
      submenu: [
        // The Settings panel's own keybindings-reference list (and the
        // toolbar button's title="API Keys (Ctrl+Shift+,)" tooltip) both
        // document this shortcut, but no accelerator was ever registered
        // for it -- pressing it did nothing. Found via an exhaustive
        // keyboard-shortcut sweep (2026-09-11).
        { label: 'Settings', accelerator: 'CmdOrCtrl+Shift+,', click: () => send(getWindow(), 'menu:toggleSettings') },
      ],
    },
    {
      label: 'Help',
      submenu: [
        // Opened straight from the main process rather than via an IPC
        // channel: the renderer's menu-IPC allowlist in preload.js silently
        // drops any channel missing from it, and this needs no renderer
        // state anyway.
        { label: 'Documentation', click: () => { shell.openExternal('https://catalase.dev/docs.html').catch(() => {}); } },
        { type: 'separator' },
        { label: 'Check for Updates...', click: () => send(getWindow(), 'menu:checkForUpdates') },
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}

function installMenu(getWindow) {
  Menu.setApplicationMenu(buildMenu(getWindow));
}

module.exports = { installMenu };
