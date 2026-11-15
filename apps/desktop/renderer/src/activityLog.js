// Catalase — Agent Activity Log: a shared, in-memory event bus every
// AI-triggering action in the renderer reports into (chat requests,
// repo-map builds, VCM snapshots, commit-message generation, diff-explain,
// Ollama pulls), so the activity dashboard panel has one real source of
// truth instead of guessing app state from the outside. Not a persisted
// log — resets each app launch, matching every other session-scoped piece
// of state in this app (cost meter, chat session id).

let nextId = 1;
const entries = new Map(); // id -> entry
const listeners = new Set();

function notify() {
  const snapshot = [...entries.values()].sort((a, b) => b.startedAt - a.startedAt);
  for (const listener of listeners) listener(snapshot);
}

// Starts tracking a unit of work. Returns handles to update it as it
// progresses — callers own the lifecycle (update/complete/fail), this
// module just holds and broadcasts state.
export function startActivity({ kind, label }) {
  const id = nextId++;
  entries.set(id, {
    id,
    kind, // 'chat' | 'repo-map' | 'vcm-snapshot' | 'commit-message' | 'diff-explain' | 'ollama-pull' | 'lsp'
    label,
    status: 'running', // 'running' | 'done' | 'failed' | 'scheduled'
    progress: null, // 0-100 or null when indeterminate
    startedAt: Date.now(),
    finishedAt: null,
    detail: '',
  });
  notify();

  return {
    id,
    update: (detail, progress) => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.detail = detail ?? entry.detail;
      if (progress !== undefined) entry.progress = progress;
      notify();
    },
    complete: (detail) => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.status = 'done';
      entry.progress = 100;
      entry.detail = detail ?? entry.detail;
      entry.finishedAt = Date.now();
      notify();
    },
    fail: (detail) => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.status = 'failed';
      entry.detail = detail ?? entry.detail;
      entry.finishedAt = Date.now();
      notify();
    },
  };
}

// Scheduled-but-not-yet-running work (the periodic VCM snapshot timer is
// the one real example today) — shown distinctly in the dashboard so a
// 30-minute wait doesn't look identical to "nothing is planned."
export function scheduleActivity({ kind, label, dueAt }) {
  const id = nextId++;
  entries.set(id, {
    id,
    kind,
    label,
    status: 'scheduled',
    progress: null,
    startedAt: Date.now(),
    finishedAt: null,
    dueAt,
    detail: '',
  });
  notify();
  return {
    id,
    cancel: () => {
      entries.delete(id);
      notify();
    },
  };
}

export function subscribe(listener) {
  listeners.add(listener);
  listener([...entries.values()].sort((a, b) => b.startedAt - a.startedAt));
  return () => listeners.delete(listener);
}

// Keeps the log from growing unbounded over a long session — trims
// completed/failed entries older than this once the list exceeds a cap,
// leaving running/scheduled entries untouched regardless of age.
const MAX_FINISHED_ENTRIES = 50;

export function pruneOldEntries() {
  const finished = [...entries.values()].filter((e) => e.status === 'done' || e.status === 'failed');
  if (finished.length <= MAX_FINISHED_ENTRIES) return;
  finished
    .sort((a, b) => a.finishedAt - b.finishedAt)
    .slice(0, finished.length - MAX_FINISHED_ENTRIES)
    .forEach((e) => entries.delete(e.id));
  notify();
}
