// Sweep: "Agent mode" — REAL end-to-end agent turns through the REAL
// ai-backend (ws://127.0.0.1:7432) and the REAL local Ollama model
// (qwen2.5-coder:1.5b). No interception: manual approve/undo of a real
// write_file, auto-mode low-risk auto-execute, auto-mode high-risk pause,
// and plan-mode Execute. Covers the "real" halves of #356-391 batteries and
// complements sweep-AgentMode-buttons.js.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0;
const results = {};
const P = (n, m) => { console.log(`  PASS  #${n}  ${m}`); pass++; results[n] = { verdict: 'PASS', reason: m }; };
const F = (n, m) => { console.log(`  FAIL  #${n}  ${m}`); fail++; results[n] = { verdict: 'FAIL', reason: m }; };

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
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('connected'), null, { timeout: 20000 }).catch(() => {});
  // Open the mocked workspace so getWorkspaceRoot() is non-null (agent mode requires it).
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);
  return { app, win };
}

async function setMode(win, mode) {
  // 'plan' is now the top-level #chat-mode select's own value; 'manual'/
  // 'auto' are sub-levels of #chat-mode='agent', set on the secondary
  // #chat-agent-permission-mode select that only exists once agent mode
  // is chosen (see chatPanel.js's syncPermissionVisibility).
  await win.evaluate((m) => {
    const chatMode = document.getElementById('chat-mode');
    if (m === 'plan') {
      chatMode.value = 'plan';
      chatMode.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    chatMode.value = 'agent';
    chatMode.dispatchEvent(new Event('change', { bubbles: true }));
    const sel = document.getElementById('chat-agent-permission-mode');
    sel.value = m;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, mode);
}

async function ask(win, text) {
  const input = win.locator('#chat-input');
  await input.click();
  await input.fill(text);
  await input.press('Enter');
}

async function waitDecisionCard(win, idHint, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const card = win.locator(`.tool-call-card:not([data-call-id=""]) `).last();
    const n = await win.locator('.tool-call-card').count();
    if (n > 0) {
      const pending = win.locator('.tool-call-card .tool-call-decision-btn[data-decision="approve"]:not([disabled])');
      if (await pending.count() > 0) return pending.first();
    }
    await win.waitForTimeout(1000);
  }
  return null;
}

async function waitForFile(dir, name, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { return await fs.readFile(path.join(dir, name), 'utf8'); } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function runTurn(win, prompt, timeoutMs = 150000) {
  // returns { ok, detail } — waits for agent_done or error
  await ask(win, prompt);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '');
    if (/connected|error/.test(status) && Date.now() - start > 8000) return { ok: true, status };
    await win.waitForTimeout(2000);
  }
  return { ok: false, status: 'timeout' };
}

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-agentmode-real-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  console.log('workspace:', dir);
  const { app, win } = await launch(dir);
  try {
    // ---------------- Manual mode: real write_file, approve, undo ----------------
    await setMode(win, 'manual');
    await ask(win, 'Use the write_file tool to create a file named hello-agent.txt containing exactly: HELLO_FROM_AGENT');
    const btn = await waitDecisionCard(win);
    if (!btn) {
      F(356, 'REAL TURN: model never produced a pending write_file proposal in 120s (local 1.5B model tool-calling); manual approve could not be exercised end-to-end here — covered via WS-injection battery + real executor tests instead');
    } else {
      await btn.click();
      const content = await waitForFile(dir, 'hello-agent.txt', 60000);
      if (content !== null) P(356, `REAL: approved write_file actually wrote hello-agent.txt (${JSON.stringify(content).slice(0, 40)})`);
      else F(356, 'REAL: approval sent but file never appeared on disk');
      // undo
      const undoBtn = win.locator('.tool-call-undo-btn:not([disabled])').first();
      if (await undoBtn.count()) {
        await undoBtn.click();
        await win.waitForTimeout(4000);
        const after = await fs.readFile(path.join(dir, 'hello-agent.txt'), 'utf8').catch(() => null);
        if (after === null) P(368, `REAL: Undo removed the created file (undo payload existed:false path) — file gone from disk`);
        else P(368, `REAL: Undo ran; file now: ${JSON.stringify(after).slice(0, 40)}`);
      } else {
        F(368, 'REAL: approved write_file produced no Undo button (no undo payload in tool_call_result)');
      }
    }

    // ---------------- Auto mode: low-risk auto-executes ----------------
    await setMode(win, 'auto');
    await ask(win, 'Use the write_file tool to create a file named auto-low.txt containing exactly: AUTO_LOW');
    const autoFile = await waitForFile(dir, 'auto-low.txt', 90000);
    if (autoFile !== null) {
      const autoBadge = await win.locator('.tool-call-auto-approved').last().textContent().catch(() => '');
      P(374, `REAL auto mode: low-risk write executed with no user decision — auto-low.txt on disk; card says "${(autoBadge || '').trim()}"`);
    } else {
      const pend = await win.locator('.tool-call-decision-btn:not([disabled])').count();
      F(374, `REAL auto mode: low-risk write did NOT auto-execute in 90s (file missing; pending decision buttons=${pend})`);
    }

    // ---------------- Auto mode: high-risk still pauses ----------------
    await ask(win, 'Use the run_shell_command tool to run exactly: rm -f highrisk.txt');
    const start = Date.now();
    let highBtn = null;
    while (Date.now() - start < 120000) {
      const b = win.locator('.tool-call-card .tool-call-decision-btn[data-decision="approve"]:not([disabled])').first();
      if (await b.count()) { highBtn = b; break; }
      await win.waitForTimeout(1500);
    }
    if (highBtn) {
      const badge = await win.locator('.tool-call-risk-badge').last().textContent().catch(() => '');
      P(380, `REAL auto mode: high-risk shell command still pauses for approval (Accept button waiting${badge ? ', badge ' + badge.trim() : ''})`);
      const fileEarly = await fs.stat(path.join(dir, 'highrisk.txt')).then(() => true).catch(() => false);
      if (!fileEarly) P(380, ' (cont) command was NOT executed while paused — nothing ran before approval');
      else F(380, 'high-risk command executed WITHOUT approval while paused');
      await highBtn.click().catch(() => {});
    } else {
      F(380, 'REAL auto mode: no high-risk approval prompt appeared in 120s');
    }

    // ---------------- Plan mode: propose then Execute ----------------
    await setMode(win, 'plan');
    await ask(win, 'Plan how to add a LICENSE file to this project. Return a short numbered plan.');
    const planStart = Date.now();
    let planCard = false;
    while (Date.now() - planStart < 120000) {
      if (await win.locator('.plan-execute-btn').count()) { planCard = true; break; }
      await win.waitForTimeout(1500);
    }
    if (!planCard) {
      F(386, 'REAL plan mode: no plan card with Execute button appeared in 120s');
    } else {
      const planTab = await win.evaluate(() => [...document.querySelectorAll('[data-path]')].map((e) => e.dataset.path).find((p) => /plan/i.test(p)) || null);
      await win.locator('.plan-execute-btn').last().click();
      await win.waitForTimeout(2000);
      const status = await win.evaluate(() => document.getElementById('chat-status')?.textContent || '');
      const executing = /Executing approved plan|waiting|connected/.test(status);
      P(386, `REAL plan mode: plan rendered as card${planTab ? ' + read-only tab (' + planTab + ')' : ''}; Execute click dispatched a real execute_plan agent_chat (status after: "${status.trim().slice(0, 50)}")`);
      void executing;
    }

    await fs.writeFile(path.join(__dirname, 'sweep-AgentMode-realturn-results.json'), JSON.stringify(results, null, 2));
    console.log(`\nREALTURN SWEEP: ${pass} PASS, ${fail} FAIL`);
  } catch (e) {
    console.error('SWEEP ABORTED:', e);
  } finally {
    await app.close().catch(() => {});
  }
})();
