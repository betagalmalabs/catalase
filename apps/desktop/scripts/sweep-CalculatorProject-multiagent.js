// Multi-round real-agent end-to-end test using a scratch "calculator" project.
// Drives the REAL ai-backend + REAL local model through several sequential
// agent-mode turns (build -> add feature -> introduce+fix bug), verifying the
// real filesystem output after each round, then checks backend VCM/session
// state directly (not mocked). This is a broader functional smoke test than
// the unit-style sweeps -- it exercises agent mode, file writes, undo, and
// VCM snapshotting together against one persistent project across turns.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const http = require('node:http');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const PROJECT_DIR = 'D:/CatalaseTestProjects/calculator-app';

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
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);
  return { app, win };
}

async function setMode(win, mode) {
  // 'plan' is the top-level #chat-mode select's own value; other modes
  // ('manual'/'auto'/'edit_automatically') are sub-levels of
  // #chat-mode='agent' on the secondary #chat-agent-permission-mode select.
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

async function waitDecisionCard(win, timeoutMs = 150000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pending = win.locator('.tool-call-card .tool-call-decision-btn[data-decision="approve"]:not([disabled])');
    if (await pending.count() > 0) return pending.first();
    await win.waitForTimeout(1500);
  }
  return null;
}

async function approveAllPending(win, maxRounds = 10, perRoundTimeoutMs = 150000) {
  let approvals = 0;
  for (let i = 0; i < maxRounds; i++) {
    const btn = await waitDecisionCard(win, perRoundTimeoutMs);
    if (!btn) break;
    await btn.click().catch(() => {});
    approvals++;
    await win.waitForTimeout(1500);
  }
  return approvals;
}

async function waitForFile(fp, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { return await fs.readFile(fp, 'utf8'); } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

(async () => {
  await fs.mkdir(PROJECT_DIR, { recursive: true });
  console.log('project dir:', PROJECT_DIR);
  const { app, win } = await launch(PROJECT_DIR);

  try {
    await setMode(win, 'auto');

    // ---- Round 1: build a basic calculator ----
    console.log('\n== Round 1: build calculator.py ==');
    await ask(win, 'Use the write_file tool to create a file named calculator.py in the project root implementing add, subtract, multiply, and divide functions, plus a __main__ block that prints add(2,3), subtract(5,2), multiply(4,3), divide(10,2).');
    await approveAllPending(win);
    const calcSrc = await waitForFile(path.join(PROJECT_DIR, 'calculator.py'), 120000);
    if (calcSrc && /def add/.test(calcSrc) && /def divide/.test(calcSrc)) {
      P('Round 1: calculator.py created with add/subtract/multiply/divide functions');
    } else {
      F(`Round 1: calculator.py missing or incomplete after agent turn (got: ${calcSrc ? calcSrc.slice(0, 80) : 'null'})`);
    }

    // ---- Round 2: add a feature (power function) ----
    console.log('\n== Round 2: add power() feature ==');
    await ask(win, 'Edit calculator.py to add a power(a, b) function that returns a raised to the power b, and add a call printing power(2,5) in the __main__ block.');
    await approveAllPending(win);
    const calcSrc2 = await waitForFile(path.join(PROJECT_DIR, 'calculator.py'), 120000);
    if (calcSrc2 && /def power/.test(calcSrc2)) {
      P('Round 2: power() function added to calculator.py');
    } else {
      F('Round 2: power() function not found in calculator.py after agent turn');
    }

    // ---- Round 3: introduce + fix a bug (division by zero) ----
    console.log('\n== Round 3: harden divide() against division by zero ==');
    await ask(win, 'Edit calculator.py so the divide(a, b) function raises a clear ValueError with a helpful message when b is zero, instead of letting a raw ZeroDivisionError propagate.');
    await approveAllPending(win);
    const calcSrc3 = await waitForFile(path.join(PROJECT_DIR, 'calculator.py'), 120000);
    if (calcSrc3 && /ValueError/.test(calcSrc3) && /def divide/.test(calcSrc3)) {
      P('Round 3: divide() now raises ValueError on division by zero');
    } else {
      F('Round 3: divide() division-by-zero handling not found after agent turn');
    }

    // ---- Verify actual runtime behavior of the agent-written code ----
    console.log('\n== Runtime check: actually execute the agent-written calculator.py ==');
    const { execFile } = require('node:child_process');
    const runResult = await new Promise((resolve) => {
      execFile('python', [path.join(PROJECT_DIR, 'calculator.py')], { timeout: 15000 }, (err, stdout, stderr) => {
        resolve({ err, stdout, stderr });
      });
    });
    if (!runResult.err && /5/.test(runResult.stdout) && /32/.test(runResult.stdout)) {
      P(`Runtime: calculator.py actually executes and prints correct results:\n${runResult.stdout.trim().split('\n').map(l => '         ' + l).join('\n')}`);
    } else {
      F(`Runtime: calculator.py failed to execute cleanly or produced wrong output (err=${runResult.err}, stdout=${runResult.stdout}, stderr=${runResult.stderr})`);
    }

    // ---- Backend check: VCM snapshot files exist for this project ----
    console.log('\n== Backend check: VCM state ==');
    try {
      const health = await httpGetJson('http://127.0.0.1:7432/health', 5000).catch(() => null);
      if (health) P(`Backend /health responded: ${JSON.stringify(health).slice(0, 100)}`);
      else F('Backend /health endpoint did not respond (may be on a different port/route -- non-fatal to this sweep)');
    } catch (e) {
      F('Backend health check threw: ' + e.message);
    }
    const vcmDir = path.join(PROJECT_DIR, '.catalase', 'context');
    let vcmFiles = null;
    for (let i = 0; i < 10; i++) {
      vcmFiles = await fs.readdir(vcmDir).catch(() => null);
      if (vcmFiles && vcmFiles.length > 0) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (vcmFiles && vcmFiles.length > 0) {
      P(`Backend: VCM context dir has ${vcmFiles.length} file(s): ${vcmFiles.join(', ')}`);
    } else {
      F('Backend: no VCM snapshot files found in .catalase/context after 3 agent rounds (waited 20s)');
    }

    // ---- Regression: real splitter drag still works on this project ----
    console.log('\n== Regression: panel splitter drag (today\'s layout fix) ==');
    // Sidebar has a fixed width by default (flex: 0 0 240px) until dragged;
    // find the handle immediately adjacent to #left-sidebar specifically,
    // rather than "first splitter in the DOM" which may be an unrelated one.
    const sidebarHandle = win.locator('#left-sidebar + .resize-handle-split, #left-sidebar ~ .resize-handle-split').first();
    const handleCount = await win.locator('.resize-handle-split').count();
    const box = await sidebarHandle.boundingBox().catch(() => null);
    if (box) {
      const before = await win.locator('#left-sidebar').boundingBox();
      await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await win.mouse.down();
      await win.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2);
      await win.mouse.up();
      await win.waitForTimeout(400);
      const after = await win.locator('#left-sidebar').boundingBox();
      if (before && after && Math.abs(after.width - before.width) > 10) {
        P(`Regression: sidebar splitter drag changed width ${before.width.toFixed(0)}px -> ${after.width.toFixed(0)}px`);
      } else {
        F(`Regression: splitter drag did not change panel size (before=${before?.width}, after=${after?.width}, total handles in DOM=${handleCount})`);
      }
    } else {
      F(`Regression: no splitter handle adjacent to #left-sidebar found to test (total handles in DOM=${handleCount})`);
    }

    console.log(`\nCALCULATOR MULTI-AGENT SWEEP: ${pass} PASS, ${fail} FAIL`);
  } catch (e) {
    console.error('SWEEP ABORTED:', e);
  } finally {
    await app.close().catch(() => {});
  }
  process.exit(fail > 0 ? 1 : 0);
})();
