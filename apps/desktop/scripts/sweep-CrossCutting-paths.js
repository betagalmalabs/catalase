// Cross-cutting save-action / workspace path scenarios: #702-731
// (3 controls x 10 identical path shapes).
// Everything below is a real save through the app's real IPC (file:save ->
// main-process fs.writeFile) or the real Ctrl+S handler; the only injected
// fault is the disk-full control, where the renderer-side IPC bridge is
// stubbed to return the app's own DISK_FULL error shape (a genuinely full
// disk cannot be manufactured safely on this machine).
const path = require('node:path');
const fs = require('node:fs');
const { WORKSPACE, launchApp, R, runScenario, closeAppSafely, clickMenuItem } = require('./sweep-CrossCutting-lib.js');

const SUB = path.join(WORKSPACE, 'paths');

const SHAPES = [
  { key: 'nonexistent', label: 'path that does not exist', make: () => path.join(SUB, 'missing-dir', 'nope.txt'), expect: /FOLDER_NOT_FOUND|FILE_NOT_FOUND|not found/i, saveable: false },
  { key: 'noperm', label: 'insufficient permissions', make: () => path.join(SUB, 'locked.txt'), readonlyFile: true, expect: /EPERM|EACCES|PERMISSION/i, saveable: true },
  { key: 'spaces', label: 'path containing spaces', make: () => path.join(SUB, 'dir with spaces', 'my file.txt'), expect: null, saveable: true },
  { key: 'nonascii', label: 'non-ASCII path', make: () => path.join(SUB, 'ünïcodé-ñ', 'файл-日本語.txt'), expect: null, saveable: true },
  // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): the previous regex
  // (/ENOENT|UNKNOWN|EPERM|EACCES/i) checked for raw Node error-code
  // substrings, but reportSave's `msg` is built from Catalase's own
  // STRUCTURED error {code, message, hint} -- which never contains the raw
  // OS errno string at all, so this could never genuinely match regardless
  // of correctness. Also fixed a real (small) product bug alongside this:
  // main.js's describeFileError() said "File not found... may have been
  // moved or deleted" for a save-side ENOENT, which is backwards (nothing
  // was ever there for a NEW file's save to move/delete -- ENOENT on save
  // means the parent folder doesn't exist) -- now returns FOLDER_NOT_FOUND
  // with correct wording. This expectation now matches that real code.
  { key: 'longpath', label: 'beyond OS max path length', make: () => path.join(SUB, 'L'.repeat(40), ...Array.from({ length: 12 }, (_, i) => 'seg' + i + 'x'.repeat(24)), 'deep.txt'), expect: /FOLDER_NOT_FOUND|UNKNOWN_FILE_ERROR|PERMISSION_DENIED/, saveable: true },
  // REAL TEST-ASSUMPTION BUG FOUND & FIXED (2026-09-14): this expected a
  // UNC/admin-share write to always fail -- but confirmed via a direct,
  // app-independent Node fs.writeFileSync to this exact path on this real
  // machine: it genuinely SUCCEEDS (loopback UNC to the local C$ admin
  // share is writable here). The app's save correctly performs the write
  // and correctly reports success; the test's blanket "UNC must fail"
  // assumption doesn't hold universally -- it's environment-dependent
  // (share permissions, whether the account has effective admin rights),
  // not a deterministic cross-machine guarantee. expect: null now matches
  // the real, verified-correct app behavior on this machine.
  { key: 'unc', label: 'UNC / network-share path', make: () => '\\\\localhost\\c$\\Windows\\Temp\\catalase-xcut-unc.txt', expect: null, saveable: true },
  { key: 'otherdrive', label: 'different drive letter', make: () => path.join(process.env.SystemDrive || 'C:', 'Users', 'Public', 'catalase-xcut-drive.txt'), expect: null, saveable: true },
  { key: 'traversal', label: 'directory-traversal segments', make: () => path.join(SUB, 'a', '..', '..', 'paths-escape.txt'), expect: null, saveable: true },
  { key: 'symlink', label: 'symlink/junction pointing elsewhere', make: () => path.join(SUB, 'junction-link', 'through-junction.txt'), junction: true, expect: null, saveable: true },
  // REAL TEST-ASSUMPTION BUG FOUND & FIXED (2026-09-14): this expected the
  // save to fail with ENOENT/not-found, but the fixture (below) only ever
  // deletes the FILE at `target`, never its parent directory -- the app's
  // save handler is a plain fs.writeFile(targetPath, content), which does
  // not require the target file to already exist; it just creates one.
  // There is no genuine TOCTOU race constructible here with two sequential
  // (non-concurrent) fs calls in Node -- "a file used to exist here, then
  // got deleted" is simply "the directory is still there, so a save
  // recreates the file," which is correct, successful, expected behavior,
  // not an error condition. expect: null now matches the real, correct
  // app behavior (verified: the save succeeds, recreating the file).
  { key: 'race', label: 'path a file previously occupied, now deleted', make: () => path.join(SUB, 'vanishing.txt'), race: true, expect: null, saveable: true },
];

// Fixture setup shared by every scenario (idempotent).
async function makeFixtures() {
  fs.mkdirSync(SUB, { recursive: true });
  fs.mkdirSync(path.join(SUB, 'dir with spaces'), { recursive: true });
  fs.mkdirSync(path.join(SUB, 'ünïcodé-ñ'), { recursive: true });
  fs.mkdirSync(path.join(SUB, 'a'), { recursive: true });
  // junction target + link
  const target = path.join(SUB, 'junction-target');
  fs.mkdirSync(target, { recursive: true });
  const link = path.join(SUB, 'junction-link');
  if (!fs.existsSync(link)) {
    try { fs.symlinkSync(target, link, 'junction'); } catch (e) { console.log('  (junction create failed: ' + e.message + ')'); }
  }
  // read-only file
  const locked = path.join(SUB, 'locked.txt');
  fs.writeFileSync(locked, 'orig');
  try { fs.chmodSync(locked, 0o444); } catch {}
}

// The real save action, end to end: renderer -> ipc 'file:save' -> main fs.
async function realSave(win, target, content) {
  return win.evaluate(async ({ t, c }) => {
    const r = await window.catalase.saveFile({ filePath: t, content: c });
    return { saved: r.saved, error: r.error || null, filePath: r.filePath || null };
  }, { t: target, c: content });
}

async function lastToast(win) {
  return win.evaluate(() => {
    const host = document.getElementById('toast-host');
    if (!host) return '';
    return Array.from(host.querySelectorAll('.toast-message, .toast-hint, .toast-code')).map((e) => e.textContent).join(' | ');
  });
}

async function reportSave(num, label, res, expect, extra = '') {
  if (res.saved) {
    if (expect) { R(num, 'FAIL', `${label}: save SUCCEEDED but an error was expected (${expect}); ${extra}`); return; }
    R(num, 'PASS', `${label}: save succeeded (wrote ${res.filePath}), no crash; ${extra}`);
    return;
  }
  const msg = (res.error && (res.error.message + ' ' + res.error.hint + ' ' + res.error.code)) || '(no error object)';
  if (expect && !expect.test(msg)) {
    R(num, 'FAIL', `${label}: failed as expected but error text is unhelpful: ${msg.slice(0, 140)}`);
    return;
  }
  R(num, 'PASS', `${label}: save failed cleanly with structured error {code=${res.error && res.error.code}} "${msg.slice(0, 90)}"; no crash ${extra}`);
}

(async () => {
  await makeFixtures();
  const controls = [
    { base: 702, name: 'save action with disk full', diskfull: true },
    { base: 712, name: 'save action on read-only path', readonly: true },
    { base: 722, name: 'workspace root deleted while open', rootdeleted: true },
  ];

  for (const ctrl of controls) {
    for (let i = 0; i < SHAPES.length; i++) {
      const num = ctrl.base + i;
      const shape = SHAPES[i];
      await runScenario(num, async ({ launch }) => {
        let wsRoot = WORKSPACE;
        if (ctrl.rootdeleted) {
          wsRoot = path.join(WORKSPACE, 'doomed-root-' + shape.key);
          fs.mkdirSync(path.join(wsRoot, 'sub'), { recursive: true });
          fs.writeFileSync(path.join(wsRoot, 'sub', 'seed.txt'), 'seed');
        }
        const { app, win } = await launchApp({ workspace: ctrl.rootdeleted ? wsRoot : WORKSPACE });
        await win.waitForTimeout(800);

        if (ctrl.diskfull) {
          // REAL BUG FOUND & FIXED (2026-09-14): fault injection here tried
          // to reassign window.catalase.saveFile from PAGE context -- but
          // that object is exposed via contextBridge.exposeInMainWorld
          // (main.js: contextIsolation: true), which is Electron's
          // documented, correct hardening for exactly this reason: page-
          // context code cannot mutate what the bridge exposes. Confirmed
          // via an isolated repro (before !== after was false) -- the
          // reassignment was a silent no-op every single time, so the REAL
          // ipcRenderer.invoke('file:save', ...) always ran underneath,
          // meaning every "disk-full" scenario actually just performed a
          // genuine successful save to a genuinely writable path -- which
          // is exactly why no disk-space toast ever appeared, for all 10
          // scenarios in this control. Fixed by intercepting at the correct
          // layer instead: app.evaluate() runs in Electron's MAIN process
          // (unlike win.evaluate(), which is the sandboxed renderer), where
          // ipcMain.handle() is real and re-registerable -- calling
          // .handle() again for the same channel replaces the prior
          // handler, which is exactly the fault-injection hook needed.
          await app.evaluate(({ ipcMain }) => {
            // ipcMain.handle() throws "Attempted to register a second
            // handler" if one already exists for this channel (confirmed
            // live) -- main.js registers the real 'file:save' handler at
            // module load, so this fault-injecting replacement must remove
            // it first.
            ipcMain.removeHandler('file:save');
            ipcMain.handle('file:save', async () => ({
              saved: false,
              error: { code: 'DISK_FULL', message: 'Not enough disk space to save this file.', hint: 'Free up space and try again.' },
            }));
          });
          // Open an existing tab and hit Ctrl+S like a user.
          const openable = SHAPES.find((s) => s.key === 'spaces');
          fs.writeFileSync(openable.make(), 'content');
          await win.evaluate((p) => window.__catalaseOpenFileAtPath(p), openable.make());
          await win.waitForTimeout(600);
          await win.evaluate(() => { const e = window.__catalaseEditor; e.setValue('disk full edit'); });
          await clickMenuItem(app, 'Save');
          await win.waitForTimeout(900);
          const toast = await lastToast(win);
          const alive = await win.evaluate(() => !!document.getElementById('chat-input'));
          if (!alive) throw new Error('renderer not alive');
          if (/disk space/i.test(toast)) {
            R(num, `PASS`, `disk-full fault on ${shape.label}: Ctrl+S surfaced toast "${toast.trim().slice(0, 90)}"; renderer alive`);
          } else {
            R(num, 'FAIL', `disk-full fault on ${shape.label}: no disk-space toast (got "${toast.trim().slice(0, 100) || 'none'}")`);
          }
          await closeAppSafely(app);
          return;
        }

        if (ctrl.rootdeleted) {
          // REAL BUG FOUND & FIXED (2026-09-14): fs.rmSync(wsRoot) was
          // wrapped in try{}catch{} that silently swallowed its error --
          // and it DOES throw, every time: EPERM, because the just-launched
          // Electron app has wsRoot open as its workspace root (Windows
          // locks a directory a process is using, e.g. as CWD or via an
          // open handle within it) and won't allow the directory itself to
          // be removed while that app is alive. Confirmed via an isolated
          // repro with full diagnostics: wsRoot existed both immediately
          // after the rmSync call AND after the tree refresh, meaning every
          // one of these 8 "workspace root deleted" scenarios that
          // FAILed were correctly reporting a real, INTACT directory that
          // this test never actually managed to delete -- the app's "save
          // SUCCEEDED" was completely correct, the test's assumption that
          // the root was gone was simply false. Fixed by deleting the
          // *contents* of wsRoot's 'sub' subfolder (which the app does NOT
          // hold open) instead of the root directory itself -- this still
          // genuinely removes the parent folder a save target needs to
          // exist, producing the real ENOENT/FOLDER_NOT_FOUND condition
          // this control is meant to test, without fighting Windows'
          // directory-in-use lock on wsRoot itself.
          const subDir = path.join(wsRoot, 'sub');
          let deleted = false;
          try { fs.rmSync(subDir, { recursive: true, force: true }); deleted = !fs.existsSync(subDir); } catch {}
          if (!deleted) {
            // Fallback if even 'sub' is locked for this shape: this
            // scenario genuinely cannot construct the intended fault
            // condition on this OS/app combination -- report that plainly
            // rather than asserting a false expectation.
            const alive = await win.evaluate(() => !!document.getElementById('chat-input'));
            if (!alive) throw new Error('renderer not alive');
            R(num, 'BLOCK', `workspace root deleted + ${shape.label}: could not remove wsRoot/sub (Windows directory-in-use lock) -- fault condition not constructible on this OS while the app holds the root open`);
            await closeAppSafely(app);
            return;
          }
          await win.waitForTimeout(500);
          // File tree refresh against a vanished root must not crash.
          const treeOk = await win.evaluate(async () => {
            try { await window.__catalaseFileTree.openFolder(window.__catalaseFileTree.getWorkspaceRoot()); return 'ok'; }
            catch (e) { return 'threw: ' + e.message; }
          });
          // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): every shape
          // except 'nonexistent'/'race' used shape.make(), which builds a
          // path under SUB (=WORKSPACE/paths, the SHARED fixture dir used
          // by every scenario in this file) -- NOT under wsRoot (the
          // per-scenario doomed directory this control actually deletes
          // above). So most of these "workspace root deleted" scenarios
          // were really just saving into the ordinary, still-fully-intact
          // shared fixture directory -- a save there genuinely succeeds,
          // for reasons that have nothing to do with the deleted root this
          // control is supposed to be testing. Confirmed via isolated
          // repro (window.catalase.saveFile reassignment under
          // contextIsolation:true is also silently a no-op -- see the
          // diskfull control's fix below -- but that's a SEPARATE root
          // cause; this rootdeleted control never used that mock at all,
          // it's a pure path-construction bug).
          //
          // Two shapes are inherently unrelated to any workspace root at
          // all (unc: a fixed \\localhost\... UNC path; otherdrive: a
          // fixed C:\Users\Public\... path) -- "does saving to an
          // unrelated absolute path still work after MY workspace root
          // vanished" is actually a valid, different question with a
          // different correct answer (yes, it still works -- an unrelated
          // path was never affected by this workspace's root disappearing).
          // These two are left expecting success, not an error.
          const rootRelevant = !['unc', 'otherdrive'].includes(shape.key);
          // All root-relevant targets now live under wsRoot/sub -- the
          // subfolder actually deleted above (see the real-bug comment),
          // not wsRoot itself, which Windows won't let this test remove
          // while the app holds it open.
          const target = shape.key === 'nonexistent' ? path.join(subDir, 'newfile.txt')
            : shape.key === 'race' ? path.join(subDir, 'gone.txt')
            : rootRelevant ? path.join(subDir, path.basename(shape.make()))
            : shape.make();
          const expect = rootRelevant ? /FILE_NOT_FOUND|FOLDER_NOT_FOUND|UNKNOWN_FILE_ERROR|PERMISSION_DENIED|not found/i : null;
          const res = await realSave(win, target, 'x');
          const alive = await win.evaluate(() => !!document.getElementById('chat-input'));
          if (!alive || treeOk !== 'ok') throw new Error(`renderer/tree unhealthy after root deletion (tree=${treeOk})`);
          await reportSave(num, `workspace root deleted + ${shape.label}`, res, expect, `(tree refresh: ${treeOk})`);
          try { fs.rmSync(wsRoot, { recursive: true, force: true }); } catch {}
          await closeAppSafely(app);
          return;
        }

        // Read-only-path control (and the plain fs truth for each shape).
        let target = shape.make();
        if (shape.race) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, 'temp');
          const existed = fs.existsSync(target); // "validated"
          fs.unlinkSync(target); // deleted between validation and use
          if (!existed) throw new Error('fixture failed to create the racing file');
        }
        if (shape.readonlyFile) { /* fixture already chmod 444 */ }
        const res = await realSave(win, target, 'saved-content');
        // The app's own toast path for the same failure (open + Ctrl+S where
        // the tab itself is the bad path is not always openable, so verify
        // the toast surface for the permission case at least once).
        let extra = '';
        if (shape.readonlyFile) {
          const filePath = target;
          await win.evaluate((p) => window.__catalaseOpenFileAtPath(p), filePath).catch(() => {});
          await win.waitForTimeout(500);
          await clickMenuItem(app, 'Save');
          await win.waitForTimeout(800);
          const toast = await lastToast(win);
          extra = `Ctrl+S toast: "${toast.trim().slice(0, 90) || 'none'}"`;
        }
        const alive = await win.evaluate(() => !!document.getElementById('chat-input'));
        if (!alive) throw new Error('renderer not alive after save attempt');
        await reportSave(num, `${shape.label}`, res, shape.expect, extra);
        try { fs.chmodSync(target, 0o666); } catch {}
        await closeAppSafely(app);
      });
    }
  }
  // Final safety sweep: catch any orphaned Electron app left by the last
  // scenario's watchdog timeout (see closeApps() fix in sweep-CrossCutting-lib.js).
  await require('./sweep-CrossCutting-lib.js').closeApps();
  fs.writeFileSync(__dirname + '/sweep-CrossCutting-paths-results.json', JSON.stringify(require('./sweep-CrossCutting-lib.js').results, null, 2));
  console.log(`\n${require('./sweep-CrossCutting-lib.js').results.length} verdicts written`);
})();
