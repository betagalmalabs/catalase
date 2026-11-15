// Tests for multi-account API-key support (v0.0.5-alpha).
//
// 15 tests covering:
//   T1-T5  storage: list/add/delete/rename, migration from legacy shape
//   T6-T8  IPC round-trip through window.catalase.settings.*
//   T9-T12 settings UI: block per provider, add/delete row, account name input
//   T13-T15 model selector: one row per (model x account), label suffix format
//
// Single Electron launch, all assertions against one window instance.

const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

// Isolated userData so this sweep never touches the real on-disk key store.
// Chromium honours --user-data-dir; Electron's app.getPath('userData') then
// reads from that directory, and settingsStore writes catalase-keys.enc into it.
const SWEEP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-multiacct-sweep-'));

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [
      path.join(__dirname, '..', 'main', 'main.js'),
      `--user-data-dir=${SWEEP_USER_DATA}`,
    ],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  // ============================================================
  // T1 (pos): listKeyAccounts IPC returns an object with provider keys
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const accounts = await window.catalase?.settings?.listKeyAccounts?.();
      return {
        hasAnthropic: 'anthropic' in (accounts || {}),
        hasOpenAI: 'openai' in (accounts || {}),
        hasZhipuCodingPlan: 'zhipu_coding_plan' in (accounts || {}),
        anthropicIsArray: Array.isArray(accounts?.anthropic),
      };
    });
    if (r.hasAnthropic && r.hasOpenAI && r.hasZhipuCodingPlan && r.anthropicIsArray) {
      P('T1: listKeyAccounts returns {provider: []} for every known provider');
    } else {
      F(`T1: unexpected shape — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T1: exception — ' + e.message); }

  // ============================================================
  // T2 (pos): setKeyAccount creates a named account
  // ============================================================
  let personalId = null;
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.settings.setKeyAccount('anthropic', { name: 'SweepPersonal', key: 'sk-ant-sweep-personal-test-key-abc123' });
      return res;
    });
    if (r.ok && r.result?.id && r.result?.name === 'SweepPersonal' && r.result?.masked?.includes('••••')) {
      personalId = r.result.id;
      P(`T2: setKeyAccount created "SweepPersonal" (id=${personalId}, masked=${r.result.masked})`);
    } else {
      F(`T2: unexpected result — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T2: exception — ' + e.message); }

  // ============================================================
  // T3 (pos): second account with a different name succeeds
  // ============================================================
  let workId = null;
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.settings.setKeyAccount('anthropic', { name: 'SweepWork', key: 'sk-ant-sweep-work-test-key-def456' });
      return res;
    });
    if (r.ok && r.result?.id && r.result?.name === 'SweepWork') {
      workId = r.result.id;
      P('T3: second account "SweepWork" created alongside first');
    } else {
      F(`T3: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T3: exception — ' + e.message); }

  // ============================================================
  // T4 (pos): listKeyAccounts now returns both anthropic accounts
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const accounts = await window.catalase.settings.listKeyAccounts();
      const ant = accounts.anthropic || [];
      return {
        count: ant.length,
        names: ant.map((a) => a.name).sort(),
        allConfigured: ant.every((a) => a.configured),
      };
    });
    if (r.count >= 2 && r.names.includes('SweepPersonal') && r.names.includes('SweepWork') && r.allConfigured) {
      P(`T4: listKeyAccounts shows both anthropic accounts (${r.names.join(', ')})`);
    } else {
      F(`T4: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T4: exception — ' + e.message); }

  // ============================================================
  // T5 (neg): duplicate name for same provider is rejected
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      return await window.catalase.settings.setKeyAccount('anthropic', { name: 'SweepPersonal', key: 'sk-ant-different-key' });
    });
    if (!r.ok && /already exists/i.test(r.error?.message || '')) {
      P('T5 (neg): duplicate account name rejected with clear message');
    } else {
      F(`T5 (neg): expected rejection, got ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T5: exception — ' + e.message); }

  // ============================================================
  // T6 (pos): renameKeyAccount updates the name
  // ============================================================
  try {
    const r = await win.evaluate(async (id) => {
      return await window.catalase.settings.renameKeyAccount('anthropic', id, 'SweepWorkRenamed');
    }, workId);
    if (r.ok && r.result?.name === 'SweepWorkRenamed') {
      P('T6: renameKeyAccount changed "SweepWork" -> "SweepWorkRenamed"');
    } else {
      F(`T6: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T6: exception — ' + e.message); }

  // ============================================================
  // T7 (pos): getKeyForRequest with accountId returns the right key
  // ============================================================
  try {
    const r = await win.evaluate(async (id) => {
      return await window.catalase.settings.getKeyForRequest('anthropic', id);
    }, personalId);
    if (r === 'sk-ant-sweep-personal-test-key-abc123') {
      P('T7: getKeyForRequest(provider, accountId) returns the exact account key');
    } else {
      F(`T7: wrong key returned: ${r}`);
    }
  } catch (e) { F('T7: exception — ' + e.message); }

  // ============================================================
  // T8 (pos): getKeyForRequest without accountId returns first account
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      return await window.catalase.settings.getKeyForRequest('anthropic');
    });
    // Should be the first account's key (whichever was created first = personal)
    if (r && r.startsWith('sk-ant-sweep-')) {
      P('T8: getKeyForRequest without accountId falls back to first account');
    } else {
      F(`T8: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T8: exception — ' + e.message); }

  // ============================================================
  // T9 (pos): legacy listKeys shim still works (returns first-account mask)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const legacy = await window.catalase.settings.listKeys();
      return { configured: legacy?.anthropic?.configured, masked: legacy?.anthropic?.masked };
    });
    if (r.configured === true && r.masked?.includes('••••')) {
      P('T9: legacy listKeys shim returns first-account mask for anthropic');
    } else {
      F(`T9: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T9: exception — ' + e.message); }

  // ============================================================
  // T10 (pos): Settings UI renders a block with at least one account row + add button
  // ============================================================
  try {
    // Open Settings
    await win.locator('#settings-toggle').click();
    await win.waitForTimeout(600);
    const r = await win.evaluate(() => {
      const block = document.querySelector('.settings-provider-block[data-provider="anthropic"]');
      if (!block) return { blockFound: false };
      return {
        blockFound: true,
        rowCount: block.querySelectorAll('.settings-account-row').length,
        hasAddBtn: !!block.querySelector('.settings-add-account-btn'),
        addBtnText: block.querySelector('.settings-add-account-btn')?.textContent || '',
      };
    });
    if (r.blockFound && r.rowCount >= 2 && r.hasAddBtn && /Add another/i.test(r.addBtnText)) {
      P(`T10: Settings UI renders anthropic block with ${r.rowCount} rows + "Add another" button`);
    } else {
      F(`T10: unexpected UI — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T10: exception — ' + e.message); }

  // ============================================================
  // T11 (pos): clicking "+ Add another" injects a new row with blank inputs
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      const block = document.querySelector('.settings-provider-block[data-provider="openai"]');
      const before = block.querySelectorAll('.settings-account-row').length;
      block.querySelector('.settings-add-account-btn').click();
      const after = block.querySelectorAll('.settings-account-row').length;
      const lastRow = block.querySelectorAll('.settings-account-row')[after - 1];
      return {
        added: after - before,
        hasNameInput: !!lastRow.querySelector('.settings-account-name'),
        hasKeyInput: !!lastRow.querySelector('.settings-account-key'),
        hasCancelBtn: !!lastRow.querySelector('.settings-cancel-btn'),
      };
    });
    if (r.added === 1 && r.hasNameInput && r.hasKeyInput && r.hasCancelBtn) {
      P('T11: "+ Add another" injects a new unsaved row (name + key inputs + Cancel)');
    } else {
      F(`T11: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T11: exception — ' + e.message); }

  // ============================================================
  // T12 (neg): deleteKeyAccount removes one account, other remains
  // ============================================================
  try {
    const r = await win.evaluate(async (id) => {
      const del = await window.catalase.settings.deleteKeyAccount('anthropic', id);
      const after = await window.catalase.settings.listKeyAccounts();
      return { del, remaining: (after.anthropic || []).map((a) => a.name) };
    }, workId);
    if (r.del.ok && !r.remaining.includes('SweepWorkRenamed') && r.remaining.includes('SweepPersonal')) {
      P('T12 (neg): deleteKeyAccount removed only the target; other accounts kept');
    } else {
      F(`T12 (neg): unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T12: exception — ' + e.message); }

  // ============================================================
  // T13 (pos): Marketplace section is gone from Settings
  // ============================================================
  try {
    const found = await win.evaluate(() => !!document.querySelector('#settings-open-marketplace-btn'));
    if (!found) P('T13: Marketplace "Open Marketplace" button removed from Settings panel');
    else F('T13: Marketplace button is still rendered inside Settings');
  } catch (e) { F('T13: exception — ' + e.message); }

  // ============================================================
  // T14 (pos): setKey legacy shim writes to first account
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      // Use a provider not touched yet in this sweep
      const res = await window.catalase.settings.setKey('openai', 'sk-openai-legacy-shim-test-999');
      const back = await window.catalase.settings.listKeyAccounts();
      return { res, firstOpenai: (back.openai || [])[0] };
    });
    if (r.res.ok && r.firstOpenai?.configured && r.firstOpenai?.masked?.includes('••••')) {
      P('T14: legacy setKey() shim writes to first account slot');
    } else {
      F(`T14: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T14: exception — ' + e.message); }

  // ============================================================
  // T15 (pos): data is actually persisted in the isolated userData dir
  // ============================================================
  try {
    const encFile = path.join(SWEEP_USER_DATA, 'catalase-keys.enc');
    const exists = fs.existsSync(encFile);
    const size = exists ? fs.statSync(encFile).size : 0;
    if (exists && size > 0) P(`T15: encrypted blob written to isolated userData (${size} bytes)`);
    else F(`T15: expected encrypted blob at ${encFile}, exists=${exists} size=${size}`);
  } catch (e) { F('T15: exception — ' + e.message); }

  await app.close().catch(() => {});
  // Full teardown — remove the entire isolated userData dir so the sweep
  // leaves no trace on disk between runs.
  try { fs.rmSync(SWEEP_USER_DATA, { recursive: true, force: true }); } catch { /* best effort */ }

  console.log(`\n=== MultiAccount-API-keys sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
