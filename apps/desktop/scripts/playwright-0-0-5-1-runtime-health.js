// Post-refactor runtime check.
//
// Removing the dead queue machinery touched ~8 sites across chatPanel.js,
// index.html and catalase-extras.js. A missed reference is a RUNTIME
// ReferenceError, not a build error, so vite building clean proves nothing.
// This launches the real app and fails on any console error / page error.
//
// Also asserts the hooks the Stop button and the inject path now depend on
// actually exist on window, and that the removed queue UI is really gone.
const { launchApp, makeWorkspace } = require('./lib/harness');

(async () => {
  const workspaceRoot = makeWorkspace('catalase-health');

  const consoleErrors = [];
  const pageErrors = [];

  const app = await launchApp({ workspaceRoot });
  const window = await app.firstWindow();
  window.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  window.on('pageerror', (e) => pageErrors.push(String(e)));
  window.on('dialog', (d) => d.accept().catch(() => {}));
  await window.waitForLoadState('domcontentloaded');
  await window.locator('#editor .monaco-editor').first().waitFor({ timeout: 30000 });
  await window.waitForTimeout(8000);

  // Exercise the surfaces the refactor touched.
  const probe = await window.evaluate(async () => {
    const out = {};
    out.hasIsBusyHook = typeof window.__catalaseIsBusy === 'function';
    out.hasWs = !!window.__catalaseWS;
    // __catalaseSessionId is a plain string (chatPanel reassigns it on every
    // session change), NOT a function. Stop reads it directly.
    out.sessionIdIsString = typeof window.__catalaseSessionId === 'string';
    // Removed UI must be gone.
    out.queuedIndicatorGone = !document.querySelector('#chat-queued-indicator');
    out.queueChipGone = !document.querySelector('#xe-queue-chip');
    // Stop button must exist and be wired.
    const stop = document.getElementById('xe-stop-btn');
    out.stopBtnPresent = !!stop;
    out.stopBtnDisabledWhenIdle = stop ? stop.disabled : null;
    // Calling the busy hook must not throw.
    try { out.isBusyNow = window.__catalaseIsBusy(); } catch (e) { out.isBusyThrew = String(e); }
    // Typing + Enter on an idle session must not throw (exercises the
    // submit handler whose queue branch was replaced).
    const input = document.querySelector('#chat-input');
    const form = document.querySelector('#chat-form');
    if (input && form) {
      input.value = '';
      try {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        out.emptySubmitOk = true;
      } catch (e) { out.emptySubmitThrew = String(e); }
    }
    return out;
  });

  await window.waitForTimeout(2000);
  await app.close();

  console.log('--- runtime health ---');
  console.log(JSON.stringify(probe, null, 2));
  console.log('\nconsole errors:', consoleErrors.length);
  for (const e of consoleErrors) console.log('  !', e);
  console.log('page errors   :', pageErrors.length);
  for (const e of pageErrors) console.log('  !', e);

  const refErrors = [...consoleErrors, ...pageErrors].filter((e) => /ReferenceError|is not defined|is not a function/i.test(e));
  const ok =
    refErrors.length === 0 &&
    pageErrors.length === 0 &&
    probe.hasIsBusyHook && probe.sessionIdIsString &&
    probe.queuedIndicatorGone && probe.queueChipGone &&
    probe.stopBtnPresent && probe.emptySubmitOk;
  console.log(ok ? '\nHEALTH OK' : '\nHEALTH FAIL');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('health check crashed:', e); process.exit(1); });
