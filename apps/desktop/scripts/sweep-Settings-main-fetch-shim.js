// Catalase — main-process fetch interceptor for the Settings network sweep.
// Loaded via NODE_OPTIONS="--require <this file>" when launching Electron
// under Playwright, so it runs INSIDE the main process before main.js's own
// `fetch('http://127.0.0.1:7432/settings/test-key', ...)` call ever
// executes.
//
// Why this exists instead of a real HTTP server on 7432: this machine runs
// several sibling test sweeps concurrently and port 7432 is a shared,
// contended resource across all of them (confirmed live during this run --
// other areas' sweeps bind/release it constantly, causing EADDRINUSE races).
// Patching the main process's OWN fetch implementation (undici, same
// engine as Node's/Electron main's global fetch) lets this sweep simulate
// every network-boundary condition for settings:testKey without touching
// the shared port at all.
//
// Design: undici's MockAgent interceptors are matched once and then either
// consumed (default) or kept forever (.persist()) -- there's no "re-evaluate
// this reply based on live state" primitive for a single registration. So
// instead of one persistent interceptor with internal branching, this shim
// polls a small on-disk state file (path via CATALASE_SWEEP_STATE) every
// 50ms and keeps exactly ONE non-persisted interceptor registered at a time,
// re-registering it whenever the desired mode changes. The test driver
// writes the next mode to that file, waits briefly for the poll to pick it
// up, then clicks Test in the UI.
const fs = require('node:fs');
const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = require('undici');

const STATE_PATH = process.env.CATALASE_SWEEP_STATE;
if (!STATE_PATH) {
  // Not running under the sweep -- leave real networking untouched.
  module.exports = {};
} else {
  const realDispatcher = getGlobalDispatcher();

  function readMode() {
    try {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')).testKey || 'normal';
    } catch {
      return 'normal';
    }
  }

  // A stale interceptor from a previous mode would silently keep matching
  // forever (MockPool has no "remove interceptor" API), so instead of
  // reusing one MockAgent and layering registrations on top of each other,
  // each mode change throws the WHOLE agent away and builds a brand new one
  // with exactly one interceptor registered -- guaranteeing the previous
  // mode's reply can never be matched again.
  function buildAgentFor(mode) {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get('http://127.0.0.1:7432');
    const interceptor = pool.intercept({ path: '/settings/test-key', method: 'POST' });
    let scope;
    if (mode === 'unreachable') {
      scope = interceptor.replyWithError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7432'), { code: 'ECONNREFUSED' }));
    } else if (mode === 'hang') {
      scope = interceptor.reply(200, JSON.stringify({ ok: true, model: 'anthropic-test-model' })).delay(120000);
    } else if (mode === 'bad-status') {
      scope = interceptor.reply(503, 'Service Unavailable');
    } else if (mode === 'malformed') {
      scope = interceptor.reply(200, '{"ok": true, "mod');
    } else if (mode === 'error-event') {
      scope = interceptor.reply(200, JSON.stringify({ ok: false, error: { code: 'INVALID_KEY', message: 'The provided API key was rejected by the provider.' } }));
    } else {
      scope = interceptor.reply(200, JSON.stringify({ ok: true, model: 'anthropic-test-model' }));
    }
    scope.persist(); // this agent only ever serves ONE mode for its whole lifetime, so persisting within it is safe
    return agent;
  }

  let lastMode = null;
  function tick() {
    const mode = readMode();
    if (mode !== lastMode) {
      setGlobalDispatcher(buildAgentFor(mode));
      lastMode = mode;
    }
  }
  tick();
  const timer = setInterval(tick, 50);
  timer.unref(); // never keep the process alive on its own

  process.on('exit', () => {
    try { setGlobalDispatcher(realDispatcher); } catch {}
  });

  module.exports = {};
}
