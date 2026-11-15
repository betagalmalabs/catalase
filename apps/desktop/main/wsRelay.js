// Catalase — main-process WebSocket relay to the ai-backend.
//
// Workaround for a confirmed environment-level bug (2026-10-06): this
// machine's Electron/Chromium WebSocket implementation hangs forever at
// CONNECTING for ANY local WS target, on ANY port, against ANY server
// (verified with a trivial echo server, not just ai-backend) -- while
// fetch() from the exact same renderer, and both Node's and Python's own
// WebSocket clients, connect instantly. Ruled out: corrupted app profile
// (fresh --user-data-dir still hung), stale OS/process state (survived a
// full reboot), Fortinet's NDIS packet filter (unbound, still hung),
// ExpressVPN's service (stopped, still hung), a corrupted Electron binary
// (reinstalled fresh, still hung). The one thing that reliably DOES work on
// this machine is a WebSocket client running in a real Node process -- the
// Electron main process is exactly that (unlike the renderer, which is
// Chromium) -- so the real WS connection lives HERE, in main, using the
// `ws` package, and the renderer talks to it over IPC instead of opening
// its own browser WebSocket at all. This is not a performance or security
// workaround, purely a "the renderer's own WebSocket is broken on this
// install" workaround -- if a future Electron/Chromium update fixes the
// underlying bug, this relay still works (IPC is strictly slower, never
// broken), so there's no urgency to revert it once the root cause is
// eventually found elsewhere.
const { ipcMain } = require('electron');
const WebSocket = require('ws');
const { backendAuthHeaders } = require('./backendToken.js');

const WS_URL = 'ws://127.0.0.1:7432/';

// One real connection per renderer webContents.id -- today there's only
// ever one window/webContents talking to the backend, but keying by id
// instead of a single module-level variable costs nothing and avoids a
// silent cross-window bug if that ever changes.
const sockets = new Map();

function registerWsRelayHandlers() {
  ipcMain.handle('ws-relay:connect', (event) => {
    const webContentsId = event.sender.id;
    const send = (channel, payload) => {
      if (event.sender.isDestroyed()) return; // window closed mid-connection -- nothing to deliver to
      event.sender.send(channel, payload);
    };
    // A reconnect attempt must not silently orphan the previous socket: if
    // chatPanel's retry loop calls connect() while an old socket object is
    // still in the map, replace-and-close it. (The renderer also tears down
    // its own shim listeners per reconnect -- see IpcRelayWebSocket's shared
    // dispatcher comment in chatPanel.js for why that side matters more.)
    const existing = sockets.get(webContentsId);
    if (existing) {
      if (existing.readyState === WebSocket.OPEN) {
        // REAL BUG FOUND via sweep-CrossCutting-net.js's main-process fault
        // injection: "healthy -- nothing to do" is only true from MAIN's
        // point of view. A renderer that reloads (Ctrl+R, or a dev-mode
        // sweep's win.reload()) is a BRAND-NEW page with no memory of the
        // previous open -- returning here without telling it anything left
        // the fresh page's shim waiting for an open event that was never
        // coming, wedging the chat status on "connecting" forever even
        // though the backend was perfectly healthy the whole time. The
        // socket is genuinely reusable (same webContents, same URL), so
        // just re-announce its open state to the caller -- chatPanel's
        // open handler only sets readyState, so a duplicate open is
        // harmless for a same-page reconnect retry too.
        send('ws-relay:event', { type: 'open' });
        return;
      }
      if (existing.readyState === WebSocket.CONNECTING) {
        return; // still handshaking -- its open (or close) will fire and be delivered to this sender
      }
      try { existing.close(); } catch { /* already dead */ }
    }

    const socket = new WebSocket(WS_URL, { headers: backendAuthHeaders() });
    sockets.set(webContentsId, socket);

    // All sockets for a webContents share one ws-relay:event channel, so a
    // replaced socket's late close/error would read as the new connection
    // closing. Only the socket currently in the map may speak. The 'error'
    // listener stays attached either way so a stale socket's error is never
    // unhandled.
    const isCurrent = () => sockets.get(webContentsId) === socket;
    socket.on('open', () => { if (isCurrent()) send('ws-relay:event', { type: 'open' }); });
    socket.on('close', (code, reasonBuf) => { if (isCurrent()) send('ws-relay:event', { type: 'close', code, reason: reasonBuf ? reasonBuf.toString() : '' }); });
    socket.on('error', (err) => { if (isCurrent()) send('ws-relay:event', { type: 'error', message: err.message }); });
    socket.on('message', (data) => { if (isCurrent()) send('ws-relay:event', { type: 'message', data: data.toString() }); });
  });

  ipcMain.handle('ws-relay:send', (event, data) => {
    const socket = sockets.get(event.sender.id);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('ws-relay: socket not open');
    }
    socket.send(data);
  });

  ipcMain.handle('ws-relay:readyState', (event) => {
    const socket = sockets.get(event.sender.id);
    return socket ? socket.readyState : WebSocket.CLOSED;
  });

  ipcMain.handle('ws-relay:close', (event) => {
    const socket = sockets.get(event.sender.id);
    if (socket) socket.close();
  });
}

// Called from main.js on window close/app quit -- a webContents that's
// gone has no renderer left to deliver events to, so its socket must be
// torn down too rather than left running invisibly.
function closeWsRelayFor(webContentsId) {
  const socket = sockets.get(webContentsId);
  if (socket) {
    socket.close();
    sockets.delete(webContentsId);
  }
}

module.exports = { registerWsRelayHandlers, closeWsRelayFor };
