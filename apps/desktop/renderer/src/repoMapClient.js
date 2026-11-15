// Catalase — thin HTTP client for the ai-backend's repo-map endpoints
// (packages/ai-backend/main.py: /repo-map/build, /repo-map/update-file,
// /repo-map/search).
//
// Routed through window.catalase.httpRelay (main/httpRelay.js), NOT a bare
// renderer fetch(). Found live (2026-10-12) while investigating "switching
// folders doesn't work" + "Indexing workspace — failed": a bare fetch() from
// the renderer to the backend can hang FOREVER under startup concurrency --
// it never resolves and never rejects, so the try/catch below is useless and
// `await`ing it wedges the caller permanently. That is exactly the condition
// during the backend's ~37s cold start on a packaged build. See
// main/httpRelay.js's header for the full RCA; the relay runs the request
// through Node's http module in the main process and carries a hard 15s
// timeout, so every call below is now guaranteed to settle.
//
// The { error: 'ai-backend unreachable' } return shape is preserved exactly
// so existing callers (renderer/src/main.js, symbolSearch.js, chatPanel.js)
// need no changes.

// One place to turn a relay result into this module's historical shape: the
// relay resolves (never throws) with { ok, status, json } on success or
// { ok: false, error } on transport failure/timeout.
function unwrap(res) {
  if (!res || !res.ok) return { error: 'ai-backend unreachable' };
  // A 2xx whose body wasn't JSON is still a failure from a caller's point of
  // view -- json is null in that case (httpRelay.js parses defensively).
  if (res.json === null || res.json === undefined) return { error: 'ai-backend unreachable' };
  return res.json;
}

async function relay(path, options) {
  try {
    // Signature is request(path, opts) -- path FIRST as a string, not an
    // options object (see main/preload.js's httpRelay bridge).
    return unwrap(await window.catalase.httpRelay.request(path, options));
  } catch {
    // The IPC round trip itself failing (window torn down mid-call) lands
    // here; same user-visible meaning as an unreachable backend.
    return { error: 'ai-backend unreachable' };
  }
}

export async function buildRepoMap(root) {
  return relay('/repo-map/build', { method: 'POST', body: { root } });
}

export async function updateRepoMapFile(root, filePath) {
  return relay('/repo-map/update-file', { method: 'POST', body: { root, file_path: filePath } });
}

export async function findFileInRepoMap(root, filename) {
  return relay(`/repo-map/find-file?root=${encodeURIComponent(root)}&filename=${encodeURIComponent(filename)}`);
}

export async function fuzzyFindFiles(root, query) {
  return relay(`/repo-map/fuzzy-files?root=${encodeURIComponent(root)}&q=${encodeURIComponent(query)}`);
}

export async function searchRepoMap(root, query) {
  return relay(`/repo-map/search?root=${encodeURIComponent(root)}&q=${encodeURIComponent(query)}`);
}
