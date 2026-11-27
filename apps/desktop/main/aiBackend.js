// Catalase — spawns the bundled ai-backend executable in a packaged build.
//
// In dev (npm run dev), ai-backend is NOT spawned here — the existing
// workflow (run it manually from packages/ai-backend, `uvicorn main:app`)
// is unchanged, since a dev iterating on the Python backend wants to
// control its own process/restarts. Only a packaged app (electron-builder
// output, app.isPackaged === true) spawns the frozen exe automatically —
// that's the actual "install and run" experience a packaged installer
// needs to deliver; a user who downloaded an installer has no Python
// environment to run ai-backend from source in the first place.
const { app } = require('electron');
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');
const preferencesStore = require('./preferencesStore.js');
const readiness = require('./backendReadiness.js');
const backendToken = require('./backendToken.js');
const { createWatchdog } = require('./backendWatchdog.js');
const procTree = require('./procTree.js');

let backendProcess = null;
let backendSpawnedAt = null;
// Set true only by stopBundledBackend() (app is quitting on purpose) --
// the exit handler below checks this to tell "we killed it" apart from
// "it died on its own", since only the latter should trigger a respawn.
let shuttingDown = false;
let respawnAttempts = 0;
let retryInFlight = false; // user-initiated restart under way (see retryBackendStart)
const MAX_RESPAWN_ATTEMPTS = 3;
const RESPAWN_BACKOFF_MS = [1000, 3000, 8000]; // widening gap: a crash-loop shouldn't hammer the machine

// Moved to backendHealth.js so backendReadiness.js can share it without a
// require cycle (aiBackend -> backendReadiness -> backendHealth).
const { checkHealth } = require('./backendHealth.js');

// PIDs listening on exactly `port`, from `netstat -ano` output. Rows look
// like "TCP  127.0.0.1:7432  0.0.0.0:0  LISTENING  5340" (IPv6 local
// addresses are "[::1]:7432"). Only the local-address column's port is
// compared, so :17432 or a PID that happens to contain 7432 never match.
//
// The state column is translated on Windows installs in other languages
// (German prints ABHÖREN), so "listening" is recognised by the foreign
// address as well: a listening socket has no peer, which netstat prints as
// 0.0.0.0:0 or [::]:0, while every other TCP state has a real one.
const NO_PEER = new Set(['0.0.0.0:0', '[::]:0']);

function listeningPidsOnPort(netstatOutput, port) {
  const pids = new Set();
  const localPort = new RegExp(`:${port}$`);
  for (const line of netstatOutput.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue;
    const [, local, foreign, state, pid] = parts;
    const listening = state.toUpperCase() === 'LISTENING' || NO_PEER.has(foreign);
    if (localPort.test(local) && listening && /^\d+$/.test(pid) && pid !== '0') {
      pids.add(pid);
    }
  }
  return pids;
}

// Linux has no netstat -ano/taskkill (netstat isn't even installed on most
// current distros), so the Windows path below found nothing there and the
// orphan kept the port. /proc needs no tool at all: /proc/net/tcp and tcp6
// list each socket's local address, state and inode --
//   "0: 0100007F:1D08 00000000:0000 0A ... <uid> <timeout> <inode> ..."
// (hex port 1D08 = 7432, state 0A = LISTEN) -- and a process holding that
// socket has an fd linking to "socket:[<inode>]". Only processes of this
// user are readable, which is what an orphaned backend of ours is.
function listeningInodesOnPort(procNetTcp, port) {
  const inodes = new Set();
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  for (const line of procNetTcp.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const [, local, , state] = parts;
    const inode = parts[9];
    if (state === '0A' && local.split(':').pop().toUpperCase() === hexPort && /^\d+$/.test(inode) && inode !== '0') {
      inodes.add(inode);
    }
  }
  return inodes;
}

function linuxPidsListeningOn(port) {
  let inodes = new Set();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      inodes = new Set([...inodes, ...listeningInodesOnPort(fs.readFileSync(table, 'utf-8'), port)]);
    } catch {
      // tcp6 is absent when IPv6 is disabled
    }
  }
  const pids = new Set();
  if (inodes.size === 0) return pids;
  const links = new Set([...inodes].map((inode) => `socket:[${inode}]`));
  let procEntries = [];
  try {
    procEntries = fs.readdirSync('/proc');
  } catch {
    return pids;
  }
  for (const pid of procEntries) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue; // another user's process, or already gone
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (links.has(link)) {
        pids.add(Number(pid));
        break;
      }
    }
  }
  return pids;
}

function killPidsOnPort7432() {
  if (process.platform === 'linux') {
    for (const pid of linuxPidsListeningOn(7432)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        console.error(`[ai-backend] could not stop PID ${pid} holding port 7432: ${err.message}`);
      }
    }
    return Promise.resolve();
  }
  if (process.platform !== 'win32') return Promise.resolve();
  return new Promise((resolve) => {
    execFile('netstat', ['-ano'], (err, stdout) => {
      if (err || !stdout) return resolve();
      const pids = listeningPidsOnPort(stdout, 7432);
      if (pids.size === 0) return resolve();
      let remaining = pids.size;
      for (const pid of pids) {
        execFile('taskkill', ['/F', '/PID', pid], () => {
          remaining -= 1;
          if (remaining === 0) resolve();
        });
      }
    });
  });
}

// A previous run's ai-backend.exe can outlive this app if Electron was
// force-killed, crashed, or otherwise skipped the before-quit handler that
// calls stopBundledBackend() below -- that orphan keeps holding port 7432,
// so a fresh spawn on next launch either fails to bind or (depending on the
// OS) coexists uselessly while the renderer keeps talking to the old,
// possibly-wedged process. Reusing a healthy, SAME-VERSION orphan is fine
// (no need to bounce a working backend); anything else -- unhealthy, OR
// healthy but reporting a different/missing version -- gets killed by PID
// before spawning this build's own bundled exe.
//
// The version check matters more than the unhealthy case: a user who
// installs a newer Catalase while an OLDER ai-backend.exe is still alive on
// 7432 (left over from the previous install, or simply never cleanly quit)
// used to silently keep talking to that stale backend forever -- the new
// app launched, looked fine, "reused" the old process as a perfectly
// healthy one, and every backend-side fix in the new version silently never
// applied. Found live (2026-10-01, user-reported): a fresh 1.0.19 install
// still showed 1.0.18's exact round-cap wording and number, with no error
// or warning anywhere to suggest why.
async function reclaimStalePort() {
  const { healthy, version } = await checkHealth(1000);
  if (healthy && version === app.getVersion()) return 'reuse';
  if (healthy) {
    console.log(`[ai-backend] found a healthy backend on 7432 reporting version "${version}" -- this app is ${app.getVersion()}, replacing it`);
  }
  await killPidsOnPort7432();
  return 'killed';
}

function backendExePath() {
  // electron-builder's extraResources puts this at
  // <resources>/ai-backend/ai-backend.exe (Windows) or
  // <resources>/ai-backend/ai-backend (Linux) — see package.json's build
  // config. process.resourcesPath is Electron's own path to that dir in
  // a packaged app.
  const exeName = process.platform === 'win32' ? 'ai-backend.exe' : 'ai-backend';
  return path.join(process.resourcesPath, 'ai-backend', exeName);
}

function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    function attempt() {
      const req = http.get('http://127.0.0.1:7432/health', { timeout: 1000 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => {
        if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, 300);
        }
      });
      req.on('timeout', () => req.destroy());
    }
    attempt();
  });
}

// Actually spawns the exe and wires its exit handler -- split out from
// startBundledBackend() so a respawn-after-unexpected-exit (see the 'exit'
// handler below) can reuse the exact same spawn path instead of duplicating
// it, while startBundledBackend() keeps the one-time launch-time concerns
// (reclaimStalePort, chmod) that only make sense on the very first spawn.
function spawnBackendProcess() {
  const exePath = backendExePath();
  const spawnedAt = Date.now();
  // Windows: give the backend a TEMP directory of its own, so the
  // %TEMP%\_MEI<random> directory its PyInstaller onefile bootloader unpacks
  // into is provably ours (see privateTempDir below).
  const tempDir = privateTempDir();
  if (tempDir) {
    try { fs.mkdirSync(tempDir, { recursive: true }); } catch { /* fall back to the shared TEMP */ }
  }
  const tempEnv = tempDir && fs.existsSync(tempDir) ? { TEMP: tempDir, TMP: tempDir } : {};
  // stdout/stderr go straight to a log file (a file descriptor, not a pipe,
  // so nothing in this process has to keep draining it). Before this the
  // output was discarded, which left a backend that crashed on start with no
  // trace at all; the startup screen's "Open backend log" shows this file.
  const log = openBackendLog();
  backendProcess = spawn(exePath, [], {
    stdio: log ? ['ignore', log.fd, log.fd] : 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...tempEnv,
      PYTHONUNBUFFERED: '1', // so the log is current when read after a crash
      // Test-suite-only switch that turns the token check off; never let a
      // stray copy in the user's environment reach a real backend.
      CATALASE_BACKEND_AUTH_DISABLED: undefined,
      // Required on every request the backend serves (see backendToken.js).
      CATALASE_BACKEND_TOKEN: backendToken.useSpawnToken(),
      // Where the "no folder open" global chat/history/logs store lives
      // (main.py's _global_data_dir()) -- Electron's own per-OS app-data
      // directory, the same convention every other Electron app already
      // uses for state that isn't tied to any one project.
      CATALASE_GLOBAL_DATA_DIR: app.getPath('userData'),
      // Conversation retention (1.0.22, Settings-configurable, default 90
      // days, "keep forever" = null): read once at spawn time rather than
      // on every request, since changing it takes effect on this backend's
      // NEXT restart -- consistent with every other preference this app
      // already treats as spawn-time config, and avoids a live IPC channel
      // just for a value that only needs to be read once per process
      // lifetime. preferencesStore.getAll().history.retentionDays is
      // JSON-serializable (number or null); env vars are always strings,
      // so null is encoded as the literal string "null" and main.py's
      // os.environ.get(...) + json.loads(...) on the other end decodes it
      // back to a real None rather than a truthy non-empty string.
      CATALASE_HISTORY_RETENTION_DAYS: JSON.stringify(preferencesStore.getAll().history.retentionDays),
    },
  });
  if (log) { try { fs.closeSync(log.fd); } catch { /* the child has its own copy */ } }
  // Only the process currently tracked may trigger a respawn. A process that
  // was deliberately replaced (retryBackendStart) or already reported a
  // spawn 'error' (which is followed by 'exit') is no longer backendProcess,
  // and its late exit must not start a second respawn alongside the new one.
  const child = backendProcess;
  child.on('exit', (code) => {
    console.error(`[ai-backend] exited with code ${code}`);
    if (backendProcess !== child) return;
    backendProcess = null;
    if (shuttingDown) return; // app.quit() in progress -- this exit was asked for, not a crash
    attemptRespawn();
  });
  child.on('error', (err) => {
    console.error('[ai-backend] failed to start:', err.message);
    if (backendProcess !== child) return;
    backendProcess = null;
    if (shuttingDown) return;
    attemptRespawn();
  });
  backendSpawnedAt = spawnedAt;
}

// Found live (2026-10-06): a backend that dies mid-session for any reason
// (crashed, or its port/PID was killed externally) never came back on its
// own -- the original design only ever spawned once, at app launch, and
// left the renderer's existing WebSocket retry loop endlessly retrying a
// port nothing was listening on, surfacing a static "try restarting
// Catalase" message forever even though the app itself was still running
// and perfectly capable of relaunching its own backend. Bounded (not
// infinite) so a backend that's crash-looping on startup itself -- a
// genuinely broken install -- doesn't retry forever and instead falls
// through to that same "please restart" message, now honestly, after a few
// real attempts rather than zero.
async function attemptRespawn() {
  if (respawnAttempts >= MAX_RESPAWN_ATTEMPTS) {
    console.error(`[ai-backend] gave up after ${MAX_RESPAWN_ATTEMPTS} respawn attempts`);
    readiness.markFailed({
      reason: 'respawn-exhausted',
      detail: `The AI backend stopped responding and could not be restarted after ${MAX_RESPAWN_ATTEMPTS} attempts.`,
      attempts: respawnAttempts,
    });
    return;
  }
  const delay = RESPAWN_BACKOFF_MS[respawnAttempts] ?? RESPAWN_BACKOFF_MS[RESPAWN_BACKOFF_MS.length - 1];
  respawnAttempts += 1;
  console.error(`[ai-backend] unexpected exit -- respawn attempt ${respawnAttempts}/${MAX_RESPAWN_ATTEMPTS} in ${delay}ms`);
  readiness.markStarting({
    reason: 'respawning',
    detail: `Restarting the AI backend (attempt ${respawnAttempts} of ${MAX_RESPAWN_ATTEMPTS})…`,
    attempts: respawnAttempts,
  });
  await new Promise((resolve) => setTimeout(resolve, delay));
  if (shuttingDown || backendProcess) return; // quit started, or something else already respawned it during the wait

  prepareExecutable();
  spawnBackendProcess();
  // Two-phase, same as the initial start: a SLOW respawn must never be
  // mistaken for a failed one. The old code called waitForHealth(15000) here
  // and only reset respawnAttempts inside `if (healthy)` -- but the measured
  // cold start is ~37s, so that branch was effectively unreachable and the
  // counter never reset. Three slow-but-successful restarts would therefore
  // exhaust the budget permanently, leaving a genuinely later crash with no
  // recovery left. Readiness (i.e. the backend actually serving traffic) is
  // now the only thing that resets it, via markReady() below.
  await awaitHealthyThenReady({ reason: 'respawning' });
}

// Shared by the initial start and every respawn.
// Phase 1 keeps the original 15s fast path so the happy path is unchanged.
// Phase 2 is the real fix: instead of giving up silently, keep polling with
// no deadline and flip to ready whenever the backend genuinely answers. A
// slow start is NOT a failure and must never trigger respawn -- only a real
// process exit does (see the exit/error handlers in spawnBackendProcess).
// Registered once: readiness calls this on every transition INTO 'ready',
// whether that came from the fast-path wait or the unbounded late poll. This
// is the single place respawnAttempts is cleared.
readiness.setOnReady(() => {
  respawnAttempts = 0;
  if (app.isPackaged) hangWatchdog.start();
});

async function awaitHealthyThenReady({ reason }) {
  const healthy = await waitForHealth(15000);
  if (healthy) {
    readiness.markReady({ reason }); // the onReady hook above clears respawnAttempts
    return true;
  }
  // Informational, not an error: a 403MB PyInstaller onefile legitimately
  // takes ~37s on first launch after an install.
  console.log('[ai-backend] still starting after 15s — continuing to poll');
  readiness.markStarting({
    reason,
    detail: 'The AI backend is still starting. First launch after an install can take up to a minute.',
  });
  readiness.beginReadyPolling();
  return false;
}

// Recovery for a backend that is running but not answering (see
// backendWatchdog.js): kill the whole tree, free the port, and go through the
// normal bounded respawn path.
// Last lines of the backend's own log, for the line that says it is being
// restarted: the one place a hang's cause might be visible afterwards.
function backendLogTail(lines = 15) {
  try {
    const file = backendLogPath();
    if (!file) return '';
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').split('\n').filter(Boolean).slice(-lines).join('\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch { return ''; }
}

async function recoverHungBackend(failures, details = {}) {
  const old = backendProcess;
  if (!old || shuttingDown) return;
  const why = details.reason ? `; last probe: ${details.reason}` : '';
  console.error(`[ai-backend] not answering /health (${failures} checks in a row${why}) -- restarting it`);
  const tail = backendLogTail();
  if (tail) console.error(`[ai-backend] last lines of its log before the restart:\n${tail}`);
  const spawnedAt = backendSpawnedAt;
  backendProcess = null; // its exit is now expected, not a crash to respawn from
  readiness.markStarting({ reason: 'respawning', detail: 'The AI backend stopped responding. Restarting it…' });
  await forceKillTree(old);
  await waitForExit(old, 3000);
  if (spawnedAt !== null) await cleanupOrphanedMeiDirs(spawnedAt);
  try { await reclaimStalePort(); } catch { /* attemptRespawn reports a port that stays unusable */ }
  await attemptRespawn();
}

// Linux only: whether the backend's process tree used CPU since the last
// check. A backend that is not answering but is busy is working, not hung (see
// backendWatchdog.js). Elsewhere there is no cheap way to tell, so the
// watchdog behaves as it always did.
const backendIsWorking = process.platform === 'linux'
  ? procTree.createCpuSampler({ getPid: () => (backendProcess ? backendProcess.pid : null) })
  : null;

const hangWatchdog = createWatchdog({
  check: checkHealth,
  isActive: () => !shuttingDown && !retryInFlight && backendProcess !== null && readiness.getState().state === 'ready',
  onHung: recoverHungBackend,
  isWorking: backendIsWorking,
  onBusy: (count, reason) => {
    // First time, then about once a minute: enough to explain a slow
    // restart-free stretch without filling the log.
    if (count === 1 || count % 4 === 0) {
      console.error(`[ai-backend] not answering /health (${reason}) but still using CPU -- treating it as busy, not hung (${count})`);
    }
  },
});

// Append-only log of the backend's own output, capped at ~2 MB per launch
// (the previous run is kept as ai-backend.log.1).
function backendLogPath() {
  try { return path.join(app.getPath('userData'), 'logs', 'ai-backend.log'); } catch { return null; }
}

function openBackendLog() {
  const file = backendLogPath();
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
    } catch { /* no previous log */ }
    const fd = fs.openSync(file, 'a');
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} spawning ai-backend ---\n`);
    return { fd, file };
  } catch {
    return null; // logging is a diagnostic aid; it must never stop the backend starting
  }
}

function prepareExecutable() {
  if (process.platform === 'win32') return;
  // A binary copied into extraResources by electron-builder doesn't
  // reliably keep its executable bit — especially when the Linux target's
  // ai-backend binary was frozen on a different machine (this one only has
  // a Windows PyInstaller build; the Linux binary was frozen via Docker and
  // copied in), so make sure it's set before spawning rather than assuming
  // packaging preserved it.
  const exe = backendExePath();
  // Already executable (the normal case for the .deb, which installs it
  // root-owned under /opt/Catalase): nothing to do. Calling chmod anyway fails
  // with EPERM for a user who doesn't own the file, which logged an alarming
  // error on every launch for a binary that was perfectly fine.
  try {
    fs.accessSync(exe, fs.constants.X_OK);
    return;
  } catch { /* missing or not executable: try to fix it below */ }
  try {
    fs.chmodSync(exe, 0o755);
  } catch (err) {
    // An AppImage is mounted read-only, so chmod can only ever fail there: the
    // fix is in the AppImage, not on the user's machine.
    const fix = err.code === 'EROFS'
      ? 'It is on a read-only filesystem (an AppImage mounts read-only), so the AppImage must be rebuilt with the backend marked executable.'
      : 'Reinstalling Catalase, or running "sudo chmod 755" on that file, fixes it.';
    console.error(`[ai-backend] ${exe} is not executable and could not be made executable (${err.message}). ${fix}`);
  }
}

// Started once at app launch (see main.js's app.whenReady) and stopped on
// quit (before-quit). If the process dies mid-session, the 'exit' handler
// wired in spawnBackendProcess() above now attempts a bounded respawn
// instead of leaving the renderer's WebSocket retry loop endlessly polling
// a dead port.
async function startBundledBackend() {
  if (!app.isPackaged) {
    // Dev: the developer runs ai-backend manually (uvicorn main:app), so
    // probe rather than spawn. Previously this bare `return` left readiness
    // permanently 'starting' with nothing ever resolving it, which would now
    // trap a developer behind the startup overlay. Poll instead -- a dev who
    // starts the backend later still flips to ready with no reload -- and
    // soft-fail after a bounded wait so the overlay always offers a way out.
    readiness.markStarting({ reason: 'dev-manual', mode: 'dev', detail: 'Looking for a manually-started ai-backend on 127.0.0.1:7432…' });
    readiness.beginReadyPolling();
    readiness.setDevFailTimeout(8000);
    return;
  }
  if (backendProcess) return; // already started

  const portCheckStarted = Date.now();
  const portState = await reclaimStalePort();
  console.log(`[ai-backend] port check took ${Date.now() - portCheckStarted} ms (${portState})`);
  if (portState === 'reuse') {
    backendToken.useTokenFile(); // it holds the token it wrote at its own startup, not ours
    // A healthy backend from a previous run (e.g. this app crashed and
    // relaunched without a clean quit) is already serving 7432 -- nothing
    // to spawn, and killing a working process just to replace it with an
    // identical one would only interrupt any in-flight request.
    readiness.markReady({ reason: 'reused-existing' });
    return;
  }

  // Clear extraction directories a previous run left behind (a quit during
  // start-up, a crash, a power cut). No backend of ours is running here.
  await removeMeiDirsIn(privateTempDir());

  // Fail fast and honestly on a broken/partial install. There was no
  // existence check here at all: a missing exe produced an async ENOENT from
  // spawn(), three identical respawn failures over ~45s, and then total
  // silence -- no log entry, no UI, nothing.
  const exePath = backendExePath();
  if (!fs.existsSync(exePath)) {
    console.error(`[ai-backend] bundled executable not found at ${exePath}`);
    readiness.markFailed({
      reason: 'spawn-error',
      detail: 'The bundled AI backend is missing from this installation. Reinstalling Catalase should fix it.',
    });
    return;
  }

  prepareExecutable();
  spawnBackendProcess();
  console.log(`[ai-backend] spawned ${Math.round(process.uptime() * 1000)} ms after app start`);
  await awaitHealthyThenReady({ reason: 'cold-start' });
}

// A force-killed onefile PyInstaller bootloader never runs its own cleanup,
// so it strands its %TEMP%\_MEI<rand> extraction directory. This only
// applies to the force-kill path -- a graceful exit already gets the
// bootloader's own cleanup for free (see stopBundledBackend below). Scoped
// to dirs created at/after this run's spawn time, AND to dirs that hold
// ai-backend's own bundle: every PyInstaller onefile app on the machine
// uses the same _MEI<rand> naming, so the time window alone also deleted
// the live extraction dir of any other PyInstaller program started in it.
// build_ai_backend.py's --add-data puts both of these at the bundle root
// (llamacpp_worker.py only in builds after the bug-B7 fix), and neither is a
// name PyInstaller or a library chooses on its own. A dir killed before
// either was extracted is left in place -- leaking one is the safe
// direction.
const MEI_BUNDLE_MARKERS = ['llamacpp_worker.py', 'tiktoken_cache'];

// A private TEMP for the backend (Windows). The marker heuristic above cannot
// find a directory that was killed MID-extraction -- neither marker file had
// been written yet -- which is exactly the quit-while-"connecting..." case,
// and it left ~100 MB behind per launch. The backend is therefore started
// with TEMP/TMP pointing at <userData>/backend-tmp, so every _MEI* directory
// in there was made by our own backend: no marker or time window is needed
// to know it is ours, and no other program's extraction directory can ever
// be mistaken for it.
function privateTempDir() {
  if (process.platform !== 'win32') return null;
  try { return path.join(app.getPath('userData'), 'backend-tmp'); } catch { return null; }
}

// Removes every _MEI* directory directly inside `dir`. Only ever called on
// the private directory above, and only when no backend of ours is running
// (before the first spawn, or after the backend has been killed). A
// directory that is still locked is skipped and picked up on the next launch.
async function removeMeiDirsIn(dir) {
  if (!dir) return 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('_MEI')) continue;
    try {
      await fs.promises.rm(path.join(dir, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch {
      // best-effort -- must not block app start or quit
    }
  }
  return removed;
}

async function cleanupOrphanedMeiDirs(spawnedAt) {
  if (process.platform !== 'win32') return;
  await removeMeiDirsIn(privateTempDir());
  // Legacy: backends started by earlier builds extracted into the shared TEMP.
  const tempDir = process.env.TEMP || process.env.TMP;
  if (!tempDir) return;

  let entries;
  try {
    entries = await fs.promises.readdir(tempDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('_MEI')) continue;
    const dirPath = path.join(tempDir, entry.name);
    try {
      const stat = await fs.promises.stat(dirPath);
      if (stat.birthtimeMs < spawnedAt && stat.mtimeMs < spawnedAt) continue;
      if (!MEI_BUNDLE_MARKERS.some((name) => fs.existsSync(path.join(dirPath, name)))) continue;
      await fs.promises.rm(dirPath, { recursive: true, force: true });
    } catch {
      // best-effort cleanup -- a single dir we can't stat/remove (e.g. still
      // locked, or another process's) must not block app quit
    }
  }
}

function requestGracefulShutdown(timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: 7432, path: '/shutdown', method: 'POST', headers: backendToken.backendAuthHeaders(), timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// `taskkill /T` kills the whole process TREE, which is the entire point here:
// the tracked PID is a PyInstaller onefile *bootloader*, and the real uvicorn
// server runs as its child. A plain child.kill() reaps only the bootloader and
// leaves that child holding port 7432 -- the orphan that reclaimStalePort()
// above exists to clean up on the *next* launch.
// The Linux build is a onefile binary too, so it has the same launcher/server
// split: its tree is read from /proc and every member is killed, children
// first. (This used to signal only the launcher, on the belief that the Linux
// binary was a plain executable.) NOT process.kill(-pid): negative-pid
// signalling targets a process GROUP, and this child is spawned without
// detached:true, so it shares Catalase's own group -- that call would kill the
// app itself.
function forceKillTree(child) {
  return new Promise((resolve) => {
    if (!child.pid) return resolve();
    if (process.platform !== 'win32') {
      let victims = [];
      if (process.platform === 'linux') {
        try { victims = procTree.descendantsOf(child.pid, procTree.snapshot()).reverse(); } catch { /* fall back to the launcher alone */ }
      }
      for (const pid of victims) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      return resolve();
    }
    execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], () => resolve());
  });
}

// Graceful first, force second -- and the order matters beyond politeness.
// A onefile PyInstaller bootloader only deletes its unpacked %TEMP%\_MEI<rand>
// directory when it exits on its own; force-killing strands ~150MB every time
// (27.4GB accumulated on a tester's machine, filling the disk twice). So we
// ask the server to exit via POST /shutdown and give it a moment, and only
// escalate to a tree kill if it doesn't go -- which also stops a wedged
// backend from blocking app quit indefinitely.
// `isCurrent` lets a teardown that recovery gave up on skip the temp-dir
// cleanup, which would otherwise look at dirs the restarted backend just made.
async function stopBundledBackend({ isCurrent = () => true } = {}) {
  shuttingDown = true; // tells spawnBackendProcess()'s exit/error handlers this is intentional, not a crash to respawn
  hangWatchdog.stop();
  readiness.shutdown(); // stop the late-ready poll / dev timer so neither holds the event loop open or broadcasts at a torn-down window
  const child = backendProcess;
  if (!child) return;
  backendProcess = null;
  const spawnedAt = backendSpawnedAt;

  const accepted = await requestGracefulShutdown(2000);
  if (accepted && await waitForExit(child, 3000)) {
    // Clean exit: the bootloader normally deletes its _MEI directory itself,
    // but it can lose that race (antivirus or an indexer holding a file open),
    // and one clean quit was seen leaving a directory behind. The backend has
    // exited, so sweeping its private TEMP is safe and cheap.
    if (isCurrent()) await removeMeiDirsIn(privateTempDir());
    return;
  }

  await forceKillTree(child);
  await waitForExit(child, 1000);
  if (spawnedAt !== null && isCurrent()) await cleanupOrphanedMeiDirs(spawnedAt);
}

// User-initiated recovery from the startup overlay's [Try again] button.
// Guarded against concurrent invocation -- a user mashing the button must
// never spawn several backends racing for port 7432.
async function retryBackendStart() {
  if (retryInFlight) return { ok: false, inProgress: true, error: 'A restart is already in progress.' };
  // A shutdown is under way (quit or update install): starting a backend now
  // would race the stop. resumeAfterAbortedShutdown() clears the flag first.
  if (shuttingDown) return { ok: false, error: 'Catalase is shutting down.' };
  retryInFlight = true;
  try {
    respawnAttempts = 0; // an explicit user retry earns a fresh budget
    readiness.markStarting({ reason: 'cold-start', detail: 'Restarting the AI backend…', attempts: 0 });
    if (!app.isPackaged) {
      // Dev: never spawn -- just re-probe for a manually-started backend.
      readiness.beginReadyPolling();
      readiness.setDevFailTimeout(8000);
      return { ok: true };
    }
    if (backendProcess) {
      // Untrack it first so its exit is ignored (see spawnBackendProcess),
      // then kill the whole tree: a plain kill() reaps only the PyInstaller
      // bootloader on Windows, and the surviving uvicorn child would keep
      // port 7432 and be "reused" by startBundledBackend() below.
      const old = backendProcess;
      const spawnedAt = backendSpawnedAt;
      backendProcess = null;
      await forceKillTree(old);
      await waitForExit(old, 3000);
      if (spawnedAt !== null) await cleanupOrphanedMeiDirs(spawnedAt);
    }
    await startBundledBackend();
    return { ok: true };
  } finally {
    retryInFlight = false;
  }
}

// Undoes stopBundledBackend() when the quit it was preparing for did not
// happen (the update installer failed to launch): clears the "quitting on
// purpose" flag so crashes respawn again, then starts the backend afresh.
// Throws when the backend could not be brought back, so the caller can log
// it. retryBackendStart() reports ok once the start has been attempted; a
// start that ended in 'failed' (missing executable, unusable port) is only
// visible in the readiness state, so that is checked too. `restart` and
// `getReadiness` are injectable for tests.
async function resumeAfterAbortedShutdown({ restart = retryBackendStart, getReadiness = readiness.getState } = {}) {
  shuttingDown = false;
  const result = await restart();
  // A restart the user already started is also bringing the backend up.
  if (result && result.ok === false && !result.inProgress) throw new Error(result.error || 'The backend did not restart.');
  const { state, detail } = getReadiness();
  if (state === 'failed') throw new Error(detail || 'The backend did not start.');
  return result;
}

module.exports = { prepareExecutable, backendLogPath, removeMeiDirsIn, startBundledBackend, stopBundledBackend, resumeAfterAbortedShutdown, retryBackendStart, listeningPidsOnPort, listeningInodesOnPort };
