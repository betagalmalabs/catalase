// Catalase — Agent Activity Dashboard: a collapsible left-side panel
// showing what the AI backend is doing right now (running), what's
// finished (with outcome), and what's scheduled for later (the periodic
// VCM snapshot timer). Subscribes to activityLog.js as the single source
// of truth rather than tracking state itself.
import { subscribe, pruneOldEntries } from './activityLog.js';

const KIND_LABELS = {
  chat: '💬 Chat',
  'agent-chat': '🤖 Agent',
  'repo-map': '🗺 Repo Map',
  'vcm-snapshot': '📸 VCM Snapshot',
  'commit-message': '✨ Commit Message',
  'diff-explain': '💡 Diff Explain',
  'ollama-pull': '⬇ Model Pull',
  lsp: '🔍 Language Server',
};

function formatElapsed(entry) {
  const end = entry.finishedAt || Date.now();
  const seconds = Math.max(0, Math.round((end - entry.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatDueIn(dueAt) {
  const ms = dueAt - Date.now();
  if (ms <= 0) return 'due now';
  const minutes = Math.round(ms / 60000);
  return minutes < 1 ? '<1m' : `in ${minutes}m`;
}

// Entry labels are raw user chat text (startActivity({label: <the typed
// message>})), and details come from the model/backend -- both MUST be
// escaped before innerHTML. Found by the custom-command boundary sweep:
// typing "/echo <img src=x onerror=...>" executed the handler from this
// panel, because the label was interpolated into innerHTML verbatim.
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function createActivityDashboard(container) {
  container.innerHTML = `
    <div class="activity-dashboard">
      <div class="activity-dashboard-header" id="activity-dashboard-header">
        <span id="activity-dashboard-toggle-icon">▾</span>
        <span>Agent Activity</span>
        <span class="activity-dashboard-count" id="activity-dashboard-count"></span>
      </div>
      <div class="activity-dashboard-body" id="activity-dashboard-body">
        <div class="activity-section">
          <div class="activity-section-title">Running</div>
          <ul class="activity-list" id="activity-list-running"></ul>
        </div>
        <div class="activity-section">
          <div class="activity-section-title">Scheduled</div>
          <ul class="activity-list" id="activity-list-scheduled"></ul>
        </div>
        <div class="activity-section">
          <div class="activity-section-title">Completed</div>
          <ul class="activity-list" id="activity-list-completed"></ul>
        </div>
      </div>
    </div>
  `;

  const headerEl = container.querySelector('#activity-dashboard-header');
  const toggleIconEl = container.querySelector('#activity-dashboard-toggle-icon');
  const bodyEl = container.querySelector('#activity-dashboard-body');
  const countEl = container.querySelector('#activity-dashboard-count');
  const runningListEl = container.querySelector('#activity-list-running');
  const scheduledListEl = container.querySelector('#activity-list-scheduled');
  const completedListEl = container.querySelector('#activity-list-completed');

  let collapsed = false;
  headerEl.addEventListener('click', () => {
    collapsed = !collapsed;
    bodyEl.hidden = collapsed;
    toggleIconEl.textContent = collapsed ? '▸' : '▾';
  });

  function renderEntry(entry) {
    const li = document.createElement('li');
    li.className = `activity-entry activity-entry-${entry.status}`;
    const kindLabel = KIND_LABELS[entry.kind] || entry.kind;
    const progressBar = entry.status === 'running' && entry.progress != null
      ? `<div class="activity-progress-bar"><div class="activity-progress-fill" style="width:${entry.progress}%"></div></div>`
      : '';
    const timeLabel = entry.status === 'scheduled' ? formatDueIn(entry.dueAt) : formatElapsed(entry);
    const statusIcon = { running: '⏳', done: '✓', failed: '✗', scheduled: '🕐' }[entry.status] || '';
    li.innerHTML = `
      <div class="activity-entry-row">
        <span class="activity-entry-icon">${statusIcon}</span>
        <span class="activity-entry-kind">${escapeHtml(kindLabel)}</span>
        <span class="activity-entry-time">${timeLabel}</span>
      </div>
      <div class="activity-entry-label" title="${escapeHtml(entry.label)}">${escapeHtml(entry.label)}</div>
      ${entry.detail ? `<div class="activity-entry-detail">${escapeHtml(entry.detail)}</div>` : ''}
      ${progressBar}
    `;
    return li;
  }

  function render(allEntries) {
    const running = allEntries.filter((e) => e.status === 'running');
    const scheduled = allEntries.filter((e) => e.status === 'scheduled');
    const completed = allEntries.filter((e) => e.status === 'done' || e.status === 'failed').slice(0, 20);

    runningListEl.innerHTML = '';
    running.forEach((e) => runningListEl.appendChild(renderEntry(e)));
    scheduledListEl.innerHTML = '';
    scheduled.forEach((e) => scheduledListEl.appendChild(renderEntry(e)));
    completedListEl.innerHTML = '';
    completed.forEach((e) => completedListEl.appendChild(renderEntry(e)));

    countEl.textContent = running.length > 0 ? `${running.length} active` : '';
    pruneOldEntries();
  }

  let lastSnapshot = [];
  const unsubscribe = subscribe((snapshot) => {
    lastSnapshot = snapshot;
    render(snapshot);
  });

  // Scheduled/running "time ago"/"due in" labels go stale without a
  // periodic re-render even when no new activity event fires — a 30-min
  // scheduled snapshot showing "in 30m" forever until something else
  // happens would be misleading.
  const tickInterval = setInterval(() => render(lastSnapshot), 15000);

  return {
    dispose: () => {
      unsubscribe();
      clearInterval(tickInterval);
    },
  };
}
