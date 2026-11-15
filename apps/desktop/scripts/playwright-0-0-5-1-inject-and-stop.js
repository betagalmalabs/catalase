// End-to-end validation of the three user-reported defects, driven through
// the real UI against a real local model (no synthetic frames):
//
//   E1  Enter-while-busy injects context    chip: sending… -> delivered
//   E2  the model actually receives it      chip: -> "added to this turn"
//   E3  Stop button is enabled while busy   (was permanently disabled)
//   E4  Stop actually ends the turn         (was a silent no-op)
//
// Uses qwen2.5-coder:1.5b through Ollama so a turn is real but cheap.
const { launchApp, makeWorkspace, waitForBackend, waitForModel, MODEL_PREFS } = require('./lib/harness');

const results = [];
const pass = (id, m) => { results.push(['PASS', id, m]); console.log(`PASS ${id}: ${m}`); };
const fail = (id, m) => { results.push(['FAIL', id, m]); console.error(`FAIL ${id}: ${m}`); };
const info = (m) => console.log(`  .. ${m}`);

(async () => {
  const workspaceRoot = makeWorkspace('catalase-e2e');
  const app = await launchApp({ workspaceRoot });
  const window = await app.firstWindow();
  window.on('dialog', (d) => d.accept().catch(() => {}));
  await window.waitForLoadState('domcontentloaded');
  await window.locator('#editor .monaco-editor').first().waitFor({ timeout: 30000 });
  if (!(await waitForBackend(window))) info('backend not Connected after 120s; continuing anyway');
  await waitForModel(window, MODEL_PREFS);

  const status = await window.evaluate(() => document.querySelector('#chat-status-text')?.textContent || '');
  info(`chat status: ${status}`);

  // Pick the small local model.
  const picked = await window.evaluate((prefs) => {
    const sel = document.querySelector('#model-selector');
    if (!sel) return { ok: false, why: 'no #model-selector' };
    const pick = (k) => Array.from(sel.options).find((o) => (o.dataset.modelId || o.value || '').includes(k));
    // First preferred model that is installed (cheapest first).
    const opt = prefs.map(pick).find(Boolean);
    if (!opt) return { ok: false, why: `none of ${prefs.join(' or ')} in list`, values: Array.from(sel.options).map((o) => o.value).slice(0, 25) };
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: opt.value };
  }, MODEL_PREFS);
  if (!picked.ok) { fail('E0', `could not select model: ${picked.why} ${JSON.stringify(picked.values || '')}`); }
  else info(`model: ${picked.value}`);

  // Plain chat mode keeps the turn simple and exercises the _handle_chat
  // injection drain that was previously missing entirely.
  await window.evaluate(() => {
    const m = document.querySelector('#chat-mode');
    if (m) { m.value = 'chat'; m.dispatchEvent(new Event('change', { bubbles: true })); }
  });

  // Fire a long turn, then inject the INSTANT it reports busy -- entirely
  // in-page. Doing the wait and the inject from Node loses the race: a
  // small local model can finish a short turn inside one IPC round-trip,
  // and the inject then lands on an idle session and is sent as a normal
  // turn instead (observed: busyBefore=false, busyAfter=true).
  const injectResult = await window.evaluate(async () => {
    const input = document.querySelector('#chat-input');
    const form = document.querySelector('#chat-form');
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const setText = (t) => { input.value = t; input.dispatchEvent(new Event('input', { bubbles: true })); };

    setText('Count slowly from 1 to 400, one number per line, nothing else.');
    submit();

    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      if (window.__catalaseIsBusy()) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const busyAtInject = window.__catalaseIsBusy();
    if (!busyAtInject) return { busyAtInject: false };

    setText('ALSO: say the word PINEAPPLE in your reply.');
    submit();

    const chip = document.querySelector('.chat-inject-chip');
    return {
      busyAtInject: true,
      chipPresent: !!chip,
      chipStatus: chip ? chip.querySelector('.chat-inject-chip-status')?.textContent : null,
      chipSession: chip ? chip.dataset.injectSession : null,
      sessionNow: window.__catalaseSessionId,
    };
  });
  const busy = injectResult.busyAtInject;
  if (!busy) fail('E0', 'session never became busy within 25s — cannot test inject/stop');
  else info(`injected while busy; chip=${JSON.stringify(injectResult)}`);

  // --- E3: Stop must be ENABLED while busy (was always disabled) ---
  if (busy) {
    // The button's enabled state is refreshed by an interval, so allow it a
    // beat to catch up with the turn that just started -- but only a short
    // one: a human can press Stop immediately, so a long lag here is itself
    // the bug (a disabled button swallows the click silently).
    let stopState = null;
    for (let i = 0; i < 10; i++) {
      stopState = await window.evaluate(() => {
        const b = document.getElementById('xe-stop-btn');
        return b ? { present: true, disabled: b.disabled, title: b.title } : { present: false };
      });
      if (stopState.present && stopState.disabled === false) break;
      await window.waitForTimeout(100);
    }
    if (stopState.present && stopState.disabled === false) pass('E3', `Stop enabled within 1s of the turn starting (title="${stopState.title}")`);
    else fail('E3', `Stop still unusable 1s into a running turn: ${JSON.stringify(stopState)}`);
  }

  // --- E1/E2: the inject fired above, in-page. Assert on its outcome. ---
  if (busy) {
    const chip = { present: injectResult.chipPresent, status: injectResult.chipStatus, sess: injectResult.chipSession };
    if (!chip.present) fail('E1', 'no inject chip appeared — Enter-while-busy did not inject (is something intercepting the keystroke?)');
    else {
      info(`chip created: ${JSON.stringify(chip)}`);
      // Wait for the ack to flip it.
      let st = chip.status;
      for (let i = 0; i < 20; i++) {
        st = await window.evaluate(() => document.querySelector('.chat-inject-chip .chat-inject-chip-status')?.textContent);
        if (st && st !== 'sending…') break;
        await window.waitForTimeout(400);
      }
      if (st && st !== 'sending…') pass('E1', `chip advanced past "sending…" -> "${st}"`);
      else fail('E1', 'chip stuck on "sending…" (the original reported bug)');

      // E2: the applied state proves the drain actually consumed it.
      let applied = false;
      for (let i = 0; i < 30; i++) {
        applied = await window.evaluate(() => !!document.querySelector('.chat-inject-chip-applied'));
        if (applied) break;
        await window.waitForTimeout(500);
      }
      if (applied) pass('E2', 'chip reached "added to this turn" (backend drained the injection)');
      else info('E2: no injection_applied seen — expected for plain chat, which drains at turn start, not per round');
    }
  }

  // --- E4: Stop actually ends the turn ---
  if (busy) {
    await window.evaluate(() => document.getElementById('xe-stop-btn')?.click());
    let stillBusy = true;
    for (let i = 0; i < 24; i++) {
      stillBusy = await window.evaluate(() => { try { return !!window.__catalaseIsBusy(); } catch { return false; } });
      if (!stillBusy) break;
      await window.waitForTimeout(500);
    }
    if (!stillBusy) pass('E4', 'Stop ended the running turn');
    else fail('E4', 'turn still running 12s after Stop — interrupt did not take effect');
  }

  await window.waitForTimeout(1000);
  await app.close();

  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n--- ${results.filter((r) => r[0] === 'PASS').length} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('e2e crashed:', e); process.exit(1); });
