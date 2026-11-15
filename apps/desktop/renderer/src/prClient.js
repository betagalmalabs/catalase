// Catalase — PR description generation client (T3 Code-inspired parity
// item, 2026-09-13). Same thin-fetch-wrapper pattern as vcmClient.js and
// repoMapClient.js — a one-shot request/response call to ai-backend, no
// need for the chat WebSocket.
const BASE_URL = 'http://127.0.0.1:7432';

export async function generatePrDescription(diff, commitSummaries) {
  try {
    const res = await fetch(`${BASE_URL}/git/generate-pr-description`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diff, commit_summaries: commitSummaries }),
    });
    return await res.json();
  } catch {
    return { error: { code: 'BACKEND_UNREACHABLE', message: 'ai-backend unreachable' } };
  }
}
