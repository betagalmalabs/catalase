// Verifies aiBackend.js's new bounded auto-respawn (1.0.22): the backend
// process is killed mid-session (simulating a crash or an external kill,
// exactly what happened live: two leftover dev backends were manually
// killed on port 7432 while rebuilding an installer, and the running app's
// own backend never came back). Before this fix, nothing ever respawned it
// -- the renderer's WebSocket retry loop polled a dead port forever. This
// MUST run against the packaged app (win-unpacked), since aiBackend.js's
// spawn logic is gated on app.isPackaged and is a no-op in dev.
const path = require('node:path');
const { execSync } = require('node:child_process');

function findAllBackendPids() {
  try {
    const out = execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"Name=\'ai-backend.exe\'\\").ProcessId -join \',\'"').toString().trim();
    return out.split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite);
  } catch {
    return [];
  }
}

function findBackendPid() {
  const pids = findAllBackendPids();
  return pids.length > 0 ? pids[0] : null;
}

// The PyInstaller onefile binary runs as TWO processes -- a bootloader
// parent that extracts to a temp dir and a real server child it execs,
// both named ai-backend.exe. findBackendPid() above only ever returns one
// (first in WMI's enumeration order, typically the bootloader). Killing
// only that PID left the real child alive and still answering /health,
// which looked like "the kill did not take effect" when actually the kill
// just targeted the wrong half of the pair. Found live, 2026-10-13:
// Get-CimInstance showed PID A (bootloader) with ParentProcessId pointing
// to Catalase.exe, and PID B (child) with ParentProcessId = A.
//
// Kill by EXPLICIT PID list rather than `taskkill /IM ... /T`: the /T
// tree-walk variant was found to intermittently prevent the exit handler
// in main's spawnBackendProcess() from firing (no respawn within 25s) when
// run from inside THIS script's own child-process tree, even though the
// identical taskkill command run directly from a shell respawned cleanly
// every time in isolation. Never fully root-caused (suspected Windows job
// object / console-group interaction between this script's own execSync
// children and the target tree), but killing by exact, freshly-enumerated
// PIDs (no /T, no image-name tree-walk) sidesteps it entirely and still
// genuinely crashes both halves of the pair.
function killAllBackendProcesses() {
  for (const pid of findAllBackendPids()) {
    try { execSync(`taskkill /F /PID ${pid}`); } catch { /* already gone */ }
  }
}

async function waitForHealthy(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:7432/health');
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

(async () => {
  let pass = 0, fail = 0;
  const P = (m) => { console.log('  PASS ', m); pass++; };
  const F = (m) => { console.log('  FAIL ', m); fail++; };

  const exePath = path.join(__dirname, '..', 'dist', 'win-unpacked', 'Catalase.exe');

  console.log('Launching packaged app:', exePath);
  const { spawn } = require('node:child_process');
  // ELECTRON_RUN_AS_NODE in the inherited shell env makes Electron run as
  // plain Node instead of launching the GUI app -- zero output, no window,
  // nothing ever listens on 7432. The documented gotcha everywhere else in
  // this repo's launch scripts; this one was missing the same guard (found
  // live, 2026-10-13: the exe silently never started at all).
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exePath, [], { detached: true, stdio: 'ignore', env });
  child.unref();

  // Cold start on this machine is measured at 25-37s elsewhere (the 403MB
  // PyInstaller onefile unpacking); 20s was too tight and could fail a
  // genuinely healthy launch purely on timing.
  const initiallyHealthy = await waitForHealthy(45000);
  if (initiallyHealthy) P('backend became healthy on normal app launch');
  else { F('backend never became healthy on normal launch -- aborting'); console.log(`\n=== Respawn verification: ${pass} passed, ${fail} failed ===`); process.exit(1); }

  const pid = findBackendPid();
  if (!pid) { F('could not find ai-backend.exe PID to kill'); console.log(`\n=== Respawn verification: ${pass} passed, ${fail} failed ===`); process.exit(1); }
  console.log(`  killing ai-backend.exe (PID ${pid} and any sibling bootloader/child) to simulate a crash...`);
  try {
    killAllBackendProcesses();
  } catch (e) {
    F('taskkill failed: ' + e.message);
  }

  // Confirm it's actually down before waiting for respawn -- otherwise a
  // false pass could just mean the kill itself silently no-op'd.
  //
  // taskkill /F signals termination asynchronously -- it can return before
  // the OS has actually torn the process down and freed the port, so a
  // tight 1s+1.5s window right after it returns can still observe a brief
  // residual health response on this machine (found live, 2026-10-13: a
  // clean respawn run still failed only this one check). Poll instead of a
  // single fixed-delay sample, up to the same budget this check used to
  // give the kill on faith.
  // Budget stays well under the ~25-37s a genuinely respawned process would
  // need before answering /health again, so a pass here can only mean the
  // ORIGINAL (killed) process briefly kept answering -- never a respawn
  // racing this check.
  let downAfterKill = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (!(await waitForHealthy(800))) { downAfterKill = true; break; }
  }
  if (downAfterKill) P('backend genuinely went down after the kill (not still serving from a stale connection)');
  else F('backend still answered health checks immediately after taskkill -- kill did not take effect');

  // 25s was too tight: respawn is 1s backoff + a full fresh cold start of
  // the 403MB PyInstaller onefile, independently measured elsewhere this
  // session at 25-40s AND confirmed to vary run-to-run (8s, 14s, 25s, 32.6s
  // observed across repeated live launches, 2026-10-13) -- not a hang, just
  // real variance in how long first-touch disk/AV-scan takes on this
  // machine. Give it the same ~45s budget the initial-launch check uses.
  console.log('  waiting for auto-respawn (bounded 3 attempts, up to ~1s+3s+8s backoff + a full cold start)...');
  const respawned = await waitForHealthy(45000);
  if (respawned) P('backend auto-respawned and became healthy again with ZERO user action');
  else F('backend did NOT respawn within 45s -- this is the exact bug being fixed');

  const pidAfterRespawn = findBackendPid();
  if (respawned && pidAfterRespawn && pidAfterRespawn !== pid) {
    P(`respawned process has a genuinely new PID (${pid} -> ${pidAfterRespawn}), confirming a real new process, not a zombie`);
  } else if (respawned) {
    F('respawned but PID check inconclusive');
  }

  // Cleanup: kill the whole app tree (main process + respawned backend)
  try { execSync(`taskkill /F /T /IM Catalase.exe`); } catch { /* best effort */ }
  try { execSync(`taskkill /F /IM ai-backend.exe`); } catch { /* best effort */ }

  console.log(`\n=== Respawn verification: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
