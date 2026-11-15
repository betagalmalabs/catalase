// Agent-mode validation of the two things the plain-chat run could not cover:
//
//   A1  injection_applied fires        -> chip reaches "added to this turn"
//       (proves the per-round drain in _handle_agent_chat actually runs,
//        i.e. the context lands in the RUNNING turn, not the next one)
//   A2  cancel_turn takes the SURGICAL path, not the socket-close fallback
//       (turn_cancelled {cancelled:true} comes back and the socket stays open)
const { launchApp, makeWorkspace, waitForBackend, waitForModel } = require('./lib/harness');

const results = [];
const pass = (id, m) => { results.push('PASS'); console.log(`PASS ${id}: ${m}`); };
const fail = (id, m) => { results.push('FAIL'); console.error(`FAIL ${id}: ${m}`); };
const info = (m) => console.log(`  .. ${m}`);

(async () => {
  const workspaceRoot = makeWorkspace('catalase-agent', ['alpha.js', 'beta.js', 'gamma.js']);
  const app = await launchApp({ workspaceRoot });
  const window = await app.firstWindow();
  window.on('dialog', (d) => d.accept().catch(() => {}));
  await window.waitForLoadState('domcontentloaded');
  await window.locator('#editor .monaco-editor').first().waitFor({ timeout: 30000 });
  if (!(await waitForBackend(window))) info('backend not Connected after 120s; continuing anyway');
  if (!(await waitForModel(window, ['gemma4']))) info('gemma4 never appeared in the model list');

  // Agent mode + auto-approve so the loop runs several rounds unattended.
  const setup = await window.evaluate(() => {
    const sel = document.querySelector('#model-selector');
    const opt = Array.from(sel.options).find((o) => (o.dataset.modelId || o.value || '').includes('gemma4'));
    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const m = document.querySelector('#chat-mode');
    if (m) { m.value = 'agent'; m.dispatchEvent(new Event('change', { bubbles: true })); }
    const p = document.querySelector('#chat-agent-permission-mode');
    if (p) {
      const auto = Array.from(p.options).find((o) => o.value === 'edit_automatically') || Array.from(p.options).find((o) => o.value === 'auto');
      if (auto) { p.value = auto.value; p.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    return { model: opt ? opt.value : null, mode: m ? m.value : null, perm: p ? p.value : null };
  });
  info(`setup: ${JSON.stringify(setup)}`);

  // Tap the socket so we can see turn_cancelled and prove the surgical path.
  await window.evaluate(() => {
    window.__frames = [];
    const relay = window.catalase && window.catalase.wsRelay;
    if (relay) relay.onEvent((p) => {
      if (p && p.type === 'message') {
        try { const d = JSON.parse(p.data); window.__frames.push(d); } catch {}
      }
    });
  });

  const run = await window.evaluate(async () => {
    const input = document.querySelector('#chat-input');
    const form = document.querySelector('#chat-form');
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const setText = (t) => { input.value = t; input.dispatchEvent(new Event('input', { bubbles: true })); };

    setText('List the files in this folder, then read each one and summarise it.');
    submit();

    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      if (window.__catalaseIsBusy()) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!window.__catalaseIsBusy()) return { busy: false };

    setText('ALSO: mention PINEAPPLE when you are done.');
    submit();
    const chip = document.querySelector('.chat-inject-chip');
    return { busy: true, chipPresent: !!chip, chipStatus: chip ? chip.querySelector('.chat-inject-chip-status')?.textContent : null };
  });

  if (!run.busy) { fail('A0', 'agent session never became busy'); }
  else {
    info(`injected: ${JSON.stringify(run)}`);

    // A1: wait for the per-round drain to apply it. Generous budget: the
    // drain can only run at the TOP of round 2, so this must outlast a full
    // first LLM call plus a tool round-trip. a gemma4 model with thinking takes
    // well over a minute per call (e4b) or tens of seconds (e2b), and a 30s budget previously expired
    // inside round 1 and was misread as "the drain never fired".
    let applied = false, status = null;
    for (let i = 0; i < 240; i++) {
      const s = await window.evaluate(() => {
        const c = document.querySelector('.chat-inject-chip');
        return {
          applied: !!document.querySelector('.chat-inject-chip-applied'),
          status: c ? c.querySelector('.chat-inject-chip-status')?.textContent : null,
          rounds: document.querySelectorAll('.tool-call-card, [class*="tool-call"]').length,
          busy: window.__catalaseIsBusy(),
        };
      });
      applied = s.applied; status = s.status;
      if (applied) break;
      if (!s.busy) { info(`turn ended after ${i} polls without applying (rounds seen: ${s.rounds})`); break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (applied) pass('A1', `chip reached "added to this turn" — per-round drain ran (status="${status}")`);
    else {
      const shape = await window.evaluate(() => {
        const counts = {};
        for (const f of window.__frames || []) counts[f.type] = (counts[f.type] || 0) + 1;
        const err = (window.__frames || []).filter((f) => f.type === 'error').map((f) => `${f.code}: ${f.message}`);
        return { counts, err };
      });
      fail('A1', `chip never reached applied state (status="${status}")`);
      info(`turn shape: ${JSON.stringify(shape.counts)}`);
      if (shape.err.length) info(`errors: ${JSON.stringify(shape.err)}`);
      const rounds = (shape.counts.tool_call_proposed || 0);
      info(rounds === 0
        ? 'no tool calls -> the agent loop ran ONE round and broke out; there was no second LLM call for a mid-turn drain to attach to'
        : `${rounds} tool call(s) -> multiple rounds DID run, so the drain should have fired: this is a real defect`);
    }

    // A2: surgical cancel.
    const stillBusy = await window.evaluate(() => window.__catalaseIsBusy());
    if (!stillBusy) {
      info('A2: turn already finished before cancel could be tested');
    } else {
      await window.evaluate(() => { window.__frames.length = 0; document.getElementById('xe-stop-btn')?.click(); });
      await new Promise((r) => setTimeout(r, 3000));
      const verdict = await window.evaluate(() => ({
        cancelFrames: (window.__frames || []).filter((f) => f.type === 'turn_cancelled'),
        wsState: window.__catalaseWS ? window.__catalaseWS.readyState : null,
      }));
      const surgical = verdict.cancelFrames.some((f) => f.cancelled === true);
      if (surgical && verdict.wsState === 1) pass('A2', 'turn_cancelled{cancelled:true} and socket still OPEN — surgical cancel, no reconnect');
      else fail('A2', `not surgical: frames=${JSON.stringify(verdict.cancelFrames)} wsState=${verdict.wsState} (1=OPEN, 3=CLOSED means it fell back to closing the socket)`);
    }
  }

  await app.close();
  const failed = results.filter((r) => r === 'FAIL').length;
  console.log(`\n--- ${results.filter((r) => r === 'PASS').length} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('crashed:', e); process.exit(1); });
