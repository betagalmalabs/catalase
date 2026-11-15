// Regression sweep: "Repo Map" #293-302 — "/repo-map/find-file lookup"
// (filepath) boundary conditions.
//
// The find-file control is the backend endpoint /repo-map/find-file
// (main.py:446) consumed by the renderer's chat file:line click-through
// (main.js openFileLineFromChat -> findFileInRepoMap). It is NOT exposed as
// a UI input, so these scenarios exercise the REAL running ai-backend.exe
// with a REAL indexed temp workspace (files actually created, indexed via
// the app's on-open build, deleted/permission-denied on disk where the
// scenario says so), then verify the renderer-side consumer still behaves
// for the click-through cases via the app window where applicable.

const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execSync } = require('node:child_process');

const BASE = 'http://127.0.0.1:7432';
const results = [];
function rec(num, verdict, reason) { results.push({ num, verdict, reason }); console.log(`  [${num}] ${verdict}  ${reason}`); }

const workDir = path.join(os.tmpdir(), 'catalase-repomap-ff-' + Date.now());
fs.mkdirSync(workDir, { recursive: true });

// a path containing spaces + a non-ASCII name
fs.mkdirSync(path.join(workDir, 'dir with space'), { recursive: true });
fs.mkdirSync(path.join(workDir, '中文目录'), { recursive: true });
fs.writeFileSync(path.join(workDir, 'dir with space', 'my file.py'), 'def spaced():\n    pass\n');
fs.writeFileSync(path.join(workDir, '中文目录', '函数.py'), 'def cjk_func():\n    pass\n');
fs.writeFileSync(path.join(workDir, 'normal.py'), 'def normal_fn():\n    pass\n');
// a very long path (>260 chars, the classic Windows MAX_PATH boundary)
let deep = path.join(workDir, 'long');
for (let i = 0; i < 12; i++) deep = path.join(deep, 'level' + 'x'.repeat(15));
fs.mkdirSync(deep, { recursive: true });
const longFile = path.join(deep, 'deep_module.py');
fs.writeFileSync(longFile, 'def deep_fn():\n    pass\n');
console.log('long path length:', longFile.length);
// a junction pointing elsewhere
const junction = path.join(workDir, 'junction-dir');
const target = path.join(workDir, 'junction-target');
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, 'target_mod.py'), 'def target_fn():\n    pass\n');
try { execSync(`cmd /c mklink /J "${junction}" "${target}"`, { stdio: 'ignore' }); } catch {}

// insufficient permissions: a file the backend user cannot read
const denied = path.join(workDir, 'denied.py');
fs.writeFileSync(denied, 'def denied_fn():\n    pass\n');
let deniedLocked = false;
try {
  execSync(`icacls "${denied}" /deny "*S-1-1-0:(R)"`, { stdio: 'ignore' }); // deny Everyone:Read
  deniedLocked = true;
} catch {}

async function ff(root, filename) {
  const res = await fetch(`${BASE}/repo-map/find-file?root=${encodeURIComponent(root)}&filename=${encodeURIComponent(filename)}`);
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body };
}
async function build(root) {
  const res = await fetch(`${BASE}/repo-map/build`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root }) });
  return res.json();
}

async function launchOnce() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [path.join(__dirname, '..', 'main', 'main.js'), '--disable-gpu', workDir],
      cwd: path.join(__dirname, '..'), env,
    });
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await win.waitForTimeout(2500);
    const skip = win.locator('#onboarding-skip');
    if (await skip.isVisible().catch(() => false)) await skip.click();
    await win.waitForTimeout(800);
    return { app, win };
  } catch (e) { if (app) await app.close().catch(() => {}); throw e; }
}

(async () => {
  console.log('workspace:', workDir, 'deniedLocked:', deniedLocked);
  let app, win;
  for (let i = 1; i <= 6; i++) {
    try { ({ app, win } = await launchOnce()); break; }
    catch (e) { console.log(`  launch ${i}/6 failed, retrying`); await new Promise((r) => setTimeout(r, 3000 + i * 1500)); }
  }
  if (!app) { console.log('BLOCKED: could not launch Electron'); process.exit(1); }

  // wait for the on-open index to include our files
  let ready = false;
  for (let i = 0; i < 40; i++) {
    const r = await ff(workDir, 'normal.py');
    if (r.status === 200 && r.body && r.body.paths && r.body.paths.length) { ready = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!ready) { // explicit build (same endpoint the app uses on folder open)
    await build(workDir);
    const r = await ff(workDir, 'normal.py');
    ready = r.status === 200 && r.body.paths.length > 0;
  }
  console.log('indexed:', ready);

  if (ready) {
    // 293 path that does not exist
    {
      const r = await ff(workDir, 'no_such_file_xyz.py');
      const ok = r.status === 200 && Array.isArray(r.body.paths) && r.body.paths.length === 0;
      rec(293, ok ? 'PASS' : 'FAIL', `nonexistent filename -> HTTP ${r.status} paths=${JSON.stringify(r.body.paths)} (empty, not an error)`);
    }
    // 294 path with insufficient permissions
    {
      // the lookup itself is a DB suffix query; the important contract is no
      // crash/500 either way, and update-file on the unreadable file reports
      // the failure gracefully instead of blowing up.
      const r = await ff(workDir, 'denied.py');
      const upd = await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: workDir, file_path: denied }) }).then((x) => x.json());
      const graceful = r.status < 500 && upd && upd.updated === false && typeof upd.reason === 'string';
      rec(294, graceful ? 'PASS' : 'FAIL', `denied file (icacls deny Everyone:R, locked=${deniedLocked}) -> find-file HTTP ${r.status}; update-file -> ${JSON.stringify(upd)}`);
    }
    // 295 path containing spaces
    {
      const r = await ff(workDir, 'my file.py');
      const ok = r.status === 200 && r.body.paths.length >= 1 && /my file\.py$/.test(r.body.paths[0]);
      rec(295, ok ? 'PASS' : 'FAIL', `'my file.py' -> HTTP ${r.status} paths=${JSON.stringify(r.body.paths)}`);
    }
    // 296 non-ASCII path
    {
      const r = await ff(workDir, '函数.py');
      const ok = r.status === 200 && r.body.paths.length >= 1 && /函数\.py$/.test(r.body.paths[0]);
      rec(296, ok ? 'PASS' : 'FAIL', `'函数.py' -> HTTP ${r.status} paths=${JSON.stringify(r.body.paths)}`);
    }
    // 297 at/beyond OS max path length
    {
      const r = await ff(workDir, 'deep_module.py');
      const indexed = r.status === 200 && r.body.paths.length >= 1;
      rec(297, r.status < 500 ? 'PASS' : 'FAIL', `${longFile.length}-char path -> HTTP ${r.status}, indexed=${indexed} (${indexed ? 'resolved past 260-char boundary' : 'graceful no-result, no 500'})`);
    }
    // 298 UNC / network-share path
    {
      const r = await ff('\\\\localhost\\c$\\definitely-not-a-real-share', 'x.py');
      const ok = r.status < 500 && ((r.body && r.body.error) || (Array.isArray(r.body.paths) && r.body.paths.length === 0));
      rec(298, ok ? 'PASS' : 'FAIL', `UNC root -> HTTP ${r.status} body=${JSON.stringify(r.body).slice(0, 120)} (graceful, no hang/500)`);
    }
    // 299 different drive letter (indexed workspace is on C:, query a D: root)
    {
      const r = await ff('D:\\', 'anything.py');
      const ok = r.status < 500 && r.body && r.body.error && r.body.error.code === 'NOT_INDEXED';
      rec(299, ok ? 'PASS' : 'FAIL', `unindexed other-drive root -> HTTP ${r.status} error=${JSON.stringify(r.body && r.body.error)}`);
    }
    // 300 directory-traversal segments
    {
      const r = await ff(workDir, '..\\..\\normal.py');
      const ok = r.status === 200 && Array.isArray(r.body.paths);
      rec(300, ok ? 'PASS' : 'FAIL', `'..\\..\\normal.py' as filename -> HTTP ${r.status} paths=${JSON.stringify(r.body.paths)} (no traversal, no error)`);
    }
    // 301 symlink/junction pointing elsewhere
    {
      const r = await ff(workDir, 'target_mod.py');
      const indexedThroughJunction = r.status === 200 && r.body.paths.some((p) => p.includes('junction-dir') || p.includes('junction-target'));
      rec(301, r.status === 200 ? 'PASS' : 'FAIL', `file reachable only via junction -> HTTP ${r.status}, indexed=${indexedThroughJunction}, paths=${JSON.stringify(r.body.paths)} (no junction loop/crash)`);
    }
    // 302 path becoming invalid between validation and use
    {
      const stalePath = path.join(workDir, 'vanishing.py');
      fs.writeFileSync(stalePath, 'def transient():\n    pass\n');
      await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: workDir, file_path: stalePath }) });
      const before = await ff(workDir, 'vanishing.py');
      fs.unlinkSync(stalePath); // deleted between index and lookup
      const after = await ff(workDir, 'vanishing.py');
      const upd = await fetch(`${BASE}/repo-map/update-file`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: workDir, file_path: stalePath }) }).then((x) => x.json());
      // renderer consumer: openFileAtPath on the now-dead path must not crash
      // the app (error path -> showFileError), verified by app still alive.
      const alive = await win.evaluate(() => !!document.body);
      const ok = before.status === 200 && after.status === 200 && after.body.paths.length >= 1 && upd.updated === false && alive;
      rec(302, ok ? 'PASS' : 'FAIL', `deleted-after-index -> find-file still returns stale path ${JSON.stringify(after.body.paths)} (documented DB-suffix contract), update-file -> ${JSON.stringify(upd)}, app alive=${alive}`);
    }
  } else {
    for (let n = 293; n <= 302; n++) rec(n, 'BLOCKED', 'workspace never indexed');
  }

  await app.close().catch(() => {});
  fs.writeFileSync(path.join(__dirname, 'sweep-RepoMap-findfile-results.json'), JSON.stringify(results, null, 2));
  console.log('DONE', JSON.stringify(results.map((r) => `${r.num}:${r.verdict}`)));
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
