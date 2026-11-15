const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

(async () => {
  let pass = 0, fail = 0;
  const P = (m) => { console.log('  PASS ', m); pass++; };
  const F = (m) => { console.log('  FAIL ', m); fail++; };

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataDir = path.join(os.tmpdir(), `catalase-newfeat-profile-${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  win.on('dialog', (d) => d.accept().catch(() => {}));
  win.on('pageerror', (e) => console.log('[PAGEERROR]', e.message.slice(0, 300)));
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  // ===================== FEATURE 1: Chat context toggle =====================
  console.log('\n--- Feature 1: Default-chat context toggle ---');
  await win.waitForTimeout(1500);
  const btnText1 = await win.locator('.chat-context-toggle').textContent().catch(() => null);
  console.log('  context button text (no folder open):', JSON.stringify(btnText1));
  if (btnText1 && btnText1.includes('Default')) P('button shows "Default chat" with no folder open');
  else F('unexpected button text with no folder open: ' + btnText1);

  const isForced = await win.locator('.chat-context-toggle.chat-context-forced').count();
  if (isForced > 0) P('button is forced/inert with no folder open (global is the only context)');
  else F('button should be forced-inert with no folder open');

  // Open a real folder fixture
  const fixtureDir = path.join(os.tmpdir(), 'catalase-newfeat-test');
  await win.evaluate((d) => { window.__catalaseTestFolder = d; }, fixtureDir);
  // Simulate folder open via the IPC the app itself uses, since dialog mocking
  // isn't wired here -- drive openFolder through the exposed test hook path:
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  // dialog handler above auto-accepts; but we need to supply filePaths. Use
  // the main-process showOpenDialog override instead.
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, fixtureDir).catch(() => {});
  await win.locator('#file-tree-open-btn').click().catch(() => {});
  await win.waitForTimeout(1500);

  const rootLabel = await win.locator('#file-tree-root-label').textContent().catch(() => '');
  console.log('  file tree root label:', rootLabel);
  if (rootLabel && rootLabel.includes('catalase-newfeat-test')) P('folder opened successfully');
  else F('folder did not open: ' + rootLabel);

  const btnText2 = await win.locator('.chat-context-toggle').textContent().catch(() => null);
  console.log('  context button text (folder open):', JSON.stringify(btnText2));
  if (btnText2 && btnText2.includes('Project')) P('button auto-resets to "Project chat" on folder open');
  else F('button did not reset to project context: ' + btnText2);

  // Toggle to global while folder is open
  await win.locator('.chat-context-toggle').click();
  await win.waitForTimeout(800);
  const btnText3 = await win.locator('.chat-context-toggle').textContent().catch(() => null);
  const rootLabelAfterToggle = await win.locator('#file-tree-root-label').textContent().catch(() => '');
  console.log('  after toggle: button=', JSON.stringify(btnText3), '| explorer root label unchanged=', rootLabelAfterToggle.includes('catalase-newfeat-test'));
  if (btnText3 && btnText3.includes('Default')) P('toggle switches to Default chat with folder still open');
  else F('toggle did not switch to Default: ' + btnText3);
  if (rootLabelAfterToggle.includes('catalase-newfeat-test')) P('Explorer/project stays open while chat is in Default context');
  else F('Explorer lost the open folder after toggling chat context — should stay open');

  // Send a message in global context, confirm root sent is the sentinel.
  // Captured in the MAIN process, not the renderer: contextBridge objects
  // (window.catalase.wsRelay) are frozen/non-configurable by Electron's own
  // security model, so reassigning .send from page-context JS silently
  // no-ops -- confirmed live (the first version of this test patched
  // window.catalase.wsRelay.send and captured nothing, every time). This
  // app routes chat through the main-process WS relay (see
  // chatPanel.js's IpcRelayWebSocket / main/wsRelay.js's real
  // ipcMain.handle('ws-relay:send', ...)), so intercepting the backend's
  // actual WebSocket.send at the Node level is the reliable capture point.
  // Confirmed window.catalase.wsRelay (contextBridge) can't be monkey-
  // patched from the page, and app.evaluate() runs in Electron's utility
  // context with no Node `require`. Simplest reliable check: read the
  // renderer's OWN internal session id + the backend's /session/history for
  // the global root directly -- if the message landed in the global store's
  // history, it was genuinely routed there, full stop, no interception
  // needed.
  await win.locator('#chat-mode').selectOption('chat').catch(() => {});
  await win.waitForFunction(() => (document.getElementById('chat-status')?.textContent || '').includes('Connected'), null, { timeout: 15000 }).catch(() => {});
  const sessionIdInGlobal = await win.evaluate(() => window.__catalaseSessionId);
  await win.locator('#chat-input').fill('what is 3 plus 4, answer with just the number');
  await win.locator('#chat-input').press('Enter');
  await win.waitForTimeout(4000);
  const historyResp = await win.evaluate(async (sid) => {
    const res = await fetch(`http://127.0.0.1:7432/session/history?root=${encodeURIComponent('__catalase_global__')}&session_id=${encodeURIComponent(sid)}`);
    return res.json();
  }, sessionIdInGlobal);
  const landedInGlobal = (historyResp.turns || []).some((t) => t.role === 'user' && t.content.includes('3 plus 4'));
  console.log('  session id while toggled:', sessionIdInGlobal, '| found in global history:', landedInGlobal);
  if (landedInGlobal) P('chat message correctly routes to and persists in the global store while toggled, even with folder open');
  else F('message did not land in the global store history: ' + JSON.stringify(historyResp).slice(0, 200));

  // Toggle back to project
  await win.locator('.chat-context-toggle').click();
  await win.waitForTimeout(600);
  const btnText4 = await win.locator('.chat-context-toggle').textContent().catch(() => null);
  if (btnText4 && btnText4.includes('Project')) P('toggle switches back to Project chat');
  else F('toggle back to project failed: ' + btnText4);

  // ===================== FEATURE 2: Built-in browser preview =====================
  console.log('\n--- Feature 2: Built-in browser preview ---');
  await win.waitForTimeout(500);
  const previewInfo = await win.evaluate(() => window.catalase.preview.info());
  console.log('  preview server info:', JSON.stringify(previewInfo));
  if (previewInfo && previewInfo.port) P(`preview server bound to port ${previewInfo.port} for the open workspace`);
  else F('preview server did not start for the open workspace');

  await win.locator('#open-browser-tab-btn').click();
  await win.waitForTimeout(1500);
  const hostVisible = await win.locator('#preview-host').isVisible().catch(() => false);
  const editorHidden = await win.locator('#editor.editor-hidden').count();
  console.log('  preview host visible:', hostVisible, '| editor hidden:', editorHidden > 0);
  if (hostVisible) P('browser preview tab opens and preview host becomes visible');
  else F('browser preview host did not become visible');
  if (editorHidden > 0) P('Monaco editor is hidden while preview tab is active');
  else F('Monaco editor should be hidden while a preview tab is active');

  const iframeSrc = await win.locator('#preview-content iframe').getAttribute('src').catch(() => null);
  console.log('  iframe src:', iframeSrc);
  if (iframeSrc && iframeSrc.includes('127.0.0.1') && previewInfo && iframeSrc.includes(String(previewInfo.port))) {
    P('browser tab iframe auto-navigated to the workspace preview server');
  } else {
    F('iframe src unexpected: ' + iframeSrc);
  }

  // Check the served HTML actually renders our fixture
  const frame = win.frameLocator('#preview-content iframe');
  const greetingText = await frame.locator('#greeting').textContent({ timeout: 5000 }).catch((e) => 'ERROR: ' + e.message);
  console.log('  fixture page content via iframe:', greetingText);
  if (greetingText === 'Hello from preview') P('preview server correctly served the real workspace index.html');
  else F('preview server content mismatch: ' + greetingText);

  // ===================== FEATURE 3: Markdown preview =====================
  console.log('\n--- Feature 3: Markdown preview ---');
  // Open the README.md file via the file tree (file-tree-entry rows open
  // on a single click -- see fileTree.js's own click listener).
  const readmeNode = win.locator('.file-tree-entry', { hasText: 'README.md' });
  if (await readmeNode.count() > 0) {
    await readmeNode.first().click();
  } else {
    console.log('  (README.md row not found via .file-tree-entry)');
  }
  await win.waitForTimeout(1000);
  const mdBtnHidden = await win.locator('#open-md-preview-btn').isHidden().catch(() => true);
  console.log('  markdown preview button hidden:', mdBtnHidden);
  if (!mdBtnHidden) P('Preview button appears when a .md file is the active tab');
  else F('Preview button did not appear for README.md — file may not have opened correctly');

  if (!mdBtnHidden) {
    await win.locator('#open-md-preview-btn').click();
    await win.waitForTimeout(800);
    const renderedBold = await win.locator('#preview-content .preview-doc-body strong').first().textContent().catch(() => null);
    const renderedCode = await win.locator('#preview-content .preview-doc-body pre code').count().catch(() => 0);
    console.log('  rendered <strong>:', renderedBold, '| code block count:', renderedCode);
    if (renderedBold === 'bold') P('Markdown renders real HTML (bold text) via marked+DOMPurify');
    else F('Markdown bold text did not render correctly: ' + renderedBold);
    if (renderedCode > 0) P('Markdown code fence rendered as a real <pre><code> block');
    else F('Markdown code fence did not render');
  }

  console.log(`\n=== New features verification: ${pass} passed, ${fail} failed ===`);
  await app.close().catch(() => {});
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
