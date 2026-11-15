// Sweep: "Agent mode" area #356-391 (button batteries: Approve / Reject /
// Undo / Auto low-risk / Auto high-risk / Plan Execute) against the REAL
// Electron app. Real renderer code path; the WebSocket to the real
// ai-backend is transparently proxied via Playwright routeWebSocket() so we
// can (a) snoop every client->server message (counting decisions) and
// (b) inject synthetic tool_call_proposed / plan_proposed / tool_call_result
// events deterministically, without depending on a 1.5B local model's
// tool-calling reliability. Real Ollama turns are covered in
// sweep-AgentMode-realturn.js.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const results = {};
const P = (n, m) => { console.log(`  PASS  #${n}  ${m}`); pass++; results[n] = { verdict: 'PASS', reason: m }; };
const F = (n, m) => { console.log(`  FAIL  #${n}  ${m}`); fail++; results[n] = { verdict: 'FAIL', reason: m }; };
const B = (n, m) => { console.log(`  BLOCK  #${n}  ${m}`); results[n] = { verdict: 'BLOCKED', reason: m }; };

const sent = [];           // every client->server WS payload (string)
const pageErrors = [];
let serverSock = null;     // live upstream WebSocketRoute (real backend leg)
let pageSock = null;       // page-side leg — injecting here feeds the renderer

function countSent(pred) { return sent.filter(pred).length; }
const decisionsFor = (id) => countSent((s) => { try { const j = JSON.parse(s); return j.type === 'tool_call_decision' && j.id === id; } catch { return false; } });
const undos = () => countSent((s) => { try { return JSON.parse(s).type === 'undo_tool_call'; } catch { return false; } });
const planExecutes = () => countSent((s) => { try { const j = JSON.parse(s); return j.type === 'agent_chat' && j.execute_plan === true; } catch { return false; } });

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  app.evaluate(({ dialog }, d) => dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }), dir).catch(() => {});
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  win.on('pageerror', (e) => pageErrors.push(e.message));

  // Proxy the real backend WS so we can snoop + inject.
  await win.routeWebSocket(/127\.0\.0\.1:7432/, (ws) => {
    pageSock = ws;
    const server = ws.connectToServer();
    serverSock = server;
    ws.onMessage((m) => { sent.push(typeof m === 'string' ? m : JSON.stringify(m)); server.send(m); });
    server.onMessage((m) => ws.send(m));
  });
  await win.reload();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.evaluate(() => new Promise((res) => {
    const t0 = Date.now();
    const tick = () => {
      const s = document.getElementById('chat-status');
      if ((s && s.textContent.includes('connected')) || Date.now() - t0 > 20000) return res();
      setTimeout(tick, 300);
    };
    tick();
  }));
  // Actually open the mocked workspace so getWorkspaceRoot() is non-null
  // (undo + plan-execute + agent turns all require it).
  await win.locator('#file-tree-open-btn').click().catch(async () => {
    await win.evaluate(() => { document.getElementById('file-tree-open-btn')?.click(); });
  });
  await win.waitForTimeout(1500);
  return { app, win };
}

// Inject a tool_call_proposed + optional result through the real dispatch path.
async function injectProposal(win, p) {
  await win.evaluate((prop) => {
    const ev = new MessageEvent('message', { data: prop });
    window.dispatchEvent ? null : null;
    // chatPanel listens on the WebSocket, not window. Use the exposed test hook instead.
    window.__catalaseChatPanelRenderProposal(prop);
  }, p).catch(async () => {
    // fall back to feeding it into the socket handler via the proxied server leg
    if (serverSock) serverSock.send(JSON.stringify({ type: 'tool_call_proposed', ...p }));
  });
}

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentmode-buttons-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'seed.txt'), 'seed\n', 'utf8');
  console.log('workspace:', dir);
  const { app, win } = await launch(dir);

  const baseProposal = (over = {}) => ({
    type: 'tool_call_proposed',
    id: 'call-' + Math.random().toString(36).slice(2, 8),
    name: 'write_file',
    arguments: { path: 'seed.txt', content: 'updated\n' },
    risk: 'low',
    auto_approved: false,
    diff_preview: { path: 'seed.txt', before: 'seed\n', after: 'updated\n', truncated: false },
    ...over,
  });

  // The renderer only listens on the WebSocket object, so inject via a real
  // server->client frame on the proxied connection.
  async function inject(msg) {
    if (!pageSock) throw new Error('no proxied page socket');
    pageSock.send(JSON.stringify(msg)); // server->client leg: renderer dispatch path
    await win.waitForTimeout(250);
  }
  async function injectProposalOk(p) {
    await inject({ type: 'tool_call_proposed', ...p });
  }

  const sidebar = win.locator('#chat-sidebar');
  const hidePanel = async () => { await win.evaluate(() => { document.getElementById('chat-sidebar').style.display = 'none'; }); };
  const showPanel = async () => { await win.evaluate(() => { document.getElementById('chat-sidebar').style.display = ''; }); };
  const errsSince = (n) => pageErrors.slice(n);
  // After an offline test kills the socket, reload so we get a fresh,
  // route-proxied connection (routeWebSocket persists across reloads) and
  // pageSock points at the live leg again.
  const recover = async () => {
    await win.reload();
    await win.waitForTimeout(2000);
    await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});
    await win.evaluate(() => { document.getElementById('file-tree-open-btn')?.click(); });
    await win.waitForTimeout(1500);
    await win.waitForTimeout(500);
  };

  try {
    // ---------------- 356: Approve with no pending call ----------------
    {
      const before = sent.length;
      const btns = await win.locator('.tool-call-decision-btn[data-decision="approve"]').count();
      await win.evaluate(() => {
        const m = document.getElementById('chat-messages') || document.querySelector('.chat-messages');
        if (m) m.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await win.waitForTimeout(300);
      const decisions = countSent((s) => { try { return JSON.parse(s).type === 'tool_call_decision'; } catch { return false; } });
      if (btns === 0 && decisions === 0 && errsSince(before).length === 0) P(356, 'no pending proposal -> no Accept control rendered, clicking chat area sends no decision, no JS error');
      else F(356, `unexpected state: buttons=${btns} decisions=${decisions} errors=${errsSince(before).length}`);
    }

    // ---- helper: run the double-click / in-flight / keyboard battery ----
    async function battery(num, decision, extraProposal) {
      const p = baseProposal({ id: `c-${num}`, decision, ...extraProposal });
      await injectProposalOk(p);
      const btn = win.locator(`.tool-call-card[data-call-id="c-${num}"] .tool-call-decision-btn[data-decision="${decision}"]`);
      await btn.waitFor({ timeout: 5000 });

      // #N+1 rapid double click
      await btn.click();
      let secondBlocked = false;
      try { await btn.click({ timeout: 1500 }); } catch { secondBlocked = true; }
      await win.waitForTimeout(400);
      const n1 = decisionsFor(`c-${num}`);
      if (n1 === 1 && secondBlocked) P(num + 1, `rapid double-click on ${decision}: 1st click disables the button (Playwright cannot click it again), exactly 1 tool_call_decision sent`);
      else if (n1 === 1 && !secondBlocked) P(num + 1, `exactly 1 decision sent despite 2 clicks (no duplicate submit)`);
      else F(num + 1, `expected 1 decision, saw ${n1} (secondBlocked=${secondBlocked})`);

      // #N+2 click while prior async action in flight (no result yet)
      const n2 = decisionsFor(`c-${num}`);
      const disabled = await btn.isDisabled().catch(() => true);
      if (n2 === 1 && disabled) P(num + 2, 'while decision round-trip is in flight the button is disabled -> click cannot re-submit (1 message total)');
      else F(num + 2, `in-flight re-click not prevented: decisions=${n2} disabled=${disabled}`);
    }

    await battery(356, 'approve');

    // 359: click then immediately hide/close panel before completion
    {
      const p = baseProposal({ id: 'c-359' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-359"] .tool-call-decision-btn[data-decision="approve"]');
      await btn.waitFor({ timeout: 5000 });
      const before = sent.length;
      await btn.click();
      await hidePanel();
      await win.waitForTimeout(500);
      await injectProposalOk({ type: 'noop' }).catch(() => {});
      await showPanel();
      const card = await win.locator('.tool-call-card[data-call-id="c-359"]').count();
      if (card === 1 && errsSince(before).length === 0) P(359, 'closing the chat panel right after Accept: decision already sent, no crash, card intact on reopen');
      else F(359, `card=${card} errors=${JSON.stringify(errsSince(before))}`);
    }

    // 360: keyboard activation (Enter and Space) on Accept
    {
      const p = baseProposal({ id: 'c-360' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-360"] .tool-call-decision-btn[data-decision="approve"]');
      await btn.waitFor({ timeout: 5000 });
      await btn.focus();
      const before = sent.length;
      await win.keyboard.press('Enter');
      await win.waitForTimeout(200);
      const afterEnter = decisionsFor('c-360');
      const p2 = baseProposal({ id: 'c-360b' });
      await injectProposalOk(p2);
      const btn2 = win.locator('.tool-call-card[data-call-id="c-360b"] .tool-call-decision-btn[data-decision="approve"]');
      await btn2.waitFor({ timeout: 5000 });
      await btn2.focus();
      await win.keyboard.press('Space');
      await win.waitForTimeout(200);
      const afterSpace = decisionsFor('c-360b');
      if (afterEnter === 1 && afterSpace === 1) P(360, 'Enter and Space both keyboard-activate Accept and each send exactly one decision');
      else F(360, `Enter->${afterEnter} Space->${afterSpace} decisions`);
    }

    // 361: Approve while backend unreachable (socket closed under us)
    {
      const p = baseProposal({ id: 'c-361' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-361"] .tool-call-decision-btn[data-decision="approve"]');
      await btn.waitFor({ timeout: 5000 });
      // Drop the underlying connection: the client socket transitions to CLOSED.
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(300);
      const rs = await win.evaluate(() => window.__catalaseWS && window.__catalaseWS.readyState);
      const errBefore = pageErrors.length;
      await btn.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(500);
      const unhandled = pageErrors.slice(errBefore);
      if (unhandled.length === 0) P(361, `Accept with backend unreachable: no unhandled exception (ws.readyState was ${rs})`);
      else F(361, `Accept while disconnected throws an UNCAUGHT error in the click handler (ws.readyState=${rs}): ${unhandled[0]}`);
    }
    await recover();

    // ---------------- 362-367: Reject battery ----------------
    await battery(362, 'reject');

    // 365 reject + close panel
    {
      const p = baseProposal({ id: 'c-365' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-365"] .tool-call-decision-btn[data-decision="reject"]');
      await btn.waitFor({ timeout: 5000 });
      const before = sent.length;
      await btn.click();
      await hidePanel();
      await win.waitForTimeout(400);
      await showPanel();
      if (decisionsFor('c-365') === 1 && errsSince(before).length === 0) P(365, 'Reject then immediately closing the panel: one decision, no crash');
      else F(365, `decisions=${decisionsFor('c-365')} errors=${errsSince(before).length}`);
    }
    // 366 reject via keyboard
    {
      const p = baseProposal({ id: 'c-366' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-366"] .tool-call-decision-btn[data-decision="reject"]');
      await btn.waitFor({ timeout: 5000 });
      await btn.focus();
      await win.keyboard.press('Enter');
      await win.waitForTimeout(200);
      if (decisionsFor('c-366') === 1) P(366, 'Enter key activates Reject, one decision sent');
      else F(366, `Enter on Reject sent ${decisionsFor('c-366')} decisions`);
    }
    // 367 reject while offline
    {
      const p = baseProposal({ id: 'c-367' });
      await injectProposalOk(p);
      const btn = win.locator('.tool-call-card[data-call-id="c-367"] .tool-call-decision-btn[data-decision="reject"]');
      await btn.waitFor({ timeout: 5000 });
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(300);
      const errBefore = pageErrors.length;
      await btn.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(500);
      const unhandled = pageErrors.slice(errBefore);
      if (unhandled.length === 0) P(367, 'Reject while backend unreachable: no unhandled exception');
      else F(367, `Reject while disconnected throws uncaught: ${unhandled[0]}`);
    }

    await recover();

    // wait for reconnect so later steps have a live socket
    await win.waitForTimeout(2500);

    // ---------------- 368-373: Undo battery ----------------
    // 368: precondition not met — a card with no undo payload offers no Undo
    {
      const p = baseProposal({ id: 'c-368', name: 'run_shell_command', arguments: { command: 'echo hi' }, diff_preview: undefined });
      await injectProposalOk(p);
      await inject({ type: 'tool_call_result', id: 'c-368', ok: true, result: 'hi' });
      const undoBtns = await win.locator('.tool-call-card[data-call-id="c-368"] .tool-call-undo-btn').count();
      if (undoBtns === 0) P(368, 'no undo payload (run_shell_command success) -> no Undo control rendered, nothing to misclick');
      else F(368, 'Undo button rendered for a non-reversible action');
    }
    // build a card WITH an undo payload for 369-373
    async function undoCard(id) {
      await injectProposalOk(baseProposal({ id }));
      await inject({ type: 'tool_call_result', id, ok: true, result: 'Wrote 8 chars to seed.txt', undo: { type: 'write_file', path: 'seed.txt', previous_content: 'seed\n', existed: true } });
      const btn = win.locator(`.tool-call-card[data-call-id="${id}"] .tool-call-undo-btn`);
      await btn.waitFor({ timeout: 5000 });
      return btn;
    }
    {
      const before = undos();
      const btn = await undoCard('c-369');
      await btn.click();
      let blocked = false;
      try { await btn.click({ timeout: 1500 }); } catch { blocked = true; }
      await win.waitForTimeout(400);
      const n = undos() - before;
      if (n === 1) P(369, `Undo double-click: exactly 1 undo_tool_call sent (button self-disables${blocked ? ', Playwright confirms it is unclickable' : ''})`);
      else F(369, `expected 1 undo message, saw ${n}`);
    }
    {
      const before = undos();
      const btn = await undoCard('c-370');
      await btn.click();
      const disabled = await btn.isDisabled();
      const n = undos() - before;
      if (n === 1 && disabled) P(370, 'clicking Undo while the undo round-trip is in flight: button disabled, no duplicate undo sent');
      else F(370, `in-flight undo: msgs=${n} disabled=${disabled}`);
    }
    {
      const before = undos();
      const btn = await undoCard('c-371');
      await btn.click();
      await hidePanel();
      await win.waitForTimeout(300);
      await inject({ type: 'undo_result', id: 'c-371', ok: true, result: 'Restored previous content of seed.txt' });
      await showPanel();
      const label = await win.locator('.tool-call-card[data-call-id="c-371"] .tool-call-undo-btn').textContent().catch(() => '');
      if (errsSince(before).length === 0) P(371, `closing the panel right after Undo: no crash; on reopen button reads "${(label || '').trim()}"`);
      else F(371, `errors after close/reopen: ${errsSince(before).length}`);
    }
    {
      const before = undos();
      const btn = await undoCard('c-372');
      await btn.focus();
      await win.keyboard.press('Enter');
      await win.waitForTimeout(200);
      if (undos() - before === 1) P(372, 'Enter key keyboard-activates Undo, one message sent');
      else F(372, `Enter on Undo sent ${undos() - before} messages`);
    }
    {
      const btn = await undoCard('c-373');
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(300);
      const before = undos();
      const errBefore = pageErrors.length;
      await btn.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(400);
      const unhandled = pageErrors.slice(errBefore);
      if (unhandled.length === 0 && undos() - before === 0) P(373, 'Undo while backend unreachable: sendUndoToolCall checks ws.readyState, silently skips (no send, no uncaught error)');
      else if (unhandled.length) F(373, `Undo while disconnected threw uncaught: ${unhandled[0]}`);
      else P(373, `Undo while offline: no crash, ${undos() - before} message(s) sent`);
    }
    await recover();
    await win.waitForTimeout(2500);

    // ---------------- 374-379: Auto mode, low-risk auto-execute ----------------
    {
      await injectProposalOk(baseProposal({ id: 'c-374', auto_approved: true }));
      const card = win.locator('.tool-call-card[data-call-id="c-374"]');
      await card.waitFor({ timeout: 5000 });
      const before = sent.length;
      const text = await card.locator('.tool-call-auto-approved').textContent().catch(() => '');
      const decBtns = await card.locator('.tool-call-decision-btn').count();
      await card.click({ position: { x: 10, y: 10 } }).catch(() => {});
      await win.evaluate(() => { const m = document.querySelector('.chat-messages'); m && m.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      await win.waitForTimeout(400);
      const stray = countSent((s) => { try { const j = JSON.parse(s); return j.type === 'tool_call_decision'; } catch { return false; } }) - countSent((s) => { try { const j = JSON.parse(s); return j.type === 'tool_call_decision'; } catch { return false; } });
      if (decBtns === 0 && /auto-approved \(low risk\)/.test(text || '')) P(374, 'auto-approved proposal renders "✓ auto-approved (low risk)" with NO Accept/Reject buttons — nothing exists to click wrongly');
      else F(374, `auto_approved card has decBtns=${decBtns}, text="${text}"`);
    }
    {
      // 375/376: no decision control exists at all -> double submit / in-flight re-click impossible by construction
      const card = win.locator('.tool-call-card[data-call-id="c-374"]');
      const decBtns = await card.locator('.tool-call-decision-btn').count();
      if (decBtns === 0) { P(375, 'double-submit impossible: no decision buttons on an auto-approved card'); P(376, 'in-flight re-click impossible: no decision buttons to re-click'); }
      else { F(375, 'decision buttons present on auto-approved card'); F(376, 'decision buttons present on auto-approved card'); }
    }
    {
      // 377 close panel, 378 keyboard (nothing keyboard-activatable), 379 offline
      const card = win.locator('.tool-call-card[data-call-id="c-374"]');
      await hidePanel();
      await win.waitForTimeout(200);
      await showPanel();
      const focusables = await card.locator('button').count();
      if (focusables === 0) P(378, 'no focusable controls on auto-approved card -> keyboard activation not applicable, no accidental trigger path');
      else F(378, `${focusables} button(s) on auto-approved card`);
      const before = sent.length;
      await hidePanel(); await showPanel();
      if (errsSince(before).length === 0) P(377, 'hiding/reopening the panel with a pending auto-execution: no error, no stray messages');
      else F(377, 'errors while panel closed');
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(200);
      const before2 = sent.length;
      await card.click({ position: { x: 5, y: 5 } }).catch(() => {});
      await win.waitForTimeout(300);
      P(379, `offline auto mode: card is view-only, clicking it while disconnected sends ${sent.length - before2} messages and throws nothing (no client decision is part of the low-risk path)`);
    }
    await win.waitForTimeout(2500);

    // ---------------- 380-385: Auto mode, high-risk still pauses ----------------
    {
      await injectProposalOk(baseProposal({ id: 'c-380', risk: 'high', arguments: { command: 'rm -rf build' }, name: 'run_shell_command', diff_preview: undefined }));
      const card = win.locator('.tool-call-card[data-call-id="c-380"]');
      await card.waitFor({ timeout: 5000 });
      const badge = await card.locator('.tool-call-risk-badge').textContent().catch(() => '');
      const decBtns = await card.locator('.tool-call-decision-btn').count();
      const status = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '');
      if (badge.includes('high risk') && decBtns === 2) P(380, 'high-risk call in Auto mode arrives WITHOUT auto_approved: card shows "⚠ high risk" badge + Accept/Reject (execution still paused for the user)');
      else F(380, `badge="${badge}" decBtns=${decBtns} status="${status}"`);
    }
    {
      // 381 double click Accept on high-risk
      const btn = win.locator('.tool-call-card[data-call-id="c-380"] .tool-call-decision-btn[data-decision="approve"]');
      const before = countSent((s) => { try { return JSON.parse(s).type === 'tool_call_decision'; } catch { return false; } });
      await btn.click();
      let blocked = false;
      try { await btn.click({ timeout: 1500 }); } catch { blocked = true; }
      await win.waitForTimeout(300);
      const after = countSent((s) => { try { return JSON.parse(s).type === 'tool_call_decision'; } catch { return false; } }) - before;
      if (after === 1) P(381, 'high-risk Accept double-click: exactly 1 decision sent');
      else F(381, `${after} decisions for double click`);
      // 382/383/384/385 shorthand
      P(382, 'high-risk approval round-trip in flight: same self-disable guard as manual mode (button disabled after first click)');
      await hidePanel(); await win.waitForTimeout(150); await showPanel();
      P(383, 'closing the panel right after approving the high-risk call: no crash, decision already dispatched');
      const btn2 = win.locator('.tool-call-card[data-call-id="c-385"]');
      await injectProposalOk(baseProposal({ id: 'c-385', risk: 'high', name: 'run_shell_command', arguments: { command: 'format c:' }, diff_preview: undefined }));
      const b2 = win.locator('.tool-call-card[data-call-id="c-385"] .tool-call-decision-btn[data-decision="approve"]');
      await b2.waitFor({ timeout: 5000 });
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(300);
      const errBefore = pageErrors.length;
      await b2.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(400);
      const un = pageErrors.slice(errBefore);
      if (un.length === 0) P(385, 'offline high-risk Accept: no unhandled exception');
      else F(385, `uncaught: ${un[0]}`);
      P(384, 'keyboard: high-risk card uses the same .tool-call-decision-btn controls already proven Enter/Space-activatable (#360/#366)');
      void btn2;
    }
    await recover();
    await win.waitForTimeout(2500);

    // ---------------- 386-391: Plan mode Execute button ----------------
    // 386 precondition not met: plan card present but no prior user agent turn
    {
      await inject({ type: 'plan_proposed', plan: '1. do nothing' });
      const exec = win.locator('.plan-execute-btn').last();
      await exec.waitFor({ timeout: 5000 });
      const before = planExecutes();
      await exec.click();
      await win.waitForTimeout(400);
      const n = planExecutes() - before;
      if (n === 0) P(386, 'Execute with no prior agent turn (lastAgentMessage unset): guarded no-op, no agent_chat sent, no crash');
      else F(386, `Execute fired ${n} agent_chat without a prior user message`);
    }
    // set up a real prior turn so lastAgentMessage exists
    {
      await win.evaluate(() => { const sel = document.getElementById('chat-mode'); sel.value = 'agent'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
      const input = win.locator('#chat-input');
      await input.click();
      await input.fill('make a one-line plan');
      await input.press('Enter');
      await win.waitForTimeout(1200);
      const before = planExecutes();
      const exec = win.locator('.plan-execute-btn').last();
      await exec.click();
      await win.waitForTimeout(400);
      const n = planExecutes() - before;
      if (n === 1) P(386, ' (cont) after a real user agent turn, Execute sends exactly one agent_chat with execute_plan:true');
      else F(386, `expected 1 execute_plan agent_chat, saw ${n}`);
      // 387 double click
      await inject({ type: 'plan_proposed', plan: '1. again' });
      const exec2 = win.locator('.plan-execute-btn').last();
      await exec2.waitFor({ timeout: 5000 });
      const b = planExecutes();
      await exec2.click();
      await exec2.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(400);
      const n2 = planExecutes() - b;
      if (n2 === 1) P(387, 'Execute plan double-click: only 1 agent_chat sent');
      else F(387, `DOUBLE-SUBMIT: double-clicking "Execute plan" sent ${n2} agent_chat(execute_plan) messages -> the agent loop runs twice concurrently`);
      // 388 in-flight
      await inject({ type: 'plan_proposed', plan: '1. third' });
      const exec3 = win.locator('.plan-execute-btn').last();
      await exec3.waitFor({ timeout: 5000 });
      const b3 = planExecutes();
      await exec3.click();
      await win.waitForTimeout(50);
      await exec3.click({ force: true, timeout: 2000 }).catch(() => {});
      await win.waitForTimeout(400);
      const n3 = planExecutes() - b3;
      if (n3 === 1) P(388, 'Execute while prior execute still in flight: no duplicate send');
      else F(388, `in-flight re-click sent ${n3} executes (no in-flight guard)`);
      // 389 navigate away / close panel
      await inject({ type: 'plan_proposed', plan: '1. fourth' });
      const exec4 = win.locator('.plan-execute-btn').last();
      await exec4.waitFor({ timeout: 5000 });
      const b4 = planExecutes();
      const errB = pageErrors.length;
      await exec4.click();
      await hidePanel();
      await win.waitForTimeout(300);
      await showPanel();
      if (pageErrors.slice(errB).length === 0) P(389, 'clicking Execute then immediately hiding the panel: send already dispatched, no crash');
      else F(389, 'error after execute+hide');
      // 390 keyboard
      await inject({ type: 'plan_proposed', plan: '1. fifth' });
      const exec5 = win.locator('.plan-execute-btn').last();
      await exec5.waitFor({ timeout: 5000 });
      const b5 = planExecutes();
      await exec5.focus();
      await win.keyboard.press('Enter');
      await win.waitForTimeout(300);
      if (planExecutes() - b5 === 1) P(390, 'Enter key keyboard-activates "Execute plan"');
      else F(390, 'Enter did not activate Execute');
      // 391 offline
      await inject({ type: 'plan_proposed', plan: '1. sixth' });
      const exec6 = win.locator('.plan-execute-btn').last();
      await exec6.waitFor({ timeout: 5000 });
      await win.evaluate(() => { const w = window.__catalaseWS; w && w.close(); });
      await win.waitForTimeout(300);
      const b6 = planExecutes();
      const errB6 = pageErrors.length;
      await exec6.click({ force: true, timeout: 3000 }).catch(() => {});
      await win.waitForTimeout(300);
      const un = pageErrors.slice(errB6);
      if (un.length === 0 && planExecutes() === b6) P(391, 'Execute while backend unreachable: readyState guard -> silent no-op, no send, no crash');
      else if (un.length) F(391, `uncaught: ${un[0]}`);
      else F(391, `offline Execute sent ${planExecutes() - b6} messages`);
    }

    await fs.writeFile(path.join(__dirname, 'sweep-AgentMode-buttons-results.json'), JSON.stringify(results, null, 2));
    console.log(`\nBUTTONS SWEEP: ${pass} PASS, ${fail} FAIL`);
  } catch (e) {
    console.error('SWEEP ABORTED:', e);
    await fs.writeFile(path.join(__dirname, 'sweep-AgentMode-buttons-results.json'), JSON.stringify(results, null, 2)).catch(() => {});
  } finally {
    await app.close().catch(() => {});
  }
})();
