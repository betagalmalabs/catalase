// Direct repro of the reported B2 defect against the REAL INSTALLED 1.0.8
// build (not dev mode, not the dist/win-unpacked copy) -- confirms whether
// quitting normally after opening a workspace actually writes an on-close
// VCM snapshot when the app started its own backend (no ai-backend.exe
// running beforehand).
const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const WORKSPACE = 'D:\\CatalaseTestProjects\\b2-repro-workspace';
const SNAPSHOT_DIR = path.join(WORKSPACE, '.catalase', 'context');

(async () => {
  // Clean any prior snapshot files so this run's result is unambiguous.
  if (fs.existsSync(SNAPSHOT_DIR)) {
    for (const f of fs.readdirSync(SNAPSHOT_DIR)) fs.unlinkSync(path.join(SNAPSHOT_DIR, f));
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const exePath = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Catalase', 'Catalase.exe');
  const t0 = Date.now();
  const app = await electron.launch({ executablePath: exePath, env });

  // Monkeypatch the native folder-picker dialog in the MAIN process (this is
  // the real packaged app.isPackaged===true build, so aiBackend.js's
  // startBundledBackend() actually runs and spawns its own ai-backend.exe --
  // exactly the "app owns its backend" condition B2 is scoped to, unlike
  // sweep-VCM-shutdown-race.js which only runs main.js in dev mode where
  // that early-returns).
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, WORKSPACE);

  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  // Open the workspace folder via the real file-tree "Open Folder" button,
  // waiting for the real repo-map indexing-complete console signal rather
  // than a guessed timeout (same fix sweep-VCM-shutdown-race.js applied).
  const indexedPromise = new Promise((resolve) => {
    const handler = (msg) => {
      if (/\[repo-map\] indexed/.test(msg.text())) {
        win.off('console', handler);
        resolve();
      }
    };
    win.on('console', handler);
  });
  await win.locator('#file-tree-open-btn').click();
  await Promise.race([indexedPromise, new Promise((r) => setTimeout(r, 10000))]);
  await win.waitForTimeout(500);

  console.log('Quitting now...');
  const tQuitStart = Date.now();
  await app.close();
  const tQuitEnd = Date.now();
  console.log(`Quit took ${(tQuitEnd - tQuitStart)}ms (total session ${(tQuitEnd - t0)}ms)`);

  await new Promise((r) => setTimeout(r, 1000));
  const files = fs.existsSync(SNAPSHOT_DIR) ? fs.readdirSync(SNAPSHOT_DIR) : [];
  console.log('Snapshot dir contents after quit:', files);
  if (files.length > 0) {
    console.log('RESULT: snapshot WAS written -- B2 does not reproduce');
  } else {
    console.log('RESULT: snapshot was NOT written -- B2 REPRODUCES');
  }
  process.exit(files.length > 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
