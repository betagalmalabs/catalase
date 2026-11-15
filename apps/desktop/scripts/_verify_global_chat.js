// Verifies the global, folder-independent chat/history store (1.0.22):
// chatting with NO folder open now persists to a real global PMPStore
// (main.py's _global_data_dir(), under Electron's userData) instead of
// silently vanishing (plain chat's old `pmp = _get_pmp_store(root) if root
// else None` path) or refusing outright (/clear, /remember's old "Open a
// folder first." guards). Runs against the dev build (ai-backend run
// separately, same as every other _verify_*.js script in this directory)
// since the global-store ROUTING logic itself is renderer+backend, not
// gated on app.isPackaged the way the respawn fix is.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Fresh, isolated userData dir: without this, Electron restores whatever
  // folder a PREVIOUS test run last had open (preferencesStore.js's
  // workspace.lastOpenedRoot persists across launches by design), which
  // would defeat the entire point of this test -- it needs to run against
  // a launch that genuinely has no folder open.
  const userDataDir = path.join(os.tmpdir(), `catalase-global-chat-verify-${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  // Deliberately do NOT open a folder -- this is the whole point of the test.
  await win.locator('#chat-mode').selectOption('chat').catch(() => {});
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('Connected'), null, { timeout: 15000 });
  await win.waitForTimeout(1200); // let the 800ms global-history-init timer in main.js fire

  let pass = 0, fail = 0;
  const P = (m) => { console.log('  PASS ', m); pass++; };
  const F = (m) => { console.log('  FAIL ', m); fail++; };

  const noFolderOpen = await win.evaluate(() => !document.querySelector('#file-tree-root-label')?.textContent?.includes('D:') && !document.querySelector('#file-tree-root-label')?.textContent?.includes('/'));
  console.log('  (sanity check: no folder open —', noFolderOpen, ')');

  await win.evaluate(() => {
    window.__sent = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      try { window.__sent.push(JSON.parse(data)); } catch { window.__sent.push({ raw: String(data) }); }
      return orig.call(this, data);
    };
  });

  // --- Plain chat with no folder open must carry the global sentinel, not null/undefined ---
  await win.locator('#chat-input').fill('what is 7 plus 5, answer with just the number');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(3000);
  const sent = await win.evaluate(() => window.__sent);
  const chatMsg = sent.find((m) => m.type === 'chat');
  console.log('  sent chat payload root:', JSON.stringify(chatMsg && chatMsg.root));
  if (chatMsg && chatMsg.root === '__catalase_global__') {
    P('plain chat with no folder open sends the global sentinel as root, not null/omitted');
  } else {
    F('plain chat did not send the expected global sentinel: ' + JSON.stringify(chatMsg));
  }

  const bubbleCount = await win.evaluate(() => document.querySelectorAll('#chat-messages .chat-bubble').length);
  if (bubbleCount >= 2) P('message was actually answered (user + assistant bubble both rendered), not silently dropped');
  else F(`expected at least 2 bubbles (user+assistant), got ${bubbleCount}`);

  // --- /remember with no folder open must succeed, not show "Open a folder first." ---
  await win.evaluate(() => { window.__sent = []; });
  await win.locator('#chat-input').fill('/remember global test fact with no project open');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1000);
  const rememberSent = (await win.evaluate(() => window.__sent)).find((m) => m.type === 'remember');
  const chatTail = (await win.locator('#chat-messages').innerText()).slice(-300);
  console.log('  /remember payload:', JSON.stringify(rememberSent));
  if (rememberSent && rememberSent.root === '__catalase_global__') {
    P('/remember with no folder open saves to the global store instead of refusing');
  } else {
    F('/remember did not route to the global store: ' + chatTail);
  }

  // --- /clear with no folder open must create a global session, not refuse ---
  const sessionIdBefore = await win.evaluate(() => window.__catalaseSessionId);
  await win.evaluate(() => { window.__sent = []; });
  await win.locator('#chat-input').fill('/clear');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(1500);
  const sessionIdAfter = await win.evaluate(() => window.__catalaseSessionId);
  const createSent = (await win.evaluate(() => window.__sent)).find((m) => m.type === 'create_session');
  console.log('  /clear with no folder: create_session root =', JSON.stringify(createSent && createSent.root), ', session', sessionIdBefore, '->', sessionIdAfter);
  if (createSent && createSent.root === '__catalase_global__' && sessionIdAfter !== sessionIdBefore) {
    P('/clear with no folder open starts a fresh GLOBAL conversation instead of refusing');
  } else {
    F('/clear with no folder open did not behave correctly');
  }

  console.log(`\n=== Global chat verification: ${pass} passed, ${fail} failed ===`);
  await app.close().catch(() => {});
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
