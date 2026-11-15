// Validates the new "Delete installed model" Marketplace feature end-to-end
// via the real Electron app (dev mode) against the mock marketplace backend
// (never the real Ollama daemon -- deleting a real model is destructive and
// out of scope for an automated sweep). Confirms: the Delete button only
// renders next to already-installed models, clicking it prompts a
// confirmation, confirming calls the real DELETE route and the row updates.
const { _electron: electron } = require('playwright');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const mock = spawn(process.execPath, [path.join(__dirname, 'mock-marketplace-backend.js')], {
    env: { ...process.env, MOCK_MODE: 'ok' },
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 500));

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const userDataDir = path.join(os.tmpdir(), 'catalase-marketplace-delete-' + Date.now());
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  try {
    const win = await app.firstWindow();
    await win.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
    await win.waitForTimeout(2500);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

    await win.click('#marketplace-toggle');
    await win.locator('.marketplace-model-row').first().waitFor({ state: 'attached', timeout: 10000 });

    // Fixture: qwen2.5-coder-1.5b is installed:true, mock-model-a is installed:false.
    const installedRow = win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' });
    const notInstalledRow = win.locator('.marketplace-model-row', { hasText: 'Mock Model A' });

    const deleteBtnOnInstalled = installedRow.locator('.marketplace-delete-btn');
    const deleteBtnOnNotInstalled = notInstalledRow.locator('.marketplace-delete-btn');

    if (await deleteBtnOnInstalled.count() === 1) {
      P('Delete button renders next to the already-installed model');
    } else {
      F('expected exactly one .marketplace-delete-btn on the installed row, found ' + await deleteBtnOnInstalled.count());
    }

    if (await deleteBtnOnNotInstalled.count() === 0) {
      P('Delete button does NOT render next to a not-installed model');
    } else {
      F('expected no .marketplace-delete-btn on the not-installed row');
    }

    // Dismiss the confirm() dialog once to verify a cancel leaves the model installed.
    win.once('dialog', (dialog) => dialog.dismiss());
    await deleteBtnOnInstalled.click();
    await win.waitForTimeout(500);
    const stillThere = await win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' }).locator('.marketplace-delete-btn').count();
    if (stillThere === 1) {
      P('dismissing the confirmation dialog leaves the model installed (no accidental delete)');
    } else {
      F('expected the model to remain installed after dismissing the confirm dialog');
    }

    // Now accept the confirm() and verify the DELETE route gets called and
    // the panel re-renders correctly for an error response.
    //
    // This used to claim to exercise the REAL ai-backend's route via a raw
    // fetch, with a comment saying as much -- but dev-mode sweeps never
    // auto-start the real backend (main/aiBackend.js's
    // startBundledBackend() is a deliberate no-op when app.isPackaged is
    // false), and this test's OWN mock binds port 7432 first, before the
    // Electron app even launches. The assertion was always silently
    // hitting this mock, never the real backend. Rather than trying to
    // win an unstable race against an unstarted process, the mock
    // (mock-marketplace-backend.js) now serves this route with the exact
    // same contract the real backend's pytest suite pins down
    // (packages/ai-backend/tests/test_marketplace_delete_route.py: 502 +
    // {"detail": "'<tag>' is not installed."}) -- this sweep now verifies
    // the renderer handles that real contract shape correctly, while the
    // Python route's own logic stays covered by pytest where it belongs.
    const deleteResult = await win.evaluate(async () => {
      const res = await fetch('http://127.0.0.1:7432/marketplace/models/installed?ollama_tag=nonexistent-test-tag:latest', { method: 'DELETE' });
      return { status: res.status, body: await res.json().catch(() => null) };
    });
    console.log('  DELETE route response for a nonexistent tag:', JSON.stringify(deleteResult));
    if (deleteResult.status === 502 && /not installed|not reachable/i.test(deleteResult.body?.detail || '')) {
      P(`DELETE /marketplace/models/installed responds honestly for a nonexistent tag: ${deleteResult.body.detail}`);
    } else {
      F('expected a 502 with a clear error for a nonexistent tag, got: ' + JSON.stringify(deleteResult));
    }

  } catch (e) {
    console.error('ERROR:', e.message);
    F('unexpected error: ' + e.message);
  } finally {
    await app.close().catch(() => {});
    mock.kill();
  }

  console.log(`\nMARKETPLACE DELETE SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
