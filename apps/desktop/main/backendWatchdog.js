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
function createWatchdog({
  check,
  onHung,
  isActive = () => true,
  intervalMs = 15000,
  timeoutMs = 5000,
  threshold = 4,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let timer = null;
  let failures = 0;
  let busy = false;

  async function tick() {
    if (busy) return;
    if (!isActive()) { failures = 0; return; }
    busy = true;
    try {
      const { healthy } = await check(timeoutMs);
      if (healthy) { failures = 0; return; }
      failures += 1;
      if (failures >= threshold) {
        const seen = failures;
        failures = 0;
        stop();
        await onHung(seen);
      }
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    failures = 0;
    timer = setIntervalFn(() => { tick().catch(() => {}); }, intervalMs);
    if (timer && timer.unref) timer.unref(); // never holds the app open
  }

  function stop() {
    if (timer) { clearIntervalFn(timer); timer = null; }
    failures = 0;
  }

  return { start, stop, tick, get failures() { return failures; }, get running() { return timer !== null; } };
}

module.exports = { createWatchdog };
