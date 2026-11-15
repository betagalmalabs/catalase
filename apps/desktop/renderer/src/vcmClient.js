// Catalase — Visual Context Memory client (spec Section 8.1, Phase 3,
// shipped EXPERIMENTAL per Section 11 — token reduction is realistically
// 3-8x in practice, not the earlier 19x claim; always keep the text-only
// restore fallback working). Thin fetch wrapper, same pattern as
// repoMapClient.js — no need for the WebSocket for one-shot request/
// response calls.
const BASE_URL = 'http://127.0.0.1:7432';

// Shared response handling: an HTTP error status must surface as an error
// instead of being parsed as if it were a success body (the sweep's
// Session-memory area flagged that res.ok was never checked — a 500 with a
// non-JSON body would previously surface as a mislabeled "unreachable"
// error rather than a status error, and the check's absence made success
// depend on the backend's error bodies happening to match the shape the
// catch block synthesizes).
async function readJsonOrError(res, context) {
  if (!res.ok) {
    return { error: { code: 'BACKEND_HTTP_ERROR', message: `ai-backend returned HTTP ${res.status} for ${context}` } };
  }
  return res.json();
}

export async function takeVcmSnapshot(root, reason) {
  try {
    const res = await fetch(`${BASE_URL}/vcm/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root, reason }),
      // keeps the request alive past page teardown so the on-close
      // (beforeunload) caller's fire-and-forget snapshot actually completes
      // instead of being aborted mid-flight when the renderer unloads.
      keepalive: true,
    });
    return await readJsonOrError(res, 'POST /vcm/snapshot');
  } catch {
    return { error: { code: 'BACKEND_UNREACHABLE', message: 'ai-backend unreachable' } };
  }
}

export async function getVcmRestorePrompt(root, date) {
  try {
    const params = new URLSearchParams({ root, ...(date ? { date } : {}) });
    // httpRelay, not a bare fetch(): this runs in the folder-open path, which
    // is exactly the startup-concurrency window where a renderer fetch() can
    // hang forever (see main/httpRelay.js's header RCA and the matching fix
    // in chatPanel.js's restoreHistory). The relay's 15s timeout guarantees
    // this settles instead of wedging the folder-open callback.
    const res = await window.catalase.httpRelay.request(`/vcm/restore-prompt?${params}`);
    if (!res || !res.ok || !res.json) {
      return { error: { code: 'BACKEND_UNREACHABLE', message: 'ai-backend unreachable' } };
    }
    return res.json;
  } catch {
    return { error: { code: 'BACKEND_UNREACHABLE', message: 'ai-backend unreachable' } };
  }
}
