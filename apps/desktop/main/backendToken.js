// Backend auth token -- the shared secret every request to the ai-backend
// must carry (see packages/ai-backend/backend_auth.py for why: loopback is
// reachable from any web page the user visits, and browsers don't apply
// CORS to WebSockets).
//
// Two sources, depending on who started the backend:
//   - spawned by this app (packaged build): a fresh random token generated
//     here and handed to the child via CATALASE_BACKEND_TOKEN.
//   - not spawned by us (dev mode's manually-started backend, or a reused
//     backend left over from an earlier run): read from the token file the
//     backend writes at startup. Re-read on every call -- the file is tiny,
//     and a dev backend restarted by hand gets a new token.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOKEN_HEADER = 'X-Catalase-Token';
const TOKEN_FILE_PATH = path.join(os.homedir(), '.catalase', 'backend-token');

const spawnToken = crypto.randomBytes(32).toString('hex');
let usingSpawnToken = false;

// Called by aiBackend.js right before it spawns the bundled backend.
function useSpawnToken() {
  usingSpawnToken = true;
  return spawnToken;
}

// Called by aiBackend.js when it adopts a backend it did not spawn.
function useTokenFile() {
  usingSpawnToken = false;
}

function getBackendToken() {
  if (usingSpawnToken) return spawnToken;
  try {
    return fs.readFileSync(TOKEN_FILE_PATH, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

function backendAuthHeaders() {
  const token = getBackendToken();
  return token ? { [TOKEN_HEADER]: token } : {};
}

module.exports = { TOKEN_HEADER, useSpawnToken, useTokenFile, getBackendToken, backendAuthHeaders };
