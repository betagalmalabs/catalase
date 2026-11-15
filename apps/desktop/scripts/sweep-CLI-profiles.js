// Tests for CLI coding-plan profiles (v0.0.6-alpha).
//
// 12 tests covering:
//   T1-T3   storage: synthetic Default exists, create materializes real Default + named
//   T4-T6   IPC: list/create/rename/delete round-trips
//   T7-T8   HOME dir resolution (default → real HOME, named → sandbox dir)
//   T9      duplicate-name rejection
//   T10-T11 Settings UI: profile list renders with +Add button
//   T12     model selector expands Claude Code CLI aliases per profile
//
// Uses isolated --user-data-dir so the sweep never touches the real
// userData/cli-profiles directory (which holds live signed-in sessions).

const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

const SWEEP_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-cli-profiles-sweep-'));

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
  // T1: listAll returns every supported provider with at least one entry
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.cliProfiles.listAll();
      return {
        ok: res?.ok,
        providers: Object.keys(res?.result || {}),
        hasClaudeCode: !!(res?.result?.['claude-code-cli']?.length),
        claudeCodeFirst: res?.result?.['claude-code-cli']?.[0],
      };
    });
    if (r.ok && r.providers.includes('claude-code-cli') && r.hasClaudeCode && r.claudeCodeFirst?.isDefault === true) {
      P(`T1: listAll returns ${r.providers.length} providers; claude-code-cli synthetic Default present`);
    } else {
      F(`T1: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T1: exception — ' + e.message); }

  // ============================================================
  // T2: list(claude-code-cli) returns a synthetic Default when no profiles exist
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const res = await window.catalase.cliProfiles.list('claude-code-cli');
      return { ok: res?.ok, count: res?.result?.length, first: res?.result?.[0] };
    });
    if (r.ok && r.count === 1 && r.first.id === 'default' && r.first.name === 'Default' && r.first.isDefault === true) {
      P(`T2: synthetic Default profile (id=default, homeDir=${r.first.homeDir}) when no real profiles`);
    } else {
      F(`T2: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T2: exception — ' + e.message); }

  // ============================================================
  // T3: create materializes BOTH the real Default AND the new named profile
  // ============================================================
  let workProfileId = null;
  try {
    const r = await win.evaluate(async () => {
      const created = await window.catalase.cliProfiles.create('claude-code-cli', 'SweepWork');
      const after = await window.catalase.cliProfiles.list('claude-code-cli');
      return {
        createdOk: created?.ok,
        createdId: created?.result?.id,
        afterNames: after?.result?.map((p) => p.name).sort(),
        hasNonDefaultIsDefault: after?.result?.find((p) => p.name === 'SweepWork')?.isDefault,
      };
    });
    if (r.createdOk && r.afterNames?.includes('Default') && r.afterNames?.includes('SweepWork') && r.hasNonDefaultIsDefault === false) {
      workProfileId = r.createdId;
      P(`T3: create "SweepWork" materialized Default + SweepWork (${r.afterNames.join(', ')})`);
    } else {
      F(`T3: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T3: exception — ' + e.message); }

  // ============================================================
  // T4: HOME dir for default is the REAL user HOME (os.homedir())
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      return await window.catalase.cliProfiles.getHomeDir('claude-code-cli', 'default');
    });
    const realHome = os.homedir();
    if (r?.ok && r.homeDir === realHome) {
      P(`T4: default profile HOME dir is the real user HOME (${r.homeDir})`);
    } else {
      F(`T4: expected ${realHome}, got ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T4: exception — ' + e.message); }

  // ============================================================
  // T5: HOME dir for a named profile is the sandbox dir (under userData/cli-profiles)
  // ============================================================
  try {
    const r = await win.evaluate(async (id) => {
      return await window.catalase.cliProfiles.getHomeDir('claude-code-cli', id);
    }, workProfileId);
    const expected = path.join(SWEEP_USER_DATA, 'cli-profiles', 'claude-code-cli', workProfileId, 'HOME');
    if (r?.ok && r.homeDir && r.homeDir.toLowerCase() === expected.toLowerCase()) {
      P(`T5: SweepWork HOME dir resolves to sandbox (${r.homeDir})`);
    } else {
      F(`T5: expected ${expected}, got ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T5: exception — ' + e.message); }

  // ============================================================
  // T6: sandbox HOME dir and meta.json actually exist on disk
  // ============================================================
  try {
    const profileDir = path.join(SWEEP_USER_DATA, 'cli-profiles', 'claude-code-cli', workProfileId);
    const homeDir = path.join(profileDir, 'HOME');
    const metaFile = path.join(profileDir, 'meta.json');
    const homeExists = fs.existsSync(homeDir) && fs.statSync(homeDir).isDirectory();
    const metaExists = fs.existsSync(metaFile);
    const meta = metaExists ? JSON.parse(fs.readFileSync(metaFile, 'utf-8')) : null;
    if (homeExists && metaExists && meta?.name === 'SweepWork' && meta?.provider_id === 'claude-code-cli') {
      P(`T6: sandbox HOME + meta.json exist on disk with correct name "${meta.name}"`);
    } else {
      F(`T6: homeExists=${homeExists} metaExists=${metaExists} meta=${JSON.stringify(meta)}`);
    }
  } catch (e) { F('T6: exception — ' + e.message); }

  // ============================================================
  // T7: rename updates the name; duplicate-name rejection
  // ============================================================
  try {
    const r = await win.evaluate(async (id) => {
      const renamed = await window.catalase.cliProfiles.rename('claude-code-cli', id, 'SweepWorkRenamed');
      const dupe = await window.catalase.cliProfiles.create('claude-code-cli', 'SweepWorkRenamed');
      const after = await window.catalase.cliProfiles.list('claude-code-cli');
      return {
        renamedOk: renamed?.ok,
        renamedName: renamed?.result?.name,
        dupeOk: dupe?.ok,
        dupeError: dupe?.error?.message,
        names: after?.result?.map((p) => p.name).sort(),
      };
    }, workProfileId);
    if (r.renamedOk && r.renamedName === 'SweepWorkRenamed' && !r.dupeOk && /already exists/i.test(r.dupeError || '')) {
      P(`T7: rename succeeded + duplicate-name creation rejected ("${r.dupeError}")`);
    } else {
      F(`T7: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T7: exception — ' + e.message); }

  // ============================================================
  // T8: delete removes the profile dir entirely
  // ============================================================
  try {
    const dirBefore = path.join(SWEEP_USER_DATA, 'cli-profiles', 'claude-code-cli', workProfileId);
    const r = await win.evaluate(async (id) => {
      return await window.catalase.cliProfiles.delete('claude-code-cli', id);
    }, workProfileId);
    const dirAfter = fs.existsSync(dirBefore);
    if (r?.ok && r.result?.deleted === true && !dirAfter) {
      P('T8: deleteProfile removed the sandbox dir and meta.json');
    } else {
      F(`T8: delete=${JSON.stringify(r)} dirStillExists=${dirAfter}`);
    }
  } catch (e) { F('T8: exception — ' + e.message); }

  // ============================================================
  // T9 (neg): create with blank name is rejected
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const blank = await window.catalase.cliProfiles.create('claude-code-cli', '   ');
      const bad = await window.catalase.cliProfiles.create('bogus-provider', 'X');
      return { blank, bad };
    });
    if (!r.blank.ok && !r.bad.ok && /name is required|cannot be blank/i.test(r.blank.error?.message || '') && /Unknown CLI provider/i.test(r.bad.error?.message || '')) {
      P('T9 (neg): blank name AND unknown provider both rejected with clear messages');
    } else {
      F(`T9 (neg): unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T9: exception — ' + e.message); }

  // ============================================================
  // T10: Settings UI renders the accounts list with + Add button
  // ============================================================
  try {
    await win.locator('#settings-toggle').click();
    await win.waitForTimeout(700);
    // Give the settings panel a moment to paint the Claude Code CLI section
    // (status refresh happens asynchronously).
    await win.waitForTimeout(500);
    const r = await win.evaluate(() => {
      const list = document.querySelector('#claude-code-cli-accounts-list');
      const addBtn = document.querySelector('#claude-code-cli-add-account-btn');
      return {
        listExists: !!list,
        addBtnExists: !!addBtn,
        addBtnText: addBtn?.textContent || '',
        rowCount: list?.querySelectorAll('.settings-cli-account-row').length ?? 0,
      };
    });
    if (r.listExists && r.addBtnExists && /Add another Claude Code/i.test(r.addBtnText) && r.rowCount >= 1) {
      P(`T10: Settings UI renders accounts list (${r.rowCount} rows) + "${r.addBtnText}" button`);
    } else {
      F(`T10: unexpected UI — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T10: exception — ' + e.message); }

  // ============================================================
  // T11: default profile row has no Login/Rename/Delete buttons (read-only)
  // ============================================================
  try {
    const r = await win.evaluate(() => {
      const list = document.querySelector('#claude-code-cli-accounts-list');
      const row = list?.querySelector('.settings-cli-account-row[data-profile-id="default"]');
      if (!row) return { noRow: true };
      return {
        name: row.querySelector('.settings-cli-account-name')?.textContent,
        hasLogin: !!row.querySelector('.settings-cli-login-btn'),
        hasRename: !!row.querySelector('.settings-cli-rename-btn'),
        hasDelete: !!row.querySelector('.settings-cli-delete-btn'),
      };
    });
    if (r.name === 'Default' && !r.hasLogin && !r.hasRename && !r.hasDelete) {
      P('T11: synthetic Default row is read-only (no Login/Rename/Delete buttons)');
    } else {
      F(`T11: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T11: exception — ' + e.message); }

  // ============================================================
  // T12: cliLogin:start validates loginCommand against shell
  //      metacharacters; submitCode rejects a blank code; cancel is safe
  //      with no sign-in in progress. (v0.0.8-alpha: replaced the old
  //      cliProfiles:launchLogin console-window flow.)
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const bad = await window.catalase.cliLogin.start('claude-code-cli', 'default', 'claude login; rm -rf /');
      const empty = await window.catalase.cliLogin.start('claude-code-cli', 'default', '');
      const blankCode = await window.catalase.cliLogin.submitCode('claude-code-cli', 'default', '   ');
      const noLogin = await window.catalase.cliLogin.submitCode('claude-code-cli', 'default', 'some-code');
      const cancelIdle = await window.catalase.cliLogin.cancel('claude-code-cli', 'default');
      return { bad, empty, blankCode, noLogin, cancelIdle };
    });
    const badOk = !r.bad.ok && /disallowed characters/i.test(r.bad.error?.message || '');
    const emptyOk = !r.empty.ok;
    // With no active sign-in, both code paths correctly report "no sign-in
    // in progress" (the state check runs before the blank-code check).
    const blankOk = !r.blankCode.ok;
    const noLoginOk = !r.noLogin.ok && /no sign-in in progress/i.test(r.noLogin.error?.message || '');
    const cancelOk = r.cancelIdle?.ok === true;
    if (badOk && emptyOk && blankOk && noLoginOk && cancelOk) {
      P('T12: cliLogin rejects shell-metacharacters + blank command + blank code; cancel is safe when idle');
    } else {
      F(`T12: unexpected — bad:${badOk} empty:${emptyOk} blank:${blankOk} noLogin:${noLoginOk} cancel:${cancelOk} — ${JSON.stringify(r).slice(0, 400)}`);
    }
  } catch (e) { F('T12: exception — ' + e.message); }

  // ============================================================
  // T12b: a real cliLogin:start round-trip against a safe dummy command —
  //      verifies URL auto-detection + awaitingCode detection + result event
  //      wiring by driving the flow with `echo` (prints a URL and a
  //      "paste ... code" line, then exits 0). Guards the whole event chain
  //      (onUrl -> onAwaitingCode -> onResult) the Settings UI depends on.
  //      NOTE: on Windows the command runs through shell:true, so `echo`
  //      is cmd's builtin — no metacharacters, allowed by the guard.
  // ============================================================
  try {
    const r = await win.evaluate(async () => {
      const events = [];
      const offUrl = window.catalase.cliLogin.onUrl((p) => { if (p.providerId === 'claude-code-cli') events.push('url'); });
      const offAwait = window.catalase.cliLogin.onAwaitingCode((p) => { if (p.providerId === 'claude-code-cli') events.push('await'); });
      const offResult = window.catalase.cliLogin.onResult((p) => { if (p.providerId === 'claude-code-cli') events.push(p.ok ? 'ok' : 'fail'); });
      try {
        // cmd.exe echo: && chains are blocked by the metacharacter guard, so
        // use a single echo whose text contains both a URL and the code
        // prompt on one line — both regexes test the accumulated buffer.
        // 127.0.0.1 URL keeps the auto-opened tab harmless if a browser
        // window does appear during the sweep.
        const start = await window.catalase.cliLogin.start('claude-code-cli', 'default', 'echo Visit http://127.0.0.1:9/auth and paste code here');
        if (!start?.ok) return { startOk: false, error: start?.error, events };
        // Give the child process time to print + exit (usually <500ms).
        await new Promise((res) => setTimeout(res, 1500));
        return { startOk: true, events };
      } finally {
        offUrl(); offAwait(); offResult();
      }
    });
    if (r.startOk && r.events.includes('url') && r.events.includes('await') && r.events.includes('ok')) {
      P(`T12b: cliLogin event chain works end-to-end (events: ${r.events.join(' -> ')})`);
    } else {
      F(`T12b: unexpected — startOk=${r.startOk} events=${JSON.stringify(r.events)} err=${JSON.stringify(r.error || null)}`);
    }
  } catch (e) { F('T12b: exception — ' + e.message); }

  // ============================================================
  // T13: clicking "+ Add another" injects an inline pending row with a name
  //      input (NEVER calls window.prompt — that throws in Electron renderers).
  //      Regression guard for the 0.0.6-alpha "UNHANDLED_REJECTION: prompt() is
  //      not supported" bug the user hit immediately on first + Add click.
  // ============================================================
  try {
    // Capture any unhandled rejection the click might produce.
    await win.evaluate(() => {
      window.__sweep_unhandled = null;
      window.addEventListener('unhandledrejection', (e) => {
        window.__sweep_unhandled = String(e?.reason?.message || e?.reason || 'unknown');
      });
    });
    await win.locator('#claude-code-cli-add-account-btn').click();
    await win.waitForTimeout(400);
    const r = await win.evaluate(() => {
      const list = document.querySelector('#claude-code-cli-accounts-list');
      const pending = list?.querySelector('.settings-cli-pending-row');
      return {
        pendingExists: !!pending,
        hasNameInput: !!pending?.querySelector('.settings-cli-new-name-input'),
        hasSaveBtn: !!pending?.querySelector('.settings-cli-save-btn'),
        hasCancelBtn: !!pending?.querySelector('.settings-cli-cancel-btn'),
        unhandled: window.__sweep_unhandled,
      };
    });
    if (r.pendingExists && r.hasNameInput && r.hasSaveBtn && r.hasCancelBtn && !r.unhandled) {
      P('T13: + Add injects inline pending row (name input + Save + Cancel), no unhandled rejection');
    } else {
      F(`T13: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T13: exception — ' + e.message); }

  // ============================================================
  // T14: typing a name + clicking Save creates the profile in-place AND
  //      shows the new row with Login/Rename/Delete + inline Login hint.
  // ============================================================
  try {
    await win.evaluate(() => {
      const input = document.querySelector('.settings-cli-pending-row .settings-cli-new-name-input');
      if (input) { input.value = 'SweepInlineProfile'; input.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    await win.locator('.settings-cli-pending-row .settings-cli-save-btn').click();
    await win.waitForTimeout(400);
    const r = await win.evaluate(() => {
      const list = document.querySelector('#claude-code-cli-accounts-list');
      const rows = Array.from(list?.querySelectorAll('.settings-cli-account-row') || []);
      const newRow = rows.find((row) => row.querySelector('.settings-cli-account-name')?.textContent === 'SweepInlineProfile');
      return {
        pendingStillThere: !!list?.querySelector('.settings-cli-pending-row'),
        newRowExists: !!newRow,
        hasLogin: !!newRow?.querySelector('.settings-cli-login-btn'),
        hasRename: !!newRow?.querySelector('.settings-cli-rename-btn'),
        hasDelete: !!newRow?.querySelector('.settings-cli-delete-btn'),
        hasInlineLogin: !!newRow?.querySelector('.settings-cli-inline-login-btn'),
      };
    });
    if (!r.pendingStillThere && r.newRowExists && r.hasLogin && r.hasRename && r.hasDelete && r.hasInlineLogin) {
      P('T14: Save creates profile in-place; row shows Login/Rename/Delete + inline "Login" hint');
    } else {
      F(`T14: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T14: exception — ' + e.message); }

  // ============================================================
  // T15: Rename click swaps the name span for an input + Save/Cancel; Save
  //      persists the new name. No window.prompt() call.
  // ============================================================
  try {
    await win.evaluate(() => {
      const row = Array.from(document.querySelectorAll('.settings-cli-account-row'))
        .find((r) => r.querySelector('.settings-cli-account-name')?.textContent === 'SweepInlineProfile');
      row?.querySelector('.settings-cli-rename-btn')?.click();
    });
    await win.waitForTimeout(200);
    await win.evaluate(() => {
      const input = Array.from(document.querySelectorAll('.settings-cli-rename-input'))[0];
      if (input) { input.value = 'SweepRenamedInline'; }
    });
    await win.evaluate(() => {
      const save = Array.from(document.querySelectorAll('.settings-cli-save-btn'))
        .find((b) => b.closest('.settings-cli-account-row'));
      save?.click();
    });
    await win.waitForTimeout(400);
    const r = await win.evaluate(() => {
      const names = Array.from(document.querySelectorAll('.settings-cli-account-name')).map((el) => el.textContent);
      return {
        includesRenamed: names.includes('SweepRenamedInline'),
        includesOld: names.includes('SweepInlineProfile'),
        unhandled: window.__sweep_unhandled,
      };
    });
    if (r.includesRenamed && !r.includesOld && !r.unhandled) {
      P('T15: inline rename swaps name span -> input -> saves -> updated label (no prompt())');
    } else {
      F(`T15: unexpected — ${JSON.stringify(r)}`);
    }
  } catch (e) { F('T15: exception — ' + e.message); }

  // ============================================================
  // T16: Delete uses 2-step inline confirm. First click arms (label changes);
  //      second click deletes. No window.confirm() call.
  // ============================================================
  try {
    // First click — should arm, NOT delete.
    await win.evaluate(() => {
      const row = Array.from(document.querySelectorAll('.settings-cli-account-row'))
        .find((r) => r.querySelector('.settings-cli-account-name')?.textContent === 'SweepRenamedInline');
      row?.querySelector('.settings-cli-delete-btn')?.click();
    });
    await win.waitForTimeout(200);
    const arm = await win.evaluate(() => {
      const row = Array.from(document.querySelectorAll('.settings-cli-account-row'))
        .find((r) => r.querySelector('.settings-cli-account-name')?.textContent === 'SweepRenamedInline');
      const btn = row?.querySelector('.settings-cli-delete-btn');
      return {
        text: btn?.textContent || '',
        armed: btn?.classList.contains('settings-cli-delete-armed'),
        rowStillThere: !!row,
      };
    });
    if (!arm.rowStillThere || !/Click again/i.test(arm.text) || !arm.armed) {
      F(`T16 (arm): unexpected — ${JSON.stringify(arm)}`);
    } else {
      // Second click — should actually delete.
      await win.evaluate(() => {
        const row = Array.from(document.querySelectorAll('.settings-cli-account-row'))
          .find((r) => r.querySelector('.settings-cli-account-name')?.textContent === 'SweepRenamedInline');
        row?.querySelector('.settings-cli-delete-btn')?.click();
      });
      await win.waitForTimeout(400);
      const fire = await win.evaluate(() => {
        const names = Array.from(document.querySelectorAll('.settings-cli-account-name')).map((el) => el.textContent);
        return { includesRenamed: names.includes('SweepRenamedInline'), unhandled: window.__sweep_unhandled };
      });
      if (!fire.includesRenamed && !fire.unhandled) {
        P('T16: 2-step inline delete (first click arms; second click deletes; no confirm())');
      } else {
        F(`T16 (fire): unexpected — ${JSON.stringify(fire)}`);
      }
    }
  } catch (e) { F('T16: exception — ' + e.message); }

  // ============================================================
  // T17: EPERM delete — a process holding the profile dir as its CWD must
  //      not break deletion. Reproduces the live "delete failed: EPERM,
  //      Permission denied" report: delete falls back to a tombstone (row
  //      disappears, name freed), and the physical dir is cleaned up by a
  //      later listProfiles() pass once the lock is gone.
  // ============================================================
  try {
    const { spawn } = require('node:child_process');
    // Create a fresh profile to lock.
    const created = await win.evaluate(async () => {
      const r = await window.catalase.cliProfiles.create('claude-code-cli', 'SweepLocked');
      return r?.ok ? { id: r.result.id, homeDir: r.result.homeDir } : null;
    });
    if (!created) throw new Error('could not create SweepLocked profile');
    // A process whose CWD is inside the profile HOME pins the directory on
    // Windows — rmSync then fails with EPERM/EBUSY exactly like the live report.
    const locker = spawn('ping', ['-n', '120', '127.0.0.1'], { cwd: created.homeDir, stdio: 'ignore' });
    await new Promise((res) => setTimeout(res, 800)); // let it start + take the CWD

    // Delete while locked → must still report ok (tombstoned).
    const del = await win.evaluate(async (id) => {
      return await window.catalase.cliProfiles.delete('claude-code-cli', id);
    }, created.id);
    const listAfter = await win.evaluate(async () => {
      const r = await window.catalase.cliProfiles.list('claude-code-cli');
      return r?.result?.map((p) => p.name) || [];
    });
    const nameFreed = await win.evaluate(async () => {
      // Recreating with the same name must be allowed immediately.
      const r = await window.catalase.cliProfiles.create('claude-code-cli', 'SweepLocked');
      if (r?.ok) await window.catalase.cliProfiles.delete('claude-code-cli', r.result.id);
      return r?.ok === true;
    });
    const lockedDirStillThere = fs.existsSync(path.join(SWEEP_USER_DATA, 'cli-profiles', 'claude-code-cli', created.id));

    // Release the lock, then a list pass schedules the async cleanup sweep;
    // poll for the physical removal (async now — not inline on the list call).
    locker.kill();
    await new Promise((res) => setTimeout(res, 1000));
    let dirGone = false;
    for (let i = 0; i < 10 && !dirGone; i++) {
      await win.evaluate(async () => { await window.catalase.cliProfiles.list('claude-code-cli'); });
      await new Promise((res) => setTimeout(res, 500));
      dirGone = !fs.existsSync(path.join(SWEEP_USER_DATA, 'cli-profiles', 'claude-code-cli', created.id));
    }

    // THE REGRESSION THIS TEST GUARDS: list-under-lock must return fast.
    // The shipped bug ran fs.rmSync's retry loop synchronously inside
    // listProfiles — a locked tombstone blocked main for ~3s on EVERY list
    // call (Settings open, profile save, the model selector's 30s refresh)
    // and the app read as hung ("typing does nothing").
    const created2 = await win.evaluate(async () => {
      const c = await window.catalase.cliProfiles.create('claude-code-cli', 'SweepLocked2');
      return c?.ok ? c.result : null;
    });
    if (!created2) throw new Error('could not create SweepLocked2');
    const locker2 = spawn('ping', ['-n', '120', '127.0.0.1'], { cwd: created2.homeDir, stdio: 'ignore' });
    await new Promise((res) => setTimeout(res, 800));
    await win.evaluate(async (id) => {
      await window.catalase.cliProfiles.delete('claude-code-cli', id);
    }, created2.id);
    const t0 = Date.now();
    await win.evaluate(async () => { await window.catalase.cliProfiles.list('claude-code-cli'); });
    const listMs = Date.now() - t0;
    const listFast = listMs < 1500;
    try { locker2.kill(); } catch { /* already dead */ }

    if (del?.ok && !listAfter.includes('SweepLocked') && nameFreed && lockedDirStillThere && dirGone && listFast) {
      P(`T17: EPERM delete tombstones (row gone + name freed), async cleanup removes dir, list-under-lock fast (${listMs}ms)`);
    } else {
      F(`T17: del.ok=${del?.ok} hidden=${!listAfter.includes('SweepLocked')} nameFreed=${nameFreed} lockedDirStill=${lockedDirStillThere} dirGone=${dirGone} listFast=${listFast}(${listMs}ms) created2=${!!created2}`);
    }
    try { locker.kill(); } catch { /* already dead */ }
    try { locker2.kill(); } catch { /* already dead */ }
  } catch (e) { F('T17: exception — ' + e.message); }

  await app.close().catch(() => {});
  try { fs.rmSync(SWEEP_USER_DATA, { recursive: true, force: true }); } catch { /* best effort */ }

  console.log(`\n=== CLI-profiles sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
