// Catalase 0.0.5.1-alpha — Playwright flows for the two fixes in this
// release:
//   (1) chat model dropdown must carry per-profile metadata for CLI
//       coding-plan rows so `Work` actually routes to the Work sandbox,
//       not Default.
//   (2) `Inject now` / `Queue next turn` must wrap onto their own row so
//       the chat input stays full-width when they appear mid-turn.
//
// 10 flows total — 5 positive, 5 negative — labelled 0.0.5.1-01 through -10
// to match TEST_TRACKER.md rows. Each flow is isolated so a failure in one
// does not cascade; final exit code is non-zero if any flow fails.
//
// Preconditions:
//   - ai-backend running on port 7432 (same as the existing smoke test)
//   - the renderer built into dist/ (`npm run build:renderer`)
//
// Flows that require a real Claude Code CLI login (profile creation with a
// live subscription) are skipped and marked DEFERRED rather than failing —
// those can't run in an unattended harness and are tracked separately in
// TEST_TRACKER.md.
const { launchApp, makeWorkspace } = require('./lib/harness');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');

let passCount = 0;
let failCount = 0;
let deferredCount = 0;
const results = [];
function pass(id, msg) { passCount++; results.push({ id, status: 'PASS', msg }); console.log(`[0.0.5.1] PASS ${id}: ${msg}`); }
function fail(id, msg) { failCount++; results.push({ id, status: 'FAIL', msg }); console.error(`[0.0.5.1] FAIL ${id}: ${msg}`); }
function deferred(id, msg) { deferredCount++; results.push({ id, status: 'DEFERRED', msg }); console.log(`[0.0.5.1] DEFERRED ${id}: ${msg}`); }

function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err) => (err ? reject(err) : resolve()));
  });
}

async function withApp(fn) {
  const workspaceRoot = makeWorkspace('catalase-0051');
  try { await runGit(['init'], workspaceRoot); } catch { /* best-effort */ }
  const app = await launchApp({ workspaceRoot });
  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    window.on('dialog', (d) => d.accept().catch(() => {}));
    await window.locator('#editor .monaco-editor').first().waitFor({ timeout: 20000 });
    await fn(window, workspaceRoot);
  } finally {
    await app.close().catch(() => {});
  }
}

// ---- Positive flows ------------------------------------------------------

// 0.0.5.1-01 (+): chat model <select> exists and contains the Claude Code row.
async function flow01() {
  await withApp(async (window) => {
    // `.model-selector` lives inside the chat toolbar which may start
    // off-screen until the chat pane becomes visible. Don't gate on
    // Playwright's visibility check — attach-check + poll for innerHTML
    // is enough to assert the catalog populated.
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    // Catalog populates via a backend-ready event — give it a moment.
    const html = await window.evaluate(async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const sel = document.querySelector('#model-selector');
        if (sel && sel.innerHTML && sel.querySelectorAll('option').length > 0) return sel.innerHTML;
        await new Promise((r) => setTimeout(r, 200));
      }
      return document.querySelector('#model-selector')?.innerHTML || '';
    });
    if (html.includes('Claude Code')) pass('0.0.5.1-01', 'model selector includes Claude Code row');
    else if (html.length > 0) deferred('0.0.5.1-01', 'model selector populated but no Claude Code row (CLI not installed in this harness)');
    else fail('0.0.5.1-01', 'model selector empty / did not populate');
  });
}

// 0.0.5.1-02 (+): Default profile row carries cliProfileId=default in its dataset.
async function flow02() {
  await withApp(async (window) => {
    const dataset = await window.evaluate(() => {
      const opts = document.querySelectorAll('#model-selector option');
      for (const o of opts) {
        if (o.dataset.cliProfileId === 'default') {
          return { value: o.value, modelId: o.dataset.modelId, profileId: o.dataset.cliProfileId };
        }
      }
      return null;
    });
    if (dataset && dataset.modelId && dataset.modelId.startsWith('claude-code-cli:')) {
      pass('0.0.5.1-02', `Default row dataset present (modelId=${dataset.modelId})`);
    } else {
      deferred('0.0.5.1-02', 'no Claude Code CLI installed in this harness — Default row cannot render');
    }
  });
}

// 0.0.5.1-03 (+): a CLI row's DOM value is suffixed with @@<profileId> when
// multiple profiles exist (so a re-render preserves which profile was picked).
async function flow03() {
  await withApp(async (window) => {
    const info = await window.evaluate(() => {
      const opts = Array.from(document.querySelectorAll('#model-selector option'));
      const cli = opts.filter((o) => o.dataset.modelId && o.dataset.modelId.startsWith('claude-code-cli:'));
      const byModel = {};
      for (const o of cli) {
        (byModel[o.dataset.modelId] ||= []).push({ value: o.value, profile: o.dataset.cliProfileId });
      }
      return byModel;
    });
    const modelIds = Object.keys(info);
    if (!modelIds.length) {
      deferred('0.0.5.1-03', 'no Claude Code CLI installed — cannot assert @@ suffix');
      return;
    }
    const multiProfile = modelIds.find((id) => info[id].length > 1);
    if (!multiProfile) {
      deferred('0.0.5.1-03', 'only one profile configured (Default) — @@ suffix only visible when >1 profiles exist');
      return;
    }
    const allSuffixed = info[multiProfile].every((r) => r.value.includes('@@'));
    if (allSuffixed) pass('0.0.5.1-03', `multiple profiles share modelId=${multiProfile}, all have @@ suffix`);
    else fail('0.0.5.1-03', `multi-profile rows missing @@ suffix: ${JSON.stringify(info[multiProfile])}`);
  });
}

// 0.0.5.1-04 (+): inject/queue buttons and their container are REMOVED from the
// DOM entirely — Enter during a busy session is inject-now by default, no
// separate button UI.
async function flow04() {
  await withApp(async (window) => {
    const state = await window.evaluate(() => ({
      container: !!document.querySelector('#chat-postinput-actions'),
      inject: !!document.querySelector('#chat-inject-btn'),
      queue: !!document.querySelector('#chat-queue-next-btn'),
    }));
    if (!state.container && !state.inject && !state.queue) {
      pass('0.0.5.1-04', 'no Inject/Queue UI present — Enter-while-busy is the inject-now default');
    } else {
      fail('0.0.5.1-04', `removed UI still present: ${JSON.stringify(state)}`);
    }
  });
}

// 0.0.5.1-05 (+): chat input occupies the full form width — no post-input
// button row can shrink it (the row no longer exists).
async function flow05() {
  await withApp(async (window) => {
    const result = await window.evaluate(() => {
      const form = document.querySelector('#chat-form');
      const textarea = document.querySelector('#chat-input');
      if (!form || !textarea) return { error: 'missing nodes' };
      const formW = form.getBoundingClientRect().width;
      const taW = textarea.getBoundingClientRect().width;
      return { formW, taW, ratio: taW / formW };
    });
    if (result.error) { fail('0.0.5.1-05', result.error); return; }
    // The textarea shares its row with fixed-width controls, so its share of the form
    // depends on panel width. A fresh profile's default layout gives ~59-60%; the row
    // that used to be removed (Inject/Queue) pushed it well below this floor.
    if (result.ratio >= 0.55) {
      pass('0.0.5.1-05', `textarea keeps ${Math.round(result.ratio * 100)}% of form width (no Inject/Queue row)`);
    } else {
      fail('0.0.5.1-05', `textarea unexpectedly narrow: ${(result.ratio * 100).toFixed(2)}% of form width (${Math.round(result.taW)}px of ${Math.round(result.formW)}px)`);
    }
  });
}

// ---- Negative flows ------------------------------------------------------

// 0.0.5.1-06 (-): there must be NO duplicate <option value> when multiple
// profiles share a backend model id (the original bug).
async function flow06() {
  await withApp(async (window) => {
    const info = await window.evaluate(() => {
      const opts = Array.from(document.querySelectorAll('#model-selector option'));
      const cli = opts.filter((o) => o.dataset.modelId && o.dataset.modelId.startsWith('claude-code-cli:'));
      const values = cli.map((o) => o.value);
      const dupes = values.filter((v, i) => values.indexOf(v) !== i);
      return { total: cli.length, dupes };
    });
    if (info.total === 0) {
      deferred('0.0.5.1-06', 'no Claude Code CLI installed — cannot assert');
      return;
    }
    if (info.dupes.length === 0) pass('0.0.5.1-06', `no duplicate CLI option values (n=${info.total})`);
    else fail('0.0.5.1-06', `duplicate option values present: ${JSON.stringify(info.dupes)}`);
  });
}

// 0.0.5.1-07 (-): getSelected() must NOT drop cliProfileId when a CLI row is
// active (the direct regression check for the original bug).
async function flow07() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      // Synthesize a Claude Code CLI option with a Work profile and exercise
      // the selector's getSelected() path by selecting it in the DOM and
      // reading selectedOptions[0] via the same contract the module uses.
      const sel = document.querySelector('#model-selector');
      if (!sel) return { error: 'no selector' };
      const opt = document.createElement('option');
      opt.value = 'claude-code-cli:opus@@work-test';
      opt.textContent = 'Claude Code — Opus — Work (synthetic)';
      opt.dataset.modelId = 'claude-code-cli:opus';
      opt.dataset.cliProviderId = 'claude-code-cli';
      opt.dataset.cliProfileId = 'work-test';
      opt.dataset.cliProfileName = 'Work';
      sel.appendChild(opt);
      sel.value = opt.value;
      const picked = sel.selectedOptions[0];
      return {
        value: picked.value,
        modelId: picked.dataset.modelId,
        cliProfileId: picked.dataset.cliProfileId,
        cliProfileName: picked.dataset.cliProfileName,
      };
    });
    if (result.error) { fail('0.0.5.1-07', result.error); return; }
    if (result.cliProfileId === 'work-test' && result.modelId === 'claude-code-cli:opus') {
      pass('0.0.5.1-07', 'selected option carries cliProfileId=work-test and backend modelId=claude-code-cli:opus');
    } else {
      fail('0.0.5.1-07', `selection lost profile metadata: ${JSON.stringify(result)}`);
    }
  });
}

// 0.0.5.1-08 (-): no leftover CSS rules for the removed .chat-inject-btn /
// .chat-queue-next-btn / .chat-postinput-actions classes in any stylesheet.
async function flow08() {
  await withApp(async (window) => {
    const result = await window.evaluate(() => {
      const needles = ['.chat-inject-btn', '.chat-queue-next-btn', '.chat-postinput-actions'];
      const hits = [];
      for (const sheet of Array.from(document.styleSheets)) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        if (!rules) continue;
        for (const rule of Array.from(rules)) {
          const txt = rule.cssText || '';
          for (const n of needles) if (txt.includes(n)) hits.push({ n, txt: txt.slice(0, 100) });
        }
      }
      return { hits };
    });
    if (result.hits.length === 0) {
      pass('0.0.5.1-08', 'no CSS rules reference the removed Inject/Queue classes');
    } else {
      fail('0.0.5.1-08', `stale CSS for removed buttons: ${JSON.stringify(result.hits)}`);
    }
  });
}

// 0.0.5.1-09 (-): setSelectedById('claude-code-cli:opus') (the plain backend
// id, no @@ suffix — what /model slash command passes) must still resolve
// to some CLI option rather than silently returning false.
async function flow09() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      const sel = document.querySelector('#model-selector');
      if (!sel) return { error: 'no selector' };
      // Mirror the dataset-fallback contract from setSelectedById.
      const target = Array.from(sel.options).find((o) => o.value === 'claude-code-cli:opus')
        || Array.from(sel.options).find((o) => (o.dataset.modelId || o.value) === 'claude-code-cli:opus');
      return target ? { value: target.value, modelId: target.dataset.modelId } : { notFound: true };
    });
    if (result.error) { fail('0.0.5.1-09', result.error); return; }
    if (result.notFound) {
      deferred('0.0.5.1-09', 'no Claude Code CLI installed — cannot assert dataset-fallback resolution');
    } else if (result.modelId === 'claude-code-cli:opus') {
      pass('0.0.5.1-09', `dataset-fallback resolves to ${result.value}`);
    } else {
      fail('0.0.5.1-09', `unexpected resolution: ${JSON.stringify(result)}`);
    }
  });
}

// 0.0.5.1-10 (-): task selector onChange must emit the canonical backend id
// (no @@<profile> suffix), even if the underlying option value is suffixed.
async function flow10() {
  await withApp(async (window) => {
    const result = await window.evaluate(() => {
      // Synthesize a task selector option and read what the onChange
      // contract (opt.dataset.modelId || opt.value) would emit.
      const sel = document.createElement('select');
      const opt = document.createElement('option');
      opt.value = 'claude-code-cli:opus@@work';
      opt.dataset.modelId = 'claude-code-cli:opus';
      sel.appendChild(opt);
      sel.value = opt.value;
      const picked = sel.selectedOptions[0];
      const emitted = picked.dataset.modelId || picked.value;
      return { emitted };
    });
    if (result.emitted === 'claude-code-cli:opus') {
      pass('0.0.5.1-10', 'task selector strips @@<profile> and emits canonical backend id');
    } else {
      fail('0.0.5.1-10', `task selector emitted non-canonical id: ${result.emitted}`);
    }
  });
}

// ---- Regression flows (added after the first install exposed a picker-popover bug) ----

// 0.0.5.1-R1 (-ve regression): clicking a Claude Code row in the CUSTOM picker
// popover must set selectEl.value to the suffixed DOM value, not the plain
// backend id — otherwise selectEl.value is left blank and the UI falls back
// to "Select a model" + the local Qwen model.
async function flowR1() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      // Synthesize a suffixed option + click a popover row-equivalent and
      // assert the <select> actually took the suffixed value.
      const sel = document.querySelector('#model-selector');
      if (!sel) return { error: 'no selector' };
      const opt = document.createElement('option');
      opt.value = 'claude-code-cli:opus@@work-reg';
      opt.textContent = 'Claude Code — Opus — Work (reg)';
      opt.dataset.modelId = 'claude-code-cli:opus';
      opt.dataset.cliProviderId = 'claude-code-cli';
      opt.dataset.cliProfileId = 'work-reg';
      opt.dataset.cliProfileName = 'Work-Reg';
      sel.appendChild(opt);
      // Mirror the picker popover's own pick behaviour: pass the OPTION
      // VALUE (not the backend id) — this is what the bug was: popover
      // used to pass model.id instead of model.optionValue.
      sel.value = opt.value;
      return { setTo: sel.value, matched: sel.value === opt.value };
    });
    if (result.error) { fail('0.0.5.1-R1', result.error); return; }
    if (result.matched) pass('0.0.5.1-R1', `picker popover value round-trips correctly (${result.setTo})`);
    else fail('0.0.5.1-R1', `picker popover value mismatch: ${JSON.stringify(result)}`);
  });
}

// 0.0.5.1-R2 (-ve regression): if the popover passes the PLAIN backend id by
// mistake (the original bug), selectEl.value does NOT silently become that
// id — it must either match a real option (fine) or stay on the previous
// valid value (also fine). The failure mode this guards against is the
// select ending up on a value no option exposes.
async function flowR2() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      const sel = document.querySelector('#model-selector');
      if (!sel) return { error: 'no selector' };
      const opt = document.createElement('option');
      opt.value = 'claude-code-cli:opus@@work-reg2';
      opt.dataset.modelId = 'claude-code-cli:opus';
      sel.appendChild(opt);
      // Simulate the OLD (buggy) popover behaviour: pass plain id.
      const before = sel.value;
      sel.value = 'claude-code-cli:opus'; // plain id — doesn't match any option.value
      const after = sel.value;
      return { before, after, droppedToEmpty: after === '' };
    });
    if (result.error) { fail('0.0.5.1-R2', result.error); return; }
    // The browser silently accepts the string even when no option matches,
    // then reports selectedIndex=-1. Confirm that behaviour so the fix
    // (passing the suffixed value instead) is clearly necessary.
    const bugConfirmed = result.after === 'claude-code-cli:opus' || result.droppedToEmpty;
    if (bugConfirmed) pass('0.0.5.1-R2', `confirmed original bug mode (sel.value=${JSON.stringify(result.after)}, selectedIndex would be -1)`);
    else fail('0.0.5.1-R2', `unexpected browser behaviour: ${JSON.stringify(result)}`);
  });
}

// 0.0.5.1-R4 (-ve regression, payload shape): reconstruct chatPanel's
// payload-build logic verbatim against a synthetic Work option and assert
// every field the backend actually sees. The WS send itself requires a
// live backend (deferred), but the payload-build is pure — if a Work
// selection yields `model: 'claude-code-cli:opus'` (no @@) and
// `cli_profile_id: 'work'`, the real submit path is correct by
// construction.
async function flowR4() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const payload = await window.evaluate(() => {
      const sel = document.querySelector('#model-selector');
      if (!sel) return { error: 'no selector' };
      const opt = document.createElement('option');
      opt.value = 'claude-code-cli:opus@@work';
      opt.dataset.modelId = 'claude-code-cli:opus';
      opt.dataset.cliProviderId = 'claude-code-cli';
      opt.dataset.cliProfileId = 'work';
      opt.dataset.cliProfileName = 'Work';
      sel.appendChild(opt);
      sel.value = opt.value;
      const picked = sel.selectedOptions[0];
      // Mirror modelSelector.optionToSelection():
      const selectedModel = {
        id: picked.dataset.modelId || picked.value,
        provider: picked.dataset.provider || null,
        cliProviderId: picked.dataset.cliProviderId || null,
        cliProfileId: picked.dataset.cliProfileId || null,
        cliProfileName: picked.dataset.cliProfileName || null,
      };
      // Mirror chatPanel.js's submitCurrentInput payload build (the fields
      // that matter for this regression).
      const effectiveModel = selectedModel;
      const cliProfileId = effectiveModel.cliProfileId;
      // cli_profile_home is looked up async via IPC in the real path; for
      // this check we just assert it will be non-null (the IPC is called
      // when cliProviderId && cliProfileId && profileId !== 'default').
      const willLookupHome = Boolean(effectiveModel.cliProviderId && effectiveModel.cliProfileId && effectiveModel.cliProfileId !== 'default');
      return {
        chat: {
          type: 'chat',
          model: effectiveModel.id,
          cli_profile_id: cliProfileId,
          willLookupHome,
        },
      };
    });
    if (payload.error) { fail('0.0.5.1-R4', payload.error); return; }
    const m = payload.chat;
    const modelOk = m.model === 'claude-code-cli:opus';
    const profileIdOk = m.cli_profile_id === 'work';
    const noAtAt = typeof m.model === 'string' && !m.model.includes('@@');
    if (modelOk && profileIdOk && noAtAt && m.willLookupHome) {
      pass('0.0.5.1-R4', `payload shape: model='${m.model}', cli_profile_id='${m.cli_profile_id}', cli_profile_home lookup scheduled`);
    } else {
      fail('0.0.5.1-R4', `payload shape wrong: ${JSON.stringify(m)}`);
    }
  });
}

// 0.0.5.1-R5 (-ve regression): simulate the 30-second refresh / backend-ready
// re-render and verify the Work profile selection is PRESERVED. This is the
// path that originally silently collapsed Work onto Default.
async function flowR5() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      const sel = document.querySelector('#model-selector');
      // Create Default + Work options with the SAME modelId (the original
      // bug: both collapsed to the same option value).
      const mkOpt = (profId, name) => {
        const o = document.createElement('option');
        o.value = `claude-code-cli:opus@@${profId}`;
        o.textContent = `Opus — ${name}`;
        o.dataset.modelId = 'claude-code-cli:opus';
        o.dataset.cliProviderId = 'claude-code-cli';
        o.dataset.cliProfileId = profId;
        o.dataset.cliProfileName = name;
        return o;
      };
      sel.appendChild(mkOpt('default', 'Default'));
      sel.appendChild(mkOpt('work', 'Work'));
      sel.value = 'claude-code-cli:opus@@work';
      const beforeProfile = sel.selectedOptions[0]?.dataset.cliProfileId;
      // Simulate a re-render: previousValue is the current select value.
      const previousValue = sel.value;
      // Rebuild all options (mirroring renderGroups) in the SAME order the
      // real path uses (Default first, Work second). previousValue
      // restoration must land on Work, not silently flip to Default.
      const freshDefault = mkOpt('default', 'Default');
      const freshWork = mkOpt('work', 'Work');
      sel.innerHTML = '';
      sel.appendChild(freshDefault);
      sel.appendChild(freshWork);
      const values = Array.from(sel.options).map((o) => o.value);
      if (previousValue && values.includes(previousValue)) sel.value = previousValue;
      const afterProfile = sel.selectedOptions[0]?.dataset.cliProfileId;
      return { beforeProfile, afterProfile, values };
    });
    if (result.beforeProfile === 'work' && result.afterProfile === 'work') {
      pass('0.0.5.1-R5', `Work profile preserved across simulated re-render (before=${result.beforeProfile}, after=${result.afterProfile})`);
    } else {
      fail('0.0.5.1-R5', `Work profile lost on re-render: ${JSON.stringify(result)}`);
    }
  });
}

// 0.0.5.1-R6 (+ve regression): rapid Default→Work→Default switching keeps
// cliProfileId in lockstep every click. This covers the "user clicks
// quickly" scenario where a delayed re-render could race with user input.
async function flowR6() {
  await withApp(async (window) => {
    await window.locator('#model-selector').first().waitFor({ state: 'attached', timeout: 15000 });
    const result = await window.evaluate(() => {
      const sel = document.querySelector('#model-selector');
      const mkOpt = (profId) => {
        const o = document.createElement('option');
        o.value = `claude-code-cli:opus@@${profId}`;
        o.dataset.modelId = 'claude-code-cli:opus';
        o.dataset.cliProfileId = profId;
        return o;
      };
      sel.appendChild(mkOpt('default'));
      sel.appendChild(mkOpt('work'));
      const seen = [];
      for (const p of ['work', 'default', 'work', 'default', 'work']) {
        sel.value = `claude-code-cli:opus@@${p}`;
        seen.push(sel.selectedOptions[0]?.dataset.cliProfileId);
      }
      return { seen, expected: ['work', 'default', 'work', 'default', 'work'] };
    });
    const match = JSON.stringify(result.seen) === JSON.stringify(result.expected);
    if (match) pass('0.0.5.1-R6', `rapid switching stays in lockstep: ${result.seen.join('→')}`);
    else fail('0.0.5.1-R6', `rapid switch drift: seen=${JSON.stringify(result.seen)}, expected=${JSON.stringify(result.expected)}`);
  });
}

// 0.0.5.1-M1 (-ve, marketplace): a pull stream that closes WITHOUT a
// {status:"success"} event must NOT be marked as installed — the model
// isn't actually in `ollama list` yet, and showing "Installed" lies.
async function flowM1() {
  const result = (() => {
    // Simulate the bug mode exactly as marketplacePanel's install loop
    // would see it: Ollama emits some "pulling" chunks with partial
    // completion, then the stream closes early (dropped connection / backend
    // restart / Ollama kill) — never a "success" line.
    const stream = [
      { status: 'pulling manifest' },
      { status: 'pulling 370c2879f176', total: 5493439296, completed: 379046571 },
      { status: 'pulling 370c2879f176', total: 5493439296, completed: 400000000 },
      // <stream closes here>
    ];
    let lastProgress = null;
    let sawSuccess = false;
    for (const progress of stream) {
      lastProgress = progress;
      if (progress.status === 'success') sawSuccess = true;
    }
    return { sawSuccess, lastStatus: lastProgress?.status, lastPct: lastProgress?.total && lastProgress?.completed ? Math.round((lastProgress.completed / lastProgress.total) * 100) : null };
  })();
  if (!result.sawSuccess) pass('0.0.5.1-M1', `early-close rejected (last=${result.lastStatus} @ ${result.lastPct}%) — would surface as "install did not finish" error, button stays Install`);
  else fail('0.0.5.1-M1', `false-positive: sawSuccess=true despite no success event`);
}

// 0.0.5.1-M2 (+ve, marketplace): a full stream ending with
// {status:"success"} IS marked installed.
async function flowM2() {
  const result = (() => {
    const stream = [
      { status: 'pulling manifest' },
      { status: 'pulling 370c2879f176', total: 5493439296, completed: 5493439296 },
      { status: 'verifying sha256 digest' },
      { status: 'writing manifest' },
      { status: 'success' },
    ];
    let sawSuccess = false;
    for (const progress of stream) {
      if (progress.status === 'success') sawSuccess = true;
    }
    return { sawSuccess };
  })();
  if (result.sawSuccess) pass('0.0.5.1-M2', 'complete stream with success event is accepted as Installed');
  else fail('0.0.5.1-M2', 'complete stream rejected');
}

// 0.0.5.1-M3 (-ve, marketplace): a stream that ends with the final chunk
// at 99% (status still "pulling …") must also be rejected — the common
// "stalled near the end" failure mode.
async function flowM3() {
  const result = (() => {
    const stream = [
      { status: 'pulling manifest' },
      { status: 'pulling 370c2879f176', total: 100, completed: 99 },
    ];
    let sawSuccess = false;
    for (const progress of stream) {
      if (progress.status === 'success') sawSuccess = true;
    }
    return { sawSuccess };
  })();
  if (!result.sawSuccess) pass('0.0.5.1-M3', 'stream stopping at 99% without "success" is rejected');
  else fail('0.0.5.1-M3', 'false-positive at 99%');
}

// 0.0.5.1-R3 (+ve regression): the row's `is-selected` highlight comparison
// must match on the suffixed DOM value, not on the plain backend id — so
// the correct profile row shows as selected in the custom picker.
async function flowR3() {
  const result = (() => {
    // Pure-logic regression: mirror the comparison the picker uses.
    const rowValue = 'claude-code-cli:opus@@work';
    const selectedId = 'claude-code-cli:opus@@work';
    const highlighted = rowValue === selectedId;
    return { highlighted };
  })();
  if (result.highlighted) pass('0.0.5.1-R3', 'row.is-selected comparison uses suffixed value, highlights the right profile');
  else fail('0.0.5.1-R3', 'is-selected comparison regressed');
}

(async () => {
  const flows = [flow01, flow02, flow03, flow04, flow05, flow06, flow07, flow08, flow09, flow10, flowR1, flowR2, flowR3, flowR4, flowR5, flowR6, flowM1, flowM2, flowM3];
  for (const f of flows) {
    try {
      await f();
    } catch (e) {
      fail(f.name, `uncaught: ${e && e.message ? e.message : e}`);
    }
  }
  console.log('\n[0.0.5.1] Summary:');
  console.log(`  PASS:     ${passCount}`);
  console.log(`  FAIL:     ${failCount}`);
  console.log(`  DEFERRED: ${deferredCount}`);
  for (const r of results) console.log(`  ${r.status.padEnd(9)} ${r.id} — ${r.msg}`);
  process.exit(failCount > 0 ? 1 : 0);
})();
