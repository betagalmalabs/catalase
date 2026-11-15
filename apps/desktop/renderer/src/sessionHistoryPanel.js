// Catalase — Session history browser (Claude Code VS Code extension parity
// gap: "Session history" button -> search/browse/rename/archive past
// conversations). Catalase previously had exactly one implicit session per
// workspace with no way to see, switch between, or manage past ones beyond
// a single "resume last session" banner shown once at startup.
//
// Modeled on marketplacePanel.js's overlay pattern (hidden panel + toggle),
// but drives requests over the chat panel's existing WebSocket connection
// (via chatPanelHandle.sendWsRequest) rather than opening a second one —
// list/create/rename/archive are simple one-shot round trips the same
// connection already supports.

import { showPromptDialog } from './promptDialog.js';

export function createSessionHistoryPanel(container, { getWorkspaceRoot, chatPanelHandle }) {
  container.innerHTML = `
    <div class="session-history-panel" id="session-history-panel" hidden>
      <div class="settings-header">
        <span>Conversations</span>
        <button type="button" id="session-history-close">×</button>
      </div>
      <div class="settings-body" id="session-history-body">
        <div class="settings-row">
          <input type="text" id="session-history-search" placeholder="Search conversations…" />
          <button type="button" id="session-history-new-btn">+ New conversation</button>
        </div>
        <label class="session-history-archived-toggle">
          <input type="checkbox" id="session-history-show-archived" />
          Show archived
        </label>
        <div id="session-history-list"></div>
      </div>
    </div>
  `;

  const panelEl = container.querySelector('#session-history-panel');
  const closeBtn = container.querySelector('#session-history-close');
  const searchInput = container.querySelector('#session-history-search');
  const newBtn = container.querySelector('#session-history-new-btn');
  const showArchivedCheckbox = container.querySelector('#session-history-show-archived');
  const listEl = container.querySelector('#session-history-list');

  let sessionsCache = [];
  let searchTerm = '';

  function formatTimeAgo(unixSeconds) {
    const seconds = Math.max(0, Date.now() / 1000 - unixSeconds);
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  }

  function filteredSessions() {
    if (!searchTerm) return sessionsCache;
    const needle = searchTerm.toLowerCase();
    return sessionsCache.filter((s) => (s.title || '').toLowerCase().includes(needle));
  }

  function renderList() {
    const sessions = filteredSessions();
    if (sessions.length === 0) {
      listEl.innerHTML = `<div class="settings-row-status">No conversations${searchTerm ? ' match your search' : ' yet'}.</div>`;
      return;
    }
    const activeId = chatPanelHandle.getCurrentSessionId();
    listEl.innerHTML = sessions
      .map(
        (s) => `
        <div class="session-history-row ${s.id === activeId ? 'session-history-row-active' : ''}" data-session-id="${s.id}">
          <span class="session-history-title" data-session-id="${s.id}" title="Double-click to rename">${escapeHtml(s.title || 'New conversation')}</span>
          <span class="session-history-time">${formatTimeAgo(s.last_active_at)}</span>
          <button type="button" class="session-history-archive-btn" data-session-id="${s.id}" data-archived="${s.archived}">${s.archived ? 'Unarchive' : 'Archive'}</button>
        </div>`
      )
      .join('');

    // A single click anywhere on the row -- including the title text --
    // switches to that conversation. Reported live: clicking the title
    // (the largest, most obvious click target in the row) did nothing,
    // because it was excluded from the row's own switch-on-click handler
    // to make room for double-click-to-rename, but nothing was ever wired
    // up to make a single click on the title do anything either -- the
    // only way to switch was clicking the narrow strip of the row NOT
    // covered by the title, which isn't discoverable. dblclick fires
    // after two individual click events reach their own listeners first
    // (this is how double-click detection always works, not something
    // special-cased here), so switchToSession still runs twice in a row
    // on a double-click -- harmless, since switching to the
    // already-active session is a no-op.
    listEl.querySelectorAll('.session-history-row').forEach((row) => {
      // Single-click-to-switch and double-click-the-title-to-rename must
      // coexist on the SAME element (the title is the row's biggest, most
      // obvious click target, so it can't just be excluded from switching
      // without bringing back the "clicking the title does nothing"
      // problem this code already fixed once). The naive version acted on
      // the click immediately: the first click of a double-click switched
      // sessions and closed the whole panel (panelEl.hidden = true) before
      // the second click could ever complete a dblclick, so the rename
      // prompt (titleEl's own 'dblclick' listener) could never fire —
      // found via an exhaustive UI sweep that double-clicked a real title
      // and got no prompt at all (2026-09-11). Standard fix: delay the
      // single-click action just long enough (bounded by dblclick's own
      // detection window) for a second click to cancel it.
      let clickTimer = null;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.session-history-archive-btn')) return;
        if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; } // second click of a dblclick -- let dblclick's own handler run instead
        clickTimer = setTimeout(async () => {
          clickTimer = null;
          await chatPanelHandle.switchToSession(row.dataset.sessionId);
          panelEl.hidden = true;
        }, 250);
      });
    });

    listEl.querySelectorAll('.session-history-title').forEach((titleEl) => {
      titleEl.addEventListener('dblclick', async (e) => {
        e.stopPropagation(); // renaming shouldn't also fire the row's own switch-and-close handler

        const sessionId = titleEl.dataset.sessionId;
        const current = titleEl.textContent;
        // window.prompt() is not implemented by Electron's renderer — it
        // throws "prompt() is and will not be supported" and previously
        // made this whole handler silently do nothing on every double-
        // click (see promptDialog.js's header comment for how this was
        // found and confirmed).
        const next = await showPromptDialog('Rename conversation', current);
        if (!next || !next.trim() || next === current) return;
        try {
          await chatPanelHandle.sendWsRequest(
            { type: 'rename_session', root: getWorkspaceRoot(), session_id: sessionId, title: next.trim() },
            'session_renamed'
          );
          await refresh();
        } catch (err) {
          window.alert(`Could not rename: ${err.message}`);
        }
      });
    });

    listEl.querySelectorAll('.session-history-archive-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sessionId = btn.dataset.sessionId;
        const isArchived = btn.dataset.archived === 'true';
        try {
          await chatPanelHandle.sendWsRequest(
            { type: 'archive_session', root: getWorkspaceRoot(), session_id: sessionId, unarchive: isArchived },
            'session_archived'
          );
          await refresh();
        } catch (err) {
          window.alert(`Could not ${isArchived ? 'unarchive' : 'archive'}: ${err.message}`);
        }
      });
    });
  }

  function escapeHtml(text) {
    return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  async function refresh() {
    const root = getWorkspaceRoot();
    if (!root) {
      listEl.innerHTML = `<div class="settings-row-status">Open a folder to see its conversations.</div>`;
      return;
    }
    listEl.innerHTML = `<div class="settings-row-status">loading…</div>`;
    try {
      const data = await chatPanelHandle.sendWsRequest(
        { type: 'list_sessions', root, include_archived: showArchivedCheckbox.checked },
        'sessions_list'
      );
      sessionsCache = data.sessions || [];
      renderList();
    } catch (err) {
      listEl.innerHTML = `<div class="settings-row-status">Could not load conversations: ${err.message}</div>`;
    }
  }

  searchInput.addEventListener('input', (e) => {
    searchTerm = e.target.value;
    renderList();
  });

  showArchivedCheckbox.addEventListener('change', refresh);

  newBtn.addEventListener('click', async () => {
    const root = getWorkspaceRoot();
    if (!root) return;
    const newSessionId = crypto.randomUUID();
    try {
      await chatPanelHandle.sendWsRequest({ type: 'create_session', root, session_id: newSessionId }, 'session_created');
      await chatPanelHandle.switchToSession(newSessionId);
      await refresh();
      panelEl.hidden = true;
    } catch (err) {
      window.alert(`Could not start a new conversation: ${err.message}`);
    }
  });

  closeBtn.addEventListener('click', () => {
    panelEl.hidden = true;
  });

  chatPanelHandle.setOnSessionsChanged(() => {
    if (!panelEl.hidden) refresh();
  });

  return {
    open: async () => {
      panelEl.hidden = false;
      await refresh();
    },
    close: () => {
      panelEl.hidden = true;
    },
    toggle: async () => {
      if (panelEl.hidden) {
        panelEl.hidden = false;
        await refresh();
      } else {
        panelEl.hidden = true;
      }
    },
  };
}
