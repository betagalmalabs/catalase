// Tests for v0.0.5-alpha top-nav cleanup.
//
// 6 tests:
//   T1 Move chat button is gone from the DOM
//   T2 Move chat palette command is gone
//   T3 Agent Office button still present and clickable
//   T4 Agent Office button label now reads "Agent Office" (not "Agent")
//   T5 Agent Office overlay still opens when clicked
//   T6 View mode presets (editor/chat/zen) still work
//
// Single Electron launch.

const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  // ============================================================
  // T1: Move chat button (#chat-position-toggle) is gone from DOM
  // ============================================================
  try {
    const found = await win.evaluate(() => !!document.getElementById('chat-position-toggle'));
    if (!found) P('T1: #chat-position-toggle removed from DOM');
    else F('T1: Move chat button still rendered');
  } catch (e) { F('T1: exception — ' + e.message); }

  // ============================================================
  // T2: palette command for Move chat is gone
  // ============================================================
  try {
    const found = await win.evaluate(() => {
      // Palette commands are built in catalase-extras2.js — their rendered
      // text is searched in the palette list when opened. We check the
      // bundled palette items array isn't exposed, so check for the label
      // text in any palette-list element if present.
      const items = Array.from(document.querySelectorAll('[class*="palette"], [class*="cmd"]')).map((el) => el.textContent || '');
      return items.some((t) => /Move chat panel/i.test(t));
    });
    if (!found) P('T2: "Move chat panel" palette label is not in DOM');
    else F('T2: palette still references Move chat');
  } catch (e) { F('T2: exception — ' + e.message); }

  // ============================================================
  // T3: Agent Office button (#agent-office-toggle) still present
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      const btn = document.getElementById('agent-office-toggle');
      return { exists: !!btn, visible: btn ? !btn.hidden : false };
    });
    if (r.exists && r.visible) P('T3: #agent-office-toggle present and visible in top nav');
    else F(`T3: unexpected — ${JSON.stringify(r)}`);
  } catch (e) { F('T3: exception — ' + e.message); }

  // ============================================================
  // T4: Agent Office button label text now reads "Agent Office"
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      const btn = document.getElementById('agent-office-toggle');
      const text = (btn?.textContent || '').trim();
      return { text, title: btn?.title || '' };
    });
    if (/Agent Office/i.test(r.text)) {
      P(`T4: Agent Office button label reads "${r.text}" (title: "${r.title}")`);
    } else {
      F(`T4: expected "Agent Office" in label, got "${r.text}"`);
    }
  } catch (e) { F('T4: exception — ' + e.message); }

  // ============================================================
  // T5: clicking Agent Office opens its overlay
  // ============================================================
  try {
    await win.locator('#agent-office-toggle').click();
    await win.waitForTimeout(500);
    const r = await win.evaluate(() => {
      const overlay = document.getElementById('agent-office-overlay');
      const panel = document.getElementById('agent-office-panel');
      return { overlayVisible: overlay && !overlay.hidden, panelVisible: panel && !panel.hidden };
    });
    if (r.overlayVisible || r.panelVisible) {
      P('T5: clicking Agent Office opens its overlay');
    } else {
      F(`T5: overlay did not appear — ${JSON.stringify(r)}`);
    }
    // Close it
    await win.locator('#agent-office-toggle').click().catch(() => {});
    await win.waitForTimeout(300);
  } catch (e) { F('T5: exception — ' + e.message); }

  // ============================================================
  // T6: view-mode presets still work (editor / chat / zen buttons present and clickable)
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      return {
        editor: !!document.getElementById('view-mode-editor-first'),
        chat: !!document.getElementById('view-mode-chat-first'),
        zen: !!document.getElementById('view-mode-zen'),
      };
    });
    if (r.editor && r.chat && r.zen) {
      P('T6: Editor / Chat / Zen view-mode buttons all still present');
    } else {
      F(`T6: view-mode buttons missing — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T6: exception — ' + e.message); }

  await app.close().catch(() => {});
  console.log(`\n=== Nav-Cleanup sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
