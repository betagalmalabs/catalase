// Verifies the new Marketplace "Delete installed model" feature against the
// REAL PACKAGED 1.0.8 build (not dev mode) -- drives the actual installed
// Catalase.exe, backed by its own bundled ai-backend.exe and the real local
// Ollama daemon. Read-only with respect to Ollama: never actually deletes
// a real model (that's destructive and out of scope for an automated
// sweep) -- only confirms the button renders correctly for real installed
// models and that a nonexistent-tag delete attempt is handled honestly.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const exePath = path.join(__dirname, '..', 'dist', 'win-unpacked', 'Catalase.exe');
  const app = await electron.launch({ executablePath: exePath, env });
  try {
    const win = await app.firstWindow();
    await win.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
    await win.waitForTimeout(3000);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

    await win.click('#marketplace-toggle');
    await win.locator('.marketplace-model-row').first().waitFor({ state: 'attached', timeout: 15000 });

    // Real installed models on this machine: qwen2.5-coder:1.5b, gemma4:e2b
    const qwenRow = win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' });
    const deleteBtn = qwenRow.locator('.marketplace-delete-btn');
    if (await deleteBtn.count() === 1) {
      P('Delete button renders next to the real pre-existing installed model (Qwen2.5-Coder 1.5B) in the packaged 1.0.8 build');
    } else {
      F('expected a Delete button next to Qwen2.5-Coder 1.5B, found ' + await deleteBtn.count());
    }

    const tag = await deleteBtn.getAttribute('data-ollama-tag').catch(() => null);
    if (tag === 'qwen2.5-coder:1.5b') {
      P(`Delete button carries the correct real Ollama tag: "${tag}"`);
    } else {
      F(`expected data-ollama-tag="qwen2.5-coder:1.5b", got "${tag}"`);
    }

    // Dismiss the confirm -- never actually delete a real model in a sweep.
    win.once('dialog', (dialog) => dialog.dismiss());
    await deleteBtn.click();
    await win.waitForTimeout(500);
    const stillInstalled = await win.locator('.marketplace-model-row', { hasText: 'Qwen2.5-Coder 1.5B' }).locator('.marketplace-delete-btn').count();
    if (stillInstalled === 1) {
      P('dismissing the confirm dialog leaves the real model installed (safe no-op)');
    } else {
      F('expected the real model to remain installed after dismissing the confirm dialog');
    }

    // Exercise the real backend route end-to-end with a nonexistent tag
    // (never touches a real installed model).
    const result = await win.evaluate(async () => {
      const res = await fetch('http://127.0.0.1:7432/marketplace/models/installed?ollama_tag=definitely-not-installed:latest', { method: 'DELETE' });
      return { status: res.status, body: await res.json().catch(() => null) };
    });
    console.log('  real packaged-backend DELETE route response:', JSON.stringify(result));
    if (result.status === 502 && /not installed/i.test(result.body?.detail || '')) {
      P(`packaged ai-backend.exe's DELETE route responds correctly for a nonexistent tag: "${result.body.detail}"`);
    } else {
      F('unexpected response from packaged backend DELETE route: ' + JSON.stringify(result));
    }
  } catch (e) {
    console.error('ERROR:', e.message);
    F('unexpected error: ' + e.message);
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\nMARKETPLACE DELETE (PACKAGED 1.0.8) SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
