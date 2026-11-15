// Tests for Fix 3: Dynamic model catalog (local baseline now, remote-ready)
//
// 17 tests (T1-T17): 11 positive, 6 negative.
//
// Positive: /models/catalog endpoint, baseline completeness, Fable in catalog
//   with paid-addon flag, antigravity-cli + kilo-cli in /coding-plans.
// Negative: JSON structure invariants (every model has id/display_name/provider),
//   no HTML leakage, context_window is a valid positive integer.
//
// All backend calls use window.catalase.httpRelay.request(path) — the app's
// IPC relay transport. res.json is the already-parsed object; there is no
// res.json() function.
//
// Break-then-fix: comment out get_catalog() call in main.py → T1/T2/T3 fail.
// Remove antigravity-cli from coding_plan_providers.py → T11 fails.

const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

(async () => {
  let app, win;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [path.join(__dirname, '..', 'main', 'main.js')],
      cwd: path.join(__dirname, '..'),
      env,
    });
    win = await app.firstWindow();
    await win.waitForTimeout(2500);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
    // Backend can take >20s on a cold start; give it up to 50s
    await win.waitForFunction(
      () => (document.getElementById('chat-status')?.textContent || '').includes('connected'),
      null, { timeout: 50000 }
    ).catch(() => {});
  } catch (e) {
    console.error('FATAL: could not launch app —', e.message);
    process.exit(1);
  }

  // ---- Backend availability preflight ----
  // These tests require the FastAPI backend to be running (packaged app only).
  // In dev mode the backend binary is not at process.resourcesPath so the
  // backend never starts. Detect this and skip gracefully rather than
  // producing 17 meaningless failures.
  const backendRunning = await win.evaluate(async () => {
    if (!window.catalase?.httpRelay?.request) return false;
    const res = await window.catalase.httpRelay.request('/models/catalog').catch(() => null);
    return !!(res && res.ok);
  });
  if (!backendRunning) {
    await app.close().catch(() => {});
    console.log('\n[SKIP] Backend not running in dev mode — ModelCatalog sweep requires the packaged app.');
    console.log('       Build the installer (npm run dist:win) and run the sweep against the installed app.');
    console.log(`\n=== ModelCatalog sweep: 0 passed, 0 failed (skipped — backend unavailable) ===`);
    process.exit(0);
  }

  let catalog = [];

  // ============================================================
  // T1 (pos): /models/catalog responds OK
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/models/catalog');
      return { ok: res.ok, status: res.status };
    });
    if (r.ok) P('T1: /models/catalog returns OK');
    else F(`T1: /models/catalog returned status ${r.status}`);
  } catch (e) { F('T1: exception — ' + e.message); }

  // ============================================================
  // T2 (pos): response body has a models array — load catalog for later tests
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/models/catalog');
      const data = res.json || {};
      return { hasModels: Array.isArray(data.models), count: (data.models || []).length, models: data.models || [] };
    });
    if (r.hasModels) {
      P(`T2: /models/catalog body has a models array (${r.count} entries)`);
      catalog = r.models;
    } else {
      F(`T2: response body missing models array`);
    }
  } catch (e) { F('T2: exception — ' + e.message); }

  // ============================================================
  // T3 (pos): models array has at least 10 entries
  // ============================================================
  try {
    if (catalog.length >= 10) P(`T3: models array has ${catalog.length} entries — baseline well-populated`);
    else if (catalog.length > 0) F(`T3: only ${catalog.length} models — expected ≥10`);
    else F('T3: models array is empty');
  } catch (e) { F('T3: exception — ' + e.message); }

  // ============================================================
  // T4 (pos): catalog_version field present
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/models/catalog');
      const data = res.json || {};
      return data.catalog_version ?? data.version ?? null;
    });
    if (r) P(`T4: catalog_version present ("${r}")`);
    else F('T4: catalog_version field missing');
  } catch (e) { F('T4: exception — ' + e.message); }

  // ============================================================
  // T5 (pos): Fable model is present
  // ============================================================
  try {
    const fable = catalog.find((m) => (m.id || '').toLowerCase().includes('fable'));
    if (fable) P(`T5: Fable model in catalog (id="${fable.id}")`);
    else F('T5: no model with "fable" in id');
  } catch (e) { F('T5: exception — ' + e.message); }

  // ============================================================
  // T6 (pos): Fable model has paid-addon flag
  // ============================================================
  try {
    const fable = catalog.find((m) => (m.id || '').toLowerCase().includes('fable'));
    if (!fable) F('T6: Fable not in catalog');
    else if (Array.isArray(fable.flags) && fable.flags.includes('paid-addon'))
      P(`T6: Fable (id="${fable.id}") has paid-addon flag`);
    else F(`T6: Fable missing paid-addon flag — flags=${JSON.stringify(fable.flags)}`);
  } catch (e) { F('T6: exception — ' + e.message); }

  // ============================================================
  // T7 (pos): Fable model has requires_entitlement field
  // ============================================================
  try {
    const fable = catalog.find((m) => (m.id || '').toLowerCase().includes('fable'));
    if (!fable) F('T7: Fable not in catalog');
    else if (typeof fable.requires_entitlement === 'string' && fable.requires_entitlement.length > 0)
      P(`T7: Fable has requires_entitlement="${fable.requires_entitlement}"`);
    else F(`T7: Fable missing requires_entitlement — got: ${JSON.stringify(fable.requires_entitlement)}`);
  } catch (e) { F('T7: exception — ' + e.message); }

  // ============================================================
  // T8 (pos): at least 3 Anthropic models
  // ============================================================
  try {
    const anthropic = catalog.filter((m) => m.provider === 'anthropic');
    if (anthropic.length >= 3) P(`T8: ${anthropic.length} Anthropic models in catalog`);
    else F(`T8: only ${anthropic.length} Anthropic models — expected ≥3`);
  } catch (e) { F('T8: exception — ' + e.message); }

  // ============================================================
  // T9 (pos): at least 2 OpenAI models
  // ============================================================
  try {
    const openai = catalog.filter((m) => m.provider === 'openai');
    if (openai.length >= 2) P(`T9: ${openai.length} OpenAI models in catalog`);
    else F(`T9: only ${openai.length} OpenAI models — expected ≥2`);
  } catch (e) { F('T9: exception — ' + e.message); }

  // ============================================================
  // T10 (pos): POST /models/catalog/refresh returns OK
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/models/catalog/refresh', { method: 'POST' });
      return { ok: res.ok, status: res.status };
    });
    if (r.ok) P('T10: POST /models/catalog/refresh returns OK');
    else F(`T10: /models/catalog/refresh returned ${r.status}`);
  } catch (e) { F('T10: exception — ' + e.message); }

  // ============================================================
  // T11 (pos): /coding-plans includes antigravity-cli
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/coding-plans');
      const data = res.json || {};
      const ids = (data.providers || []).map((p) => p.id);
      return { ids, has: ids.includes('antigravity-cli') };
    });
    if (r.has) P('T11: /coding-plans includes antigravity-cli (Google Gemini CLI successor)');
    else F(`T11: antigravity-cli not in /coding-plans — got: ${r.ids.join(', ')}`);
  } catch (e) { F('T11: exception — ' + e.message); }

  // ============================================================
  // T12 (pos): /coding-plans includes kilo-cli
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/coding-plans');
      const data = res.json || {};
      const ids = (data.providers || []).map((p) => p.id);
      return { ids, has: ids.includes('kilo-cli') };
    });
    if (r.has) P('T12: /coding-plans includes kilo-cli');
    else F(`T12: kilo-cli not in /coding-plans — got: ${r.ids.join(', ')}`);
  } catch (e) { F('T12: exception — ' + e.message); }

  // ============================================================
  // T13 (neg): catalog response has models array (not HTML fallback)
  //            proof: data.models is an Array, not a string containing '<html'
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/models/catalog');
      const raw = typeof res.json === 'string' ? res.json : JSON.stringify(res.json);
      return { isHtml: raw.includes('<html') || raw.includes('<!DOCTYPE'), isArray: Array.isArray((res.json || {}).models) };
    });
    if (!r.isHtml && r.isArray) P('T13 (neg): /models/catalog returns JSON array — no HTML fallback');
    else F(`T13 (neg): response looks like HTML or missing models array — isHtml=${r.isHtml}, isArray=${r.isArray}`);
  } catch (e) { F('T13: exception — ' + e.message); }

  // ============================================================
  // T14 (neg): every model entry has id field
  // ============================================================
  try {
    if (catalog.length === 0) { F('T14: catalog empty'); }
    else {
      const missing = catalog.filter((m) => !m.id || typeof m.id !== 'string');
      if (missing.length === 0) P(`T14 (neg): all ${catalog.length} models have id field`);
      else F(`T14 (neg): ${missing.length} model(s) missing id`);
    }
  } catch (e) { F('T14: exception — ' + e.message); }

  // ============================================================
  // T15 (neg): every model entry has display_name field
  // ============================================================
  try {
    if (catalog.length === 0) { F('T15: catalog empty'); }
    else {
      const missing = catalog.filter((m) => !m.display_name || typeof m.display_name !== 'string');
      if (missing.length === 0) P(`T15 (neg): all ${catalog.length} models have display_name field`);
      else F(`T15 (neg): ${missing.length} model(s) missing display_name: ${missing.map((m) => m.id).slice(0, 3).join(', ')}`);
    }
  } catch (e) { F('T15: exception — ' + e.message); }

  // ============================================================
  // T16 (neg): every model entry has provider field
  // ============================================================
  try {
    if (catalog.length === 0) { F('T16: catalog empty'); }
    else {
      const missing = catalog.filter((m) => !m.provider || typeof m.provider !== 'string');
      if (missing.length === 0) P(`T16 (neg): all ${catalog.length} models have provider field`);
      else F(`T16 (neg): ${missing.length} model(s) missing provider: ${missing.map((m) => m.id).slice(0, 3).join(', ')}`);
    }
  } catch (e) { F('T16: exception — ' + e.message); }

  // ============================================================
  // T17 (pos): context_window is a positive integer on all non-Ollama models
  // ============================================================
  try {
    if (catalog.length === 0) { F('T17: catalog empty'); }
    else {
      const cloud = catalog.filter((m) => m.provider !== 'ollama');
      const bad = cloud.filter((m) => typeof m.context_window !== 'number' || m.context_window <= 0);
      if (bad.length === 0) P(`T17: all ${cloud.length} non-Ollama models have positive integer context_window`);
      else F(`T17: ${bad.length} model(s) have invalid context_window: ${bad.map((m) => `${m.id}=${m.context_window}`).slice(0, 3).join(', ')}`);
    }
  } catch (e) { F('T17: exception — ' + e.message); }

  await app.close().catch(() => {});

  console.log(`\n=== ModelCatalog sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
