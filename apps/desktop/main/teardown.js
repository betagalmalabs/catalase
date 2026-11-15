// Catalase — one-shot teardown and its undo.
//
// Everything that must stop before the process exits OR before an update
// installer starts runs through perform(): it runs once and later callers
// share the result. recover() undoes it when the install did not happen (the
// installer failed to start), so the app the user is still looking at has a
// working backend again.
//
// Kept apart from main.js, which needs Electron to load, so the ordering
// rules can be tested on their own:
//   * a perform() that starts while a recovery is running waits for it, so
//     the teardown stops the backend the recovery started instead of racing it;
//   * a teardown that was started before recover() cannot mark the new cycle
//     complete when it finishes late;
//   * a step that throws is logged and the teardown still completes, so the
//     quit that waits on it goes ahead;
//   * a recovery that fails is reported to its caller, and a later perform()
//     is not blocked by it;
//   * a recovery waits for a teardown that is still running (the updater lets
//     the install go ahead after a timeout) before it clears the flags and
//     restarts the backend, so the two never run side by side. That wait is
//     bounded by the steps themselves (the snapshot grace period and the
//     backend's own stop timeouts), and capped at RECOVER_WAIT_MS so a step
//     that hangs cannot keep the backend down for good;
//   * a teardown that recovery gave up on is told so: steps() receives
//     { isCurrent }, which turns false once recover() has started, and the
//     steps skip what is left (see main.js) instead of stopping the backend
//     the recovery just started.
const RECOVER_WAIT_MS = 15000;

function createTeardown({ steps, resume, reset, recoverWaitMs = RECOVER_WAIT_MS }) {
  let promise = null;
  let complete = false;
  let recovering = null;
  let generation = 0; // bumped by recover(): a teardown from an older cycle is no longer current

  function perform() {
    if (promise) return promise;
    const gen = generation;
    const mine = (async () => {
      if (recovering) await recovering.catch(() => {});
      try {
        await steps({ isCurrent: () => generation === gen });
      } catch (err) {
        // A step that throws must not leave the quit (or the install) stuck on
        // a cached rejection: log it and treat the teardown as finished.
        console.error('[teardown] a step failed:', err && err.message ? err.message : err);
      }
      if (promise === mine) complete = true;
    })();
    promise = mine;
    return mine;
  }

  function recover() {
    const running = promise && !complete ? promise : null;
    // Cleared at once so a quit that arrives now starts a new teardown, which
    // waits for this recovery (see perform()).
    promise = null;
    complete = false;
    generation++;
    const run = (async () => {
      if (running) {
        let timer;
        const ceiling = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), recoverWaitMs); });
        const outcome = await Promise.race([running.then(() => 'done', () => 'done'), ceiling]);
        clearTimeout(timer);
        if (outcome === 'timeout') console.warn(`[teardown] a teardown was still running after ${recoverWaitMs} ms; recovering anyway`);
      }
      reset();
      return resume();
    })().finally(() => {
      if (recovering === run) recovering = null;
    });
    recovering = run;
    return run;
  }

  return {
    perform,
    recover,
    get complete() { return complete; },
  };
}

module.exports = { createTeardown };
