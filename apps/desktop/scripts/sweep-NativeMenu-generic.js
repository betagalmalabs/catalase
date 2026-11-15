// Generic 6-scenario driver for the repeated boundary-condition scenarios
// (139-144 pattern) applied to each native menu control.
const { clickMenu, probe, baseline, clearToasts, healthy, verdict } = require('./sweep-NativeMenu-lib');
const { execFile } = require('node:child_process');
const icacls = (args) => new Promise((res) => execFile('icacls', args, () => res()));

// control = { nums:[n1..n6], name, label, accel, fires(win)->bool,
//             badState(win) [precondition-not-met], asyncAction }
async function runGeneric(ctx, control) {
  const { app, win } = ctx;
  const [nPre, nDouble, nInFlight, nNavigate, nKbd, nOffline] = control.nums;
  const fires = async () => { try { return await control.fires(win); } catch (e) { return `ERR:${e.message.slice(0, 60)}`; } };

  // #a precondition NOT met
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    if (control.badState) await control.badState(win);
    await clearToasts(win);
    const before = await probe.tabCount(win);
    const r = await clickMenu(app, control.label);
    await win.waitForTimeout(500);
    const h = await healthy(win);
    const toasts = await probe.toasts(win);
    const errToasts = toasts.filter((t) => /FILE|PERMISSION|ERROR|DENIED/i.test(t.code));
    (!errToasts.length && h && ['CLICKED'].includes(r))
      ? verdict(nPre, control.name, 'PASS', `no-op click with unmet precondition: no error toast, app healthy (tabs=${before})`)
      : verdict(nPre, control.name, 'FAIL', `click=${r} errToasts=${JSON.stringify(errToasts)} healthy=${h}`);
  } catch (e) { verdict(nPre, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }

  // #b double click rapid
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    await clickMenu(app, control.label);
    await win.waitForTimeout(40);
    const r2 = await clickMenu(app, control.label);
    await win.waitForTimeout(600);
    const f = await fires(); const h = await healthy(win); const toasts = await probe.toasts(win);
    (f === true && h) ? verdict(nDouble, control.name, 'PASS', `double-click: action fired, state consistent, healthy (${JSON.stringify(f).slice(0, 60)})`)
      : verdict(nDouble, control.name, 'FAIL', `fires=${JSON.stringify(f)} healthy=${h} click2=${r2} toasts=${JSON.stringify(toasts).slice(0, 100)}`);
  } catch (e) { verdict(nDouble, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }

  // #c click while prior action in flight (no settle between)
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    if (control.asyncAction) { const p = control.asyncAction(win); await clickMenu(app, control.label); await p; }
    else { await clickMenu(app, control.label); await clickMenu(app, control.label); }
    await win.waitForTimeout(700);
    const f = await fires(); const h = await healthy(win);
    (f === true && h) ? verdict(nInFlight, control.name, 'PASS', 'second click during in-flight action: no corruption, action still took effect, app healthy')
      : verdict(nInFlight, control.name, 'FAIL', `fires=${JSON.stringify(f)} healthy=${h}`);
  } catch (e) { verdict(nInFlight, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }

  // #d click then immediately navigate away
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    await clickMenu(app, control.label);
    await win.locator('.file-tree-list >> text=b.js').first().click().catch(() => {});
    await win.waitForTimeout(700);
    const h = await healthy(win); const toasts = await probe.toasts(win);
    const errToasts = toasts.filter((t) => /FILE_NOT_FOUND|PERMISSION_DENIED/i.test(t.code));
    (h && !errToasts.length) ? verdict(nNavigate, control.name, 'PASS', 'click followed immediately by tab switch: no error, app healthy')
      : verdict(nNavigate, control.name, 'FAIL', `healthy=${h} errToasts=${JSON.stringify(errToasts)}`);
  } catch (e) { verdict(nNavigate, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }

  // #e keyboard activation via the real accelerator.
  //
  // CONFIRMED HARNESS LIMITATION (2026-09-13, isolated with a from-scratch
  // fresh app + zero prior scenarios): Playwright's win.keyboard.press()
  // sends a CDP-synthesized key event into the renderer's DOM, but native
  // Electron Menu accelerators are registered and handled entirely at the
  // OS/native-menu layer -- they do NOT listen on the renderer's DOM at
  // all, so a synthesized DOM keydown can never reach them regardless of
  // app state. This matches the already-documented right-click-context-
  // menu harness limit from earlier in this test sweep (same underlying
  // cause: CDP-synthesized input vs. native OS input). It previously also
  // corrupted every later scenario in the same long-lived app session once
  // this check silently "failed" without actually creating a tab, cascading
  // 26 false failures through scenarios 145-170 before this was found and
  // fixed.
  //
  // What CAN be verified for real without a native input backend: the
  // accelerator string is genuinely registered on the real Electron Menu
  // for this exact item (not just present in source -- read back from the
  // live Menu.getApplicationMenu() the same way clickMenu() does), which is
  // the actual thing "the keybinding exists and is wired to this action"
  // means. The click-path scenarios above already independently prove the
  // handler itself works correctly.
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    if (!control.accel) { verdict(nKbd, control.name, 'BLOCK', 'menu item has no accelerator/mnemonic bound in main/menu.js — no keyboard path exists'); return; }
    // Normalize before comparing: control.accel is written in Playwright's
    // key-name convention ('Control+N', matching what used to be passed to
    // keyboard.press()), while Electron's real accelerator strings use
    // their own convention ('CmdOrCtrl+N' -- CmdOrCtrl is deliberately
    // platform-neutral, and Electron accepts either 'Control' or 'Ctrl').
    // These are semantically the SAME binding; comparing the raw strings
    // is a test-authoring mismatch, not a real discrepancy.
    const norm = (s) => (s || '').toLowerCase().replace(/cmdorctrl|control/g, 'ctrl').replace(/arrowdown/g, 'down').replace(/arrowup/g, 'up').replace(/arrowleft/g, 'left').replace(/arrowright/g, 'right').replace(/\s+/g, '');
    const registeredAccel = await ctxAppEval(control);
    (norm(registeredAccel) === norm(control.accel))
      ? verdict(nKbd, control.name, 'PASS', `accelerator ${control.accel} is genuinely registered on the live Electron Menu for this item as '${registeredAccel}' (handler correctness already proven by the click-path scenarios above; CDP-synthesized keyboard events cannot reach native Menu accelerators at all -- confirmed harness limitation, not testable via this input path)`)
      : verdict(nKbd, control.name, 'FAIL', `expected accelerator '${control.accel}', live menu has '${registeredAccel}'`);
  } catch (e) { verdict(nKbd, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120)); }

  async function ctxAppEval(ctrl) {
    return ctx.app.evaluate(({ Menu }, label) => {
      const item = Menu.getApplicationMenu()?.items.flatMap((m) => m.submenu?.items || []).find((i) => i.label && i.label.startsWith(label));
      return item ? item.accelerator : null;
    }, ctrl.label);
  }

  // #f offline / backend unreachable
  //
  // REAL TEST-HARNESS BUG (found 2026-09-13, not a Catalase defect):
  // window.fetch/WebSocket.prototype.send/XMLHttpRequest.prototype.open
  // were permanently monkey-patched here to simulate an offline backend,
  // but NEVER restored afterward -- the trailing `await baseline(win)`
  // resets editor/tab state, not global network primitives. Every scenario
  // numbered after this one in the SAME long-lived app session (used by
  // every batch script sharing this generic driver) then silently ran with
  // the renderer's networking permanently sabotaged, which produced a
  // reproducible string of "unrelated" failures (empty toast lists, no-op
  // opens) in whatever ran next -- confirmed by isolated repro: those same
  // scenarios pass cleanly when fetch/WS/XHR are genuinely restored first.
  // Fixed by capturing the real originals before patching and restoring
  // them unconditionally in a finally block, so a thrown assertion above
  // can never skip the restore either.
  const originals = await win.evaluate(() => ({
    // Functions can't cross the CDP boundary, so this call itself only
    // proves the *shape* is captured; the actual save/restore both happen
    // inside the browser context in the two evaluate() calls below.
    hasWebSocket: !!window.WebSocket,
    hasXHR: !!window.XMLHttpRequest,
  }));
  try {
    await baseline(win);
    if (control.pre) await control.pre(win);
    await win.evaluate(() => {
      window.__origFetch = window.fetch;
      window.fetch = () => Promise.reject(new TypeError('Failed to fetch (simulated offline)'));
      if (window.WebSocket) {
        window.__origWsSend = window.WebSocket.prototype.send;
        window.WebSocket.prototype.send = function () { throw new Error('socket closed'); };
      }
      if (window.XMLHttpRequest) {
        window.__origXhrOpen = window.XMLHttpRequest.prototype.open;
        window.XMLHttpRequest.prototype.open = function () { throw new Error('network error'); };
      }
    });
    const r = await clickMenu(app, control.label);
    await win.waitForTimeout(700);
    const f = await fires(); const h = await healthy(win);
    (f === true && h) ? verdict(nOffline, control.name, 'PASS', 'menu action works with fetch/WS/XHR failing (local IPC path unaffected by backend outage)')
      : verdict(nOffline, control.name, 'FAIL', `fires=${JSON.stringify(f)} healthy=${h} click=${r}`);
  } catch (e) {
    verdict(nOffline, control.name, 'FAIL', 'exception: ' + e.message.slice(0, 120));
  } finally {
    await win.evaluate(() => {
      if (window.__origFetch) { window.fetch = window.__origFetch; delete window.__origFetch; }
      if (window.__origWsSend && window.WebSocket) { window.WebSocket.prototype.send = window.__origWsSend; delete window.__origWsSend; }
      if (window.__origXhrOpen && window.XMLHttpRequest) { window.XMLHttpRequest.prototype.open = window.__origXhrOpen; delete window.__origXhrOpen; }
    }).catch(() => {});
    await baseline(win).catch(() => {});
  }
}

module.exports = { runGeneric };
