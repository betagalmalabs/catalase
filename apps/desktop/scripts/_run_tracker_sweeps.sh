#!/bin/bash
# Sequential sweep runner v2 -- zombie-proof + two phases.
cd "D:\CatalaseIDE\apps\desktop" || exit 1
LOGDIR="/d/CatalaseIDE/apps/desktop/scripts/_sweeprun_logs"
mkdir -p "$LOGDIR"

kill_zombies() {
  powershell -NoProfile -Command "Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
  sleep 2
}

# TEST_TRACKER.md bug #88's documented gotcha: any leftover process (real
# dev backend, a prior sweep's mock, etc.) already holding port 7432 makes a
# mock-backend-dependent sweep fail to bind and silently talk to the WRONG
# backend instead of erroring loudly -- producing misleading test failures
# that look like app bugs. Kill whatever's on 7432 before every sweep run
# (mock-based Phase A sweeps need it free to bind their own mock; Phase B
# sweeps need it free so the real bundled backend starts cleanly) so this
# class of flake can't recur silently.
free_port_7432() {
  local pids
  pids=$(powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 7432 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique" 2>/dev/null)
  if [ -n "$pids" ]; then
    echo "  (freeing port 7432: killing PID(s) $pids)"
    for pid in $pids; do
      powershell -NoProfile -Command "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
    done
    sleep 1
  fi
}

# A handful of sweeps genuinely need the REAL ai-backend, not the
# lightweight mock-marketplace-backend.js (confirmed per-sweep by reading
# each one's own header comment, not assumed from a grep hit): their whole
# point is proving real backend behavior (actual ~/.catalase persistence,
# the real detect_hardware()+ollama.list_models() round-trip, a real
# rejected test-key call), which a mock would prove nothing about. Dev-mode
# launches never auto-start this (main/aiBackend.js's startBundledBackend()
# is a deliberate no-op when app.isPackaged is false), so these sweeps
# previously only "passed" by accident when some unrelated process happened
# to already be squatting port 7432 -- otherwise every scenario times out
# waiting on a backend that was never going to answer. Start it explicitly
# for exactly these sweeps, stop it afterward so mock-based sweeps that
# bind port 7432 themselves (sweep-Marketplace-buttons.js and friends) get
# it genuinely free, same as before.
# Full list confirmed by reading each file's ACTUAL CODE (not comments --
# sweep-VCM-shutdown-race.js's own header comment claims it spawns a real
# backend process when the real code never does, and
# sweep-Settings-testkey-fixed.js's header comment references the real
# backend's past behavior while its actual code fully monkey-patches
# global.fetch for every mode including 'normal', needing no live backend
# at all -- both were confirmed by an independent full-file read, not
# grepped from comment text, which is exactly how the VCM one was missed
# the first time).
REAL_BACKEND_SWEEPS="sweep-Marketplace-custom-hide.js sweep-VCM-shutdown-race.js sweep-Editor-buttons.js sweep-RepoMap-list-303-309.js sweep-SessionHistory-main.js sweep-ChatStatus-nosprite.js sweep-EffortLevels-real.js sweep-ChatPanel-busy-queue.js sweep-ChatPanel-cross-session-isolation.js sweep-MCPServers-e2e.js sweep-CustomCommands-a-typing.js"
start_real_backend() {
  (cd "../../packages/ai-backend" && python main.py > "$LOGDIR/_real-backend-stdout.log" 2>&1 &)
  for _ in $(seq 1 20); do
    if powershell -NoProfile -Command "try { (Invoke-WebRequest -Uri 'http://127.0.0.1:7432/health' -UseBasicParsing -TimeoutSec 2).StatusCode } catch { exit 1 }" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "  WARNING: real backend did not report healthy within 20s"
}

stop_real_backend() {
  local pids
  pids=$(powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 7432 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique" 2>/dev/null)
  if [ -n "$pids" ]; then
    for pid in $pids; do
      powershell -NoProfile -Command "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
    done
    sleep 1
  fi
}

# Set to 1 around a block of sweeps that already has a real backend
# running for the whole block (Phase B) so run_one's own per-sweep
# free/start logic doesn't tear down and restart it between every sweep.
BACKEND_MANAGED_EXTERNALLY=0

run_one() {
  local s="$1"
  local name="${s%.js}"
  kill_zombies
  if [ "$BACKEND_MANAGED_EXTERNALLY" = "1" ]; then
    : # backend already up for this whole block, left alone
  elif [[ " $REAL_BACKEND_SWEEPS " == *" $s "* ]]; then
    free_port_7432
    start_real_backend
  else
    free_port_7432
  fi
  echo "=== RUN $s ==="
  timeout 420 node "scripts/$s" > "$LOGDIR/$name.log" 2>&1
  local rc=$?
  if [ "$BACKEND_MANAGED_EXTERNALLY" != "1" ] && [[ " $REAL_BACKEND_SWEEPS " == *" $s "* ]]; then
    stop_real_backend
  fi
  local summary
  summary=$(grep -aoE "[0-9]+ PASS[^|]*0 FAIL|[0-9]+ passed, [0-9]+ failed|[0-9]+ scenarios judged, [0-9]+ failures" "$LOGDIR/$name.log" | tail -1)
  local st
  case $rc in
    0) st="PASS";;
    124) st="TIMEOUT";;
    *) st="FAIL";;
  esac
  echo "[$st] $s ${summary:+| $summary}"
}

PHASE="$1"
if [ "$PHASE" = "A" ]; then
  echo "######## PHASE A: backend DOWN ########"
  for s in \
    sweep-Marketplace-buttons.js \
    sweep-Marketplace-delete.js \
    sweep-Marketplace-custom-hide.js \
    sweep-VCM-shutdown-race.js \
    sweep-B3-reconnect-escalation.js \
    sweep-Toast-resizeobserver.js \
    sweep-EmailCapture-optin.js \
    sweep-CrossCutting-net.js \
    sweep-Budget-network-faults.js \
    sweep-Chatimages-network.js \
    sweep-Layout-splitters.js \
    sweep-Layout-panelReorder.js \
    sweep-ChatPrimaryLayout.js \
    sweep-Onboarding-full.js \
    sweep-Terminal-01.js \
    sweep-Editor-gotoline.js \
    sweep-Editor-findreplace.js \
    sweep-Editor-buttons.js \
    sweep-FileTree-CreateFile-1-18.js \
    sweep-RepoMap-list-303-309.js \
    sweep-CrossCutting-paths.js \
    sweep-Workspace-newproject-close.js \
    sweep-SessionHistory-main.js \
    sweep-ChatStatus-nosprite.js \
    sweep-v101-fixes.js \
    sweep-AgentOffice-idle.js \
    sweep-Settings-apikey-delete.js \
    sweep-Settings-testkey-fixed.js \
  ; do run_one "$s"; done
  echo "######## PHASE A DONE ########"
elif [ "$PHASE" = "B" ]; then
  echo "######## PHASE B: backend UP ########"
  kill_zombies
  free_port_7432
  start_real_backend
  BACKEND_MANAGED_EXTERNALLY=1
  for s in \
    sweep-EffortLevels-real.js \
    sweep-ChatPanel-busy-queue.js \
    sweep-ChatPanel-cross-session-isolation.js \
    sweep-MCPServers-e2e.js \
    sweep-CustomCommands-a-typing.js \
  ; do run_one "$s"; done
  BACKEND_MANAGED_EXTERNALLY=0
  stop_real_backend
  echo "######## PHASE B DONE ########"
fi
