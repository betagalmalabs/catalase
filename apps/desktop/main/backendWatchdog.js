// Catalase — detects a backend that is ALIVE but no longer answering.
//
// aiBackend.js already respawns a backend whose process EXITS. A process that
// is merely wedged (deadlocked, or stuck after the machine slept) never
// exits, so nothing noticed it: the port stayed taken, every request timed
// out, and the only way out was to restart the whole app. This polls /health
// while the backend is supposed to be ready and, after `threshold`
// consecutive failures, hands it to `onHung` for a kill-and-respawn.
//
// The threshold is deliberately generous (4 x 15 s by default): a backend
// that is briefly busy must never be killed mid-request, and a real hang is
// still recovered within about a minute.
//
// "Not answering" has two very different causes. A deadlocked process answers
// nothing and burns no CPU. A process whose event loop is blocked by real work
// (a long synchronous tool run, a heavy import on a slow machine) answers
// nothing too, but is busy, and killing it throws that work away and starts the
// same work again. `isWorking` (optional, async) says whether the process used
// CPU since its previous call; it is called on every tick so it can keep its own
// baseline. While it says yes, failures do not count toward `threshold`; they
// count toward the much larger `busyThreshold` instead, so a runaway loop is
// still recovered, just later.
function createWatchdog({
  check,
  onHung,
  onBusy = () => {},
  isActive = () => true,
  intervalMs = 15000,
  timeoutMs = 5000,
  threshold = 4,
  isWorking = null,
  busyThreshold = 20,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let timer = null;
  let failures = 0;
  let busyFailures = 0;
  let busy = false;

  async function tick() {
    if (busy) return;
    if (!isActive()) { failures = 0; busyFailures = 0; return; }
    busy = true;
    try {
      const result = await check(timeoutMs);
      const working = isWorking ? await isWorking().catch(() => false) : false;
      if (result.healthy) { failures = 0; busyFailures = 0; return; }
      const reason = result.reason || 'no answer';
      if (working && busyFailures + 1 < busyThreshold) {
        busyFailures += 1;
        failures = 0;
        onBusy(busyFailures, reason);
        return;
      }
      failures += 1;
      if (failures >= threshold || busyFailures + 1 >= busyThreshold) {
        const seen = failures + busyFailures;
        const reasons = { reason, busy: working, busyFailures };
        failures = 0;
        busyFailures = 0;
        stop();
        await onHung(seen, reasons);
      }
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    failures = 0;
    busyFailures = 0;
    timer = setIntervalFn(() => { tick().catch(() => {}); }, intervalMs);
    if (timer && timer.unref) timer.unref(); // never holds the app open
  }

  function stop() {
    if (timer) { clearIntervalFn(timer); timer = null; }
    failures = 0;
    busyFailures = 0;
  }

  return { start, stop, tick, get failures() { return failures; }, get running() { return timer !== null; } };
}

module.exports = { createWatchdog };
