// Catalase — the one /health probe, shared by aiBackend.js (spawn/reclaim
// lifecycle) and backendReadiness.js (the readiness state machine).
//
// Extracted from aiBackend.js (2026-10-12) purely to break a require cycle:
// aiBackend.js requires backendReadiness.js to report transitions, and
// backendReadiness.js needs this probe for its late-ready poll. Behavior is
// byte-for-byte the original implementation -- this was a move, not a rewrite.
const http = require('node:http');

// Returns { healthy, version } -- version is whatever /health's JSON body
// reports (undefined for an old backend built before /health started
// returning one, which reclaimStalePort treats the same as a version
// mismatch: unknown is never assumed safe to reuse).
function checkHealth(timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:7432/health', { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ healthy: false });
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ healthy: true, version: body.version });
        } catch {
          resolve({ healthy: true, version: undefined });
        }
      });
    });
    req.on('error', () => resolve({ healthy: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ healthy: false });
    });
  });
}

module.exports = { checkHealth };
