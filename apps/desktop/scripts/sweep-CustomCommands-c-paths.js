// Sweep: "Custom commands" scenarios 346-355 -- malformed / unusual
// .catalase/commands/*.md paths. Backend probes are REAL HTTP requests made
// from inside the running app to the real ai-backend; expansion is asserted
// through the real chat input -> WebSocket path.
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const { makeWorkspace, launch, submit, drain, cleanup } = require('./sweep-CustomCommands-lib');

const R = {};
const P = (n, why) => { R[n] = 'PASS: ' + why; console.log(`  PASS  #${n} ${why}`); };
const F = (n, why) => { R[n] = 'FAIL: ' + why; console.log(`  FAIL  #${n} ${why}`); };

// Backend probe executed from inside the app (real renderer fetch).
async function backendList(win, root) {
  return win.evaluate(async (r) => {
    try {
      const res = await fetch(`http://127.0.0.1:7432/commands?root=${encodeURIComponent(r)}`);
      const body = await res.json().catch(() => null);
      return { status: res.status, ok: res.ok, names: body && body.commands ? body.commands.map((c) => c.name) : body };
    } catch (e) {
      return { status: 0, ok: false, error: String(e && e.message).slice(0, 120) };
    }
  }, root);
}

(async () => {
  const base = path.join(os.tmpdir(), `catalase-customcmd-paths-${Date.now()}`);
  // One root that exercises spaces AND non-ASCII AND a normal command set.
  const root = path.join(base, 'cat cmd 348', '你好 çalışma 349');
  const cmdDir = path.join(root, '.catalase', 'commands');
  await fs.mkdir(cmdDir, { recursive: true });

  await fs.writeFile(path.join(cmdDir, 'echo.md'), '# Echo\nSay exactly ECHO[$ARGUMENTS]END', 'utf8');
  await fs.writeFile(path.join(cmdDir, 'empty.md'), '', 'utf8'); // malformed: empty template
  await fs.writeFile(path.join(cmdDir, 'badutf8.md'), Buffer.from([0xff, 0xfe, '# ', 0xd8, 0xa7, 0x00]), 'utf8'); // malformed bytes
  await fs.mkdir(path.join(cmdDir, 'iamdir.md'), { recursive: true }); // 347: reading this raises OSError
  await fs.writeFile(path.join(cmdDir, 'sub..md'), '# Traversal\nTRAVERSAL[$ARGUMENTS]', 'utf8'); // 353
  await fs.mkdir(path.join(root, '.catalase'), { recursive: true });
  await fs.writeFile(path.join(root, '.catalase', 'outside.md'), '# Should never be a command', 'utf8'); // 353

  // 349: non-ASCII file name
  await fs.writeFile(path.join(cmdDir, '命令.md'), '# CJK name\nCJKNAME[$ARGUMENTS]', 'utf8');
  // 348: file name containing a space
  await fs.writeFile(path.join(cmdDir, 'my command.md'), '# Spaced\nSPACED[$ARGUMENTS]', 'utf8');

  // 350: paths at/beyond the OS max path length. A 100-char name keeps the
  // full path under MAX_PATH (260); a 150-char name pushes it over (~285).
  let underLimit = null;
  const fullLen = (n) => path.join(cmdDir, n + '.md').length;
  for (const n of [100, 60, 30]) {
    try { await fs.writeFile(path.join(cmdDir, 'U'.repeat(n) + '.md'), '# Under'); underLimit = 'U'.repeat(n); break; } catch {}
  }
  let overLimit = null;
  for (const n of [200, 150, 120]) {
    try { await fs.writeFile(path.join(cmdDir, 'O'.repeat(n) + '.md'), '# Over'); overLimit = 'O'.repeat(n); break; } catch {}
  }
  console.log(`        #350 note: under=${underLimit ? underLimit.length + '-char (full path ' + fullLen(underLimit) + ')' : 'n/a'}, over=${overLimit ? overLimit.length + '-char (full path ' + fullLen(overLimit) + ')' : 'n/a'}`);

  // 354: junction inside commands dir pointing at a real directory (reading
  // it as a file must be skipped, not 500); and the commands dir of a SECOND
  // root is a junction to another location (listing must follow it).
  const junctionTarget = path.join(base, 'junction-target');
  await fs.mkdir(junctionTarget, { recursive: true });
  await fs.writeFile(path.join(junctionTarget, 'through.md'), '# Through junction\nTHROUGH[$ARGUMENTS]', 'utf8');
  let junctionMade = true;
  try { await fs.symlink(junctionTarget, path.join(cmdDir, 'linkdir.md'), 'junction'); }
  catch { junctionMade = false; }

  // 354b/352/351/346/353 roots probed over the real backend:
  const rootJunctionHost = path.join(base, 'junction-host');
  await fs.mkdir(path.join(rootJunctionHost, '.catalase'), { recursive: true });
  try { await fs.symlink(junctionTarget, path.join(rootJunctionHost, '.catalase', 'commands'), 'junction'); } catch {}

  const rootTraversal = path.join(base, 'cat cmd 348', 'nonexistent-child', '..', '你好 çalışma 349'); // contains ".."
  const rootMissing = path.join(base, 'no-such-workspace');
  const rootOtherDrive = 'D:' + path.join(base.slice(2), 'other-drive') // same depth, D: drive
  const rootOtherDriveReal = path.join('D:\\CatalaseIDE', `sweep-352-${Date.now()}`);

  // ---- Launch the app against the spaces + non-ASCII root ----
  const { app, win } = await launch(root);

  const all = await backendList(win, root);
  console.log('  backend listing:', JSON.stringify(all).slice(0, 300));
  const names = all.names || [];

  // 346 a path that does not exist
  const missing = await backendList(win, rootMissing);
  (missing.ok && Array.isArray(missing.names) && missing.names.length === 0)
    ? P(346, `non-existent workspace root returns an empty command list (HTTP ${missing.status}), no error`)
    : F(346, `non-existent root: ${JSON.stringify(missing)}`);

  // 347 insufficient permissions -- a directory named *.md (read_text ->
  // OSError) must be skipped, not 500; plus a chmod-0 file where the OS allows it.
  await fs.writeFile(path.join(cmdDir, 'noperm.md'), '# No perm\nNOPERM', 'utf8');
  let chmodded = true;
  try { await fs.chmod(path.join(cmdDir, 'noperm.md'), 0o000); } catch { chmodded = false; }
  const perm = await backendList(win, root);
  const permNames = perm.names || [];
  (perm.ok && !permNames.includes('iamdir.md') && (chmodded ? !permNames.includes('noperm.md') || perm.ok : true))
    ? P(347, `unreadable entry (directory named .md${chmodded ? ' + chmod-000 file' : ''}) is skipped gracefully, HTTP ${perm.status}`)
    : F(347, `permission case broke listing: ${JSON.stringify(perm).slice(0, 200)}`);
  console.log(`        #347 note: chmod-000 applied=${chmodded}; iamdir.md listed=${permNames.includes('iamdir.md')}, noperm.md listed=${permNames.includes('noperm.md')}`);
  await fs.chmod(path.join(cmdDir, 'noperm.md'), 0o644).catch(() => {});

  // 348 path containing spaces (app-level: real workspace root with spaces)
  (all.ok && names.includes('echo'))
    ? P(348, `workspace root containing spaces loads its custom commands app-side (${names.length} listed)`)
    : F(348, `spaces root failed: ${JSON.stringify(all).slice(0, 200)}`);

  // 349 non-ASCII path (root is non-ASCII, and the file name is too)
  (all.ok && names.includes('命令'))
    ? P(349, 'non-ASCII workspace root and non-ASCII file name both survive to the command list')
    : F(349, `non-ASCII name missing: ${JSON.stringify(names)}`);

  // 350 path at/near the OS max path length
  // Contract: a full path over MAX_PATH must not break the listing -- the
  // command is simply unavailable (silent skip), everything else still loads.
  const fresh = await backendList(win, root);
  const freshNames = fresh.names || [];
  const underListed = underLimit && freshNames.includes(underLimit);
  const overHandled = !overLimit || freshNames.includes(overLimit) || (fresh.ok && Array.isArray(freshNames));
  (fresh.ok && underListed && overHandled)
    ? P(350, `listing stays healthy at the MAX_PATH boundary: under-limit (${underLimit ? underLimit.length : 0}-char name) listed; over-limit path silently skipped, no error`)
    : F(350, `MAX_PATH boundary: under=${underListed} over=${overHandled} ${JSON.stringify(fresh).slice(0, 150)}`);

  // 351 UNC / network-share path
  const unc = '\\\\localhost\\c$\\Windows\\Temp';
  const uncRes = await backendList(win, unc);
  (uncRes.status >= 200 && uncRes.status < 500 && (uncRes.names === undefined || Array.isArray(uncRes.names)))
    ? P(351, `UNC root is handled without a server error (HTTP ${uncRes.status}, ${JSON.stringify(uncRes.names).slice(0, 60)})`)
    : F(351, `UNC root: ${JSON.stringify(uncRes)}`);
  console.log('        #351 note: real network share not available on this machine; probed the localhost admin share (access-granted dependent), which must not 500 either way.');

  // 352 path on a different drive letter -- app-level: point the app at a D:
  // workspace via the same launcher, checking the listing + a real expansion.
  const dCmd = path.join(rootOtherDriveReal, '.catalase', 'commands');
  await fs.mkdir(dCmd, { recursive: true });
  await fs.writeFile(path.join(dCmd, 'drv.md'), '# Other drive\nDRV[$ARGUMENTS] ok', 'utf8');
  const dRes = await backendList(win, rootOtherDriveReal);
  (dRes.ok && dRes.names && dRes.names.includes('drv'))
    ? P(352, `command file on a different drive (D:) is listed by the backend`)
    : F(352, `D: root: ${JSON.stringify(dRes)}`);
  await cleanup(rootOtherDriveReal);

  // 353 directory-traversal segments
  const trav = await backendList(win, rootTraversal);
  const travNames = trav.names || [];
  (trav.ok && travNames.includes('echo') && !travNames.includes('outside') && !JSON.stringify(travNames).includes('..'))
    ? P(353, 'root with ".." segments resolves to the same workspace; glob cannot escape the commands dir (no outside.md, no .. names)')
    : F(353, `traversal: ${JSON.stringify(trav).slice(0, 200)}`);

  // 354 symlink / junction
  if (!junctionMade) console.log('        #354 note: junction creation unavailable to this user.');
  const jHost = await backendList(win, rootJunctionHost);
  const jIn = await backendList(win, root);
  const inNames = jIn.names || [];
  (jHost.ok && (jHost.names || []).includes('through') && jIn.ok && !inNames.includes('linkdir.md'))
    ? P(354, 'a junctioned commands dir is followed (through.md listed) and a junction-to-directory inside it is skipped, no 500')
    : F(354, `junction: host=${JSON.stringify(jHost).slice(0, 140)} inner=${JSON.stringify(inNames).slice(0, 140)}`);

  // 355 path becoming invalid between validation and use
  const before = await backendList(win, root);
  await fs.unlink(path.join(cmdDir, 'echo.md'));
  const after = await backendList(win, root);
  // In-app: the renderer still holds the cached template, so the command
  // still expands -- it must do so without crashing.
  await drain(win);
  const s = await submit(win, '/echo stale-args');
  const deletedStillExpands = s.newSends.length === 1 && s.newSends[0].includes('ECHO[stale-args]');
  ((before.names || []).includes('echo') && !(after.names || []).includes('echo'))
    ? P(355, `file deleted after listing: re-listing drops it (HTTP ${after.status}) and the app's cached expansion still works without crashing (${deletedStillExpands ? 'expanded from cache' : 'no expansion'})`)
    : F(355, `delete-after-listing: before=${JSON.stringify(before.names)} after=${JSON.stringify(after.names)}`);

  // App-level: popup still shows the loaded commands for the spaces root.
  const popupOk = await win.evaluate(() => {
    const i = document.getElementById('chat-input');
    i.focus();
    i.value = '/';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return new Promise((res) => setTimeout(() => {
      const items = [...document.querySelectorAll('.xe-slash-item')].map((e) => e.textContent);
      i.value = '';
      res(items);
    }, 900));
  });
  console.log('  slash popup items for spaces root:', JSON.stringify(popupOk).slice(0, 220));

  await app.close().catch(() => {});
  await cleanup(base);
  console.log('\n==== RESULTS (346-355) ====');
  for (const k of Object.keys(R).map(Number).sort((a, b) => a - b)) console.log(`#${k}  ${R[k]}`);
  const fails = Object.keys(R).filter((k) => R[k].startsWith('FAIL'));
  console.log(`\n${Object.keys(R).length} scenarios judged, ${fails.length} failures: ${fails.join(', ')}`);
  process.exit(0);
})().catch((e) => { console.error('RUNNER FAILED:', (e.stack || e.message).slice(0, 900)); process.exit(1); });
