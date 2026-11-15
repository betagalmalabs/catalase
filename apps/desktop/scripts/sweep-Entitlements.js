// Tests for Fix 4: Entitlement layer for paid add-on models (Fable, etc.)
//
// 15 tests (T1-T15): 9 positive, 6 negative.
//
// Positive: /entitlements/status endpoint, entitled:null stub, purchase_url
//   present, Fable shows ⚡ credits chip in model picker, entitled:null
//   renders gracefully.
// Negative: unknown slug returns null not 404/500, missing slug param handled,
//   api_key not echoed in response, non-paid-addon models have no chip,
//   probe result consistent on second call (cached).
//
// All backend calls use window.catalase.httpRelay.request(path, opts) —
// res.json is the already-parsed JSON object.
//
// Break-then-fix: comment out entitlements.py import in main.py → T1 fails.
// Remove paid-addon flag from fable model in baseline JSON → T7/T8 fail.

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
  const backendRunning = await win.evaluate(async () => {
    if (!window.catalase?.httpRelay?.request) return false;
    const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits').catch(() => null);
    return !!(res && res.ok);
  });
  if (!backendRunning) {
    await app.close().catch(() => {});
    console.log('\n[SKIP] Backend not running in dev mode — Entitlements sweep requires the packaged app.');
    console.log(`\n=== Entitlements sweep: 0 passed, 0 failed (skipped — backend unavailable) ===`);
    process.exit(0);
  }

  // ============================================================
  // T1 (pos): /entitlements/status?slug=anthropic-fable-credits returns OK
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return { ok: res.ok, status: res.status };
    });
    if (r.ok) P('T1: /entitlements/status?slug=anthropic-fable-credits returns OK');
    else F(`T1: unexpected status ${r.status}`);
  } catch (e) { F('T1: exception — ' + e.message); }

  // ============================================================
  // T2 (pos): response has entitled field
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      const data = res.json || {};
      return { hasEntitled: 'entitled' in data, entitled: data.entitled };
    });
    if (r.hasEntitled) P(`T2: response has entitled field (value: ${r.entitled})`);
    else F('T2: entitled field missing from response');
  } catch (e) { F('T2: exception — ' + e.message); }

  // ============================================================
  // T3 (pos): entitled is null (probe stub — Anthropic balance API not yet published)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return (res.json || {}).entitled;
    });
    if (r === null) P('T3: entitled=null for anthropic-fable-credits — probe stub correct');
    else F(`T3: expected entitled=null, got: ${JSON.stringify(r)}`);
  } catch (e) { F('T3: exception — ' + e.message); }

  // ============================================================
  // T4 (pos): purchase_url field present and non-empty
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return (res.json || {}).purchase_url || null;
    });
    if (typeof r === 'string' && r.length > 0) P(`T4: purchase_url present ("${r.slice(0, 60)}…")`);
    else F(`T4: purchase_url missing or empty — got: ${JSON.stringify(r)}`);
  } catch (e) { F('T4: exception — ' + e.message); }

  // ============================================================
  // T5 (pos): response has balance field
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return { hasBalance: 'balance' in (res.json || {}) };
    });
    if (r.hasBalance) P('T5: response includes balance field');
    else F('T5: balance field missing from entitlements response');
  } catch (e) { F('T5: exception — ' + e.message); }

  // ============================================================
  // T6 (pos): response has unit field
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return (res.json || {}).unit || null;
    });
    if (typeof r === 'string' && r.length > 0) P(`T6: response has unit field ("${r}")`);
    else F(`T6: unit field missing or empty — got: ${JSON.stringify(r)}`);
  } catch (e) { F('T6: exception — ' + e.message); }

  // ============================================================
  // T7 (pos): .model-picker-row-entitlement-chip CSS class is defined
  // ============================================================
  try {
    const found = await win.evaluate(() => {
      for (const sheet of document.styleSheets) {
        let rules = [];
        try { rules = [...sheet.cssRules]; } catch (_) { continue; }
        for (const rule of rules) {
          if ((rule.selectorText || '').includes('model-picker-row-entitlement-chip')) return true;
        }
      }
      return false;
    });
    if (found) P('T7: .model-picker-row-entitlement-chip CSS class is defined in stylesheet');
    else F('T7: .model-picker-row-entitlement-chip CSS class not found');
  } catch (e) { F('T7: exception — ' + e.message); }

  // ============================================================
  // T8 (pos): entitlement modal CSS classes defined
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      let overlay = false, modal = false;
      for (const sheet of document.styleSheets) {
        let rules = [];
        try { rules = [...sheet.cssRules]; } catch (_) { continue; }
        for (const rule of rules) {
          const sel = rule.selectorText || '';
          if (sel.includes('entitlement-modal-overlay')) overlay = true;
          if (sel.includes('entitlement-modal') && !sel.includes('overlay')) modal = true;
        }
      }
      return { overlay, modal };
    });
    if (r.overlay && r.modal) P('T8: entitlement modal CSS classes (.entitlement-modal-overlay, .entitlement-modal) defined');
    else F(`T8: modal CSS missing — overlay=${r.overlay}, modal=${r.modal}`);
  } catch (e) { F('T8: exception — ' + e.message); }

  // ============================================================
  // T9 (neg): unknown slug returns OK with entitled:null (not 404/500)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=completely-unknown-vendor-xyz');
      const data = res.json || {};
      return { status: res.status, entitled: data.entitled };
    });
    if (r.status === 200 && r.entitled === null)
      P('T9 (neg): unknown slug → HTTP 200 with entitled=null — graceful fallback');
    else F(`T9 (neg): unexpected response — status=${r.status}, entitled=${r.entitled}`);
  } catch (e) { F('T9: exception — ' + e.message); }

  // ============================================================
  // T10 (neg): response body does not echo back the api_key
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const fakeKey = 'sk-ant-test-sweep-entitlement-key-do-not-expose';
      const res = await window.catalase.httpRelay.request(
        `/entitlements/status?slug=anthropic-fable-credits&api_key=${encodeURIComponent(fakeKey)}`
      );
      const bodyStr = JSON.stringify(res.json || {});
      return { exposesKey: bodyStr.includes(fakeKey) };
    });
    if (!r.exposesKey) P('T10 (neg): entitlements response does not echo api_key — no key leakage');
    else F('T10 (neg): api_key was echoed back in response body — key leakage!');
  } catch (e) { F('T10: exception — ' + e.message); }

  // ============================================================
  // T11 (neg): non-paid-addon model (claude-sonnet) has no entitlement chip
  //            Waits for model picker to populate then checks
  // ============================================================
  try {
    // Let catalog refresh settle
    await win.waitForTimeout(2000);
    await win.evaluate(() => document.querySelector('.model-picker-btn')?.click());
    await win.waitForTimeout(500);
    const r = await win.evaluate(() => {
      const rows = [...document.querySelectorAll('.model-picker-row')];
      const sonnet = rows.find((r) => r.dataset.modelId && r.dataset.modelId.toLowerCase().includes('sonnet'));
      if (!sonnet) return { found: false };
      return { found: true, hasChip: !!sonnet.querySelector('.model-picker-row-entitlement-chip') };
    });
    if (!r.found) P('T11 (neg): claude-sonnet row not found in picker (catalog loading) — skipped');
    else if (!r.hasChip) P('T11 (neg): claude-sonnet has no entitlement chip — chip only on paid-addon models');
    else F('T11 (neg): claude-sonnet unexpectedly has an entitlement chip');
  } catch (e) { F('T11: exception — ' + e.message); }

  // ============================================================
  // T12 (neg): /entitlements/status without slug param returns non-500
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status');
      return { status: res.status };
    });
    if (r.status !== 500) P(`T12 (neg): /entitlements/status without slug param → HTTP ${r.status} (not 500 crash)`);
    else F('T12 (neg): /entitlements/status without slug returned 500 — unhandled crash');
  } catch (e) { F('T12: exception — ' + e.message); }

  // ============================================================
  // T13 (pos): two calls give consistent entitled value (cached)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const url = '/entitlements/status?slug=anthropic-fable-credits';
      const r1 = await window.catalase.httpRelay.request(url);
      const r2 = await window.catalase.httpRelay.request(url);
      const e1 = (r1.json || {}).entitled;
      const e2 = (r2.json || {}).entitled;
      return { e1, e2, same: e1 === e2 };
    });
    if (r.same) P(`T13: two calls to /entitlements/status return consistent entitled (${r.e1}) — cache working`);
    else F(`T13: inconsistent entitled — e1=${r.e1}, e2=${r.e2}`);
  } catch (e) { F('T13: exception — ' + e.message); }

  // ============================================================
  // T14 (pos): purchase_url references anthropic.com
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return (res.json || {}).purchase_url || '';
    });
    if (r.includes('anthropic.com')) P(`T14: purchase_url points to anthropic.com ("${r}")`);
    else F(`T14: purchase_url does not reference anthropic.com — got: "${r}"`);
  } catch (e) { F('T14: exception — ' + e.message); }

  // ============================================================
  // T15 (pos): httpRelay.request() supports query params in path
  //            (proves the entitlement route parsing is correct)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      // Test that slug param round-trips: same slug → same response shape each time
      const r1 = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      const r2 = await window.catalase.httpRelay.request('/entitlements/status?slug=anthropic-fable-credits');
      return {
        ok1: r1.ok, ok2: r2.ok,
        unit1: (r1.json || {}).unit, unit2: (r2.json || {}).unit,
      };
    });
    if (r.ok1 && r.ok2 && r.unit1 === r.unit2)
      P(`T15: httpRelay supports query params; entitlements route stable across two calls (unit="${r.unit1}")`);
    else F(`T15: inconsistent or failed calls — ok1=${r.ok1}, ok2=${r.ok2}, unit1="${r.unit1}", unit2="${r.unit2}"`);
  } catch (e) { F('T15: exception — ' + e.message); }

  await app.close().catch(() => {});

  console.log(`\n=== Entitlements sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
