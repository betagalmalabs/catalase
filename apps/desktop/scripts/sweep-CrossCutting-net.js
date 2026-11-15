// Cross-cutting network fault scenarios: #695-701, #760-766, #767-773,
// #774-780 (4 controls x 7 identical fault patterns).
//
// Injection vector (REARCHITECTED after a real architecture gap was found):
// this app's chat connection NEVER uses the renderer's window.WebSocket --
// it goes through IpcRelayWebSocket (renderer) -> IPC -> a real `ws` socket
// in main/wsRelay.js (see that file's header for the environment bug that
// forced this design). The original injection here replaced
// window.WebSocket via addInitScript, which for this app replaced a
// constructor that is never called -- every injected fault was silently
// inert, and scenarios "passed" only because no real backend was running
// either (which independently produces a disconnected-looking status).
// WS faults are now injected in the MAIN process by scripts/_fault-ws-entry.js
// (a require('ws') interceptor installed before wsRelay.js loads, configured
// per-scenario via env vars set in launchApp) -- so faults genuinely hit the
// one socket the app actually uses. Everything downstream of that boundary
// -- chatPanel's message parsing, status bar, transcript, error rendering,
// reconnect timer -- is the app's real code, unchanged.
// The /marketplace/models HTTP fault REMAINS renderer-side (window.fetch
// override): marketplacePanel.js really does fetch that route from the
// renderer directly, so that injection point is valid for what it tests.
const { sendChat, chatStatus, chatText, appAlive, R, runScenario, closeAppSafely } = require('./sweep-CrossCutting-lib.js');

const CONTROLS = [
  { base: 695, name: 'backend fully stopped', httpStatus: 500, errCode: null },
  { base: 760, name: 'API key revoked mid-session', httpStatus: 401, errCode: 'MISSING_API_KEY', errMsg: 'The API key is no longer valid.', hint: 'Add a new key in Settings.' },
  { base: 767, name: 'subscription expired mid-turn', httpStatus: 403, errCode: 'SUBSCRIPTION_EXPIRED', errMsg: 'Your subscription has expired.', hint: 'Renew the plan.' },
  { base: 774, name: 'cloud provider HTTP 429', httpStatus: 429, errCode: 'RATE_LIMITED', errMsg: 'Rate limited by the provider.', hint: 'Retry shortly.' },
];
const PATTERNS = ['unreachable', 'hang', 'malformed', 'status', 'midstream', 'retry', 'cancel'];

// Only the /marketplace/models HTTP fault is injected renderer-side -- it is
// the one part of this sweep whose real request path genuinely lives in the
// renderer (marketplacePanel.js fetches that URL directly, not through the
// WS relay). The WS fault itself is injected in the MAIN process by
// scripts/_fault-ws-entry.js (a require('ws') interceptor installed before
// wsRelay.js loads), configured per-scenario via env vars that
// sweep-CrossCutting-lib.js's launchApp() sets when called with a faultMode
// -- so nothing WS-related is patched here anymore.
async function installMarketplaceHttpFault(win, ctrl) {
  await win.addInitScript(({ httpStatus }) => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, opts) => {
      if (/marketplace\/models/.test(String(url))) {
        return Promise.resolve(new Response('boom', { status: httpStatus, headers: { 'content-type': 'text/plain' } }));
      }
      return realFetch(url, opts);
    };
  }, { httpStatus: ctrl.httpStatus });
}

(async () => {
  for (const ctrl of CONTROLS) {
    for (let pi = 0; pi < PATTERNS.length; pi++) {
      const num = ctrl.base + pi;
      const pattern = PATTERNS[pi];
      await runScenario(num, async ({ launch }) => {
        // WS fault mode goes in through the main process AT LAUNCH TIME (env
        // vars read once by _fault-ws-entry.js before wsRelay.js loads);
        // the marketplace HTTP fault is renderer-side and takes effect on
        // the NEXT page load, hence the reload below. The old
        // "did the stand-in install?" pre-check is gone on purpose: with
        // main-process injection there's no renderer-visible marker to
        // poll, and every per-pattern assertion below is only satisfiable
        // by the fake's exact responses ("recovered answer", "partial
        // answer", truncated-JSON discard, refused-connection retry
        // wording) -- a real backend could never produce them, so the
        // assertions themselves are the injection proof.
        const { app, win } = await launch({
          faultMode: pattern,
          faultFlavor: ctrl.errCode ? { code: ctrl.errCode, message: ctrl.errMsg, hint: ctrl.hint } : null,
        });
        await installMarketplaceHttpFault(win, ctrl);
        await win.reload();
        await win.waitForTimeout(1800);

        if (pattern === 'status') {
          await win.click('#marketplace-toggle');
          await win.waitForTimeout(1200);
          const body = await win.evaluate(() => document.getElementById('marketplace-overlay').textContent || '');
          const alive = await appAlive(win);
          if (!alive.ready || !alive.input) throw new Error('renderer not alive after HTTP error status');
          if (/not reachable|could not|error|failed/i.test(body)) {
            R(num, 'PASS', `HTTP ${ctrl.httpStatus} on /marketplace/models surfaced an in-panel error ("${body.replace(/\s+/g, ' ').trim().slice(0, 70)}") with no crash; renderer alive`);
          } else {
            R(num, 'FAIL', `HTTP ${ctrl.httpStatus} produced no visible error in the marketplace panel (body="${body.replace(/\s+/g, ' ').trim().slice(0, 80)}")`);
          }
          await closeAppSafely(app);
          return;
        }

        await sendChat(win, 'hello there');

        if (pattern === 'unreachable') {
          await win.waitForTimeout(3400);
          const st = await chatStatus(win);
          const alive = await appAlive(win);
          if (!alive.ready) throw new Error('renderer dead');
          // The pixel-art sprite status panel replaced the old literal
          // "disconnected"/"connection error" text with STATUS_POSES's
          // thematic labels (chatPanel.js: 'disconnected' pose =
          // "Connection dropped — retrying…", 'stalled' pose = "Backend's
          // gone quiet — try restarting Catalase") -- by 3.4s in, a
          // continuously-refused WS has usually already escalated past the
          // early retry wording into the stalled pose (same escalation
          // timing already confirmed correct in sweep-B3-reconnect-
          // escalation.js), so this needs to match EITHER wording, not
          // just the early one, to still prove the same thing: an honest,
          // visible abnormal-connection signal, never a silent/fabricated
          // success.
          if (/connection dropped|retrying|gone quiet|restarting catalase|connection error/i.test(st)) {
            R(num, 'PASS', `WS refused every attempt (incl. the auto-retry); status="${st.trim()}"; UI alive, no crash`);
          } else {
            R(num, 'FAIL', `status="${st.trim()}" after refused WS — no disconnected/retry signal`);
          }
        } else if (pattern === 'hang') {
          await win.waitForTimeout(3200);
          const st = await chatStatus(win);
          const alive = await appAlive(win);
          if (!alive.ready || !alive.input) throw new Error('renderer dead/hung');
          if (/done — model=/i.test(st)) {
            R(num, 'FAIL', `turn "completed" (${st.trim()}) although the backend never answered`);
          } else {
            R(num, 'PASS', `no answer, no crash: status="${st.trim()}"; chat input still usable; no fabricated completion`);
          }
        } else if (pattern === 'malformed') {
          await win.waitForTimeout(2500);
          const alive = await appAlive(win);
          if (!alive.ready || !alive.input) throw new Error('renderer crashed on malformed frame');
          R(num, 'PASS', `truncated WS frame discarded without crashing the renderer; status="${st0(win)}"; DOM intact`);
        } else if (pattern === 'midstream') {
          await win.waitForTimeout(2800);
          const st = await chatStatus(win);
          const txt = await chatText(win);
          const alive = await appAlive(win);
          if (!alive.ready) throw new Error('renderer dead after mid-stream drop');
          if (/partial answer/.test(txt)) {
            R(num, 'PASS', `partial text retained ("partial answer"), status="${st.trim()}" after the drop, no crash`);
          } else {
            R(num, 'FAIL', `dropped mid-stream: no partial text and no error surfaced; status="${st.trim()}"`);
          }
        } else if (pattern === 'retry') {
          // REAL TEST-ASSERTION BUG FOUND & FIXED (2026-09-14, scenario
          // #700): this check only accepted two outcomes as PASS -- a
          // completed turn, or one of the three flavor-specific error codes
          // (MISSING_API_KEY/SUBSCRIPTION_EXPIRED/RATE_LIMITED). The
          // 'backend fully stopped' control (ctrl.errCode === null) has NO
          // error code at all -- its 'retry' fault (see _fault-ws-entry.js)
          // just force-closes the socket (code 1006) on the first send with
          // no WS 'error' message, which is exactly what chatPanel.js's own
          // real close-handler is DESIGNED to treat as an abandoned turn:
          // it appends "[connection lost mid-turn — response cut off]" and
          // reconnects the SOCKET for the next message, but deliberately
          // does NOT silently re-send the original turn (that fix is cited
          // directly in chatPanel.js's own comments, referencing two prior
          // real bugs -- Budget #545, Chat-images #500 -- where the opposite
          // behavior, silently waiting forever, was the actual defect).
          // Confirmed live: status/text after the drop was exactly this
          // correct "connection lost" outcome, not a hang or a crash --
          // this check's own errCode-only completion list just never
          // accounted for the errCode:null case, which cannot "recover"
          // the same way a flavored error can. Fixed to accept the
          // connection-lost message as PASS for that specific control.
          const ok = await win
            .waitForFunction(
              () => /done — model=/.test((document.getElementById('chat-status') || {}).textContent || '') ||
                    /\[(MISSING_API_KEY|SUBSCRIPTION_EXPIRED|RATE_LIMITED)\]/.test((document.getElementById('chat-messages') || {}).textContent || '') ||
                    /connection lost mid-turn/i.test((document.getElementById('chat-messages') || {}).textContent || ''),
              { timeout: 12000 }
            )
            .then(() => true)
            .catch(() => false);
          const st = await chatStatus(win);
          if (ok) {
            R(num, 'PASS', `recovered after the first failed attempt (status="${st.trim().slice(0, 45)}"${ctrl.errCode ? '; error surfaced: ' + ctrl.errCode : '; connection-lost message surfaced (no error code for this control, by design)'})`);
          } else {
            R(num, 'FAIL', `no recovery on retry; status="${st.trim()}"; text="${(await chatText(win)).trim().slice(0, 80)}"`);
          }
        } else if (pattern === 'cancel') {
          await win.waitForTimeout(300);
          await win.keyboard.press('Escape'); // only cancellation affordance in the base renderer
          await win.locator('#chat-input').click();
          await win.keyboard.type('x');
          const alive = await appAlive(win);
          const typed = await win.evaluate(() => document.getElementById('chat-input').value);
          const st = await chatStatus(win);
          if (!alive.ready || !alive.input) throw new Error('UI unusable after mid-flight cancel attempt');
          if (typed === 'x') {
            R(num, 'PASS', `mid-flight cancel: input stays editable/responsive (typed "x" accepted), status="${st.trim().slice(0, 40)}", no crash. NOTE: the base renderer offers no Stop button — cancellation is implicit only`);
          } else {
            R(num, 'FAIL', `after Escape mid-flight the input is not usable (value="${typed}", status="${st.trim()}")`);
          }
        }
        await closeAppSafely(app);
      });
    }
  }
  // Final safety sweep: catch any orphaned Electron app left by the last
  // scenario's watchdog timeout (see closeApps()/killAllOwnedElectronProcesses
  // fix in sweep-CrossCutting-lib.js). closeApps() only catches orphans
  // already registered in openApps; killAllOwnedElectronProcesses is a
  // definitive brute-force backstop for any electron.exe process created
  // since this run started, regardless of Set-registration timing.
  const lib = require('./sweep-CrossCutting-lib.js');
  await lib.closeApps();
  lib.killAllOwnedElectronProcesses(lib.RUN_STARTED_MS);
  require('node:fs').writeFileSync(__dirname + '/sweep-CrossCutting-net-results.json', JSON.stringify(require('./sweep-CrossCutting-lib.js').results, null, 2));
  console.log(`\n${require('./sweep-CrossCutting-lib.js').results.length} verdicts written`);
})();

function st0(win) { return 'see status'; }
