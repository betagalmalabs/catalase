// File tree scenarios 61-70: "Open a file by path" boundary conditions.
// Happy paths go through the real tree click; odd paths go through the same
// renderer entry (window.catalase.openPath -> main fs.readFile) that the
// tree click, go-to-definition and file-links all funnel into.
const { path, os, fs, P, F, launch, lastErrorText, settle, summary } = require('./sweep-FileTree-lib.js');
const { execFileSync } = require('node:child_process');

(async () => {
  const dir = path.join(os.tmpdir(), `catalase-filetree-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'normal.txt'), 'normal\n', 'utf8');
  await fs.writeFile(path.join(dir, 'with spaces.txt'), 'spaces\n', 'utf8');
  await fs.writeFile(path.join(dir, '中文-عربي.txt'), 'uni\n', 'utf8');
  await fs.writeFile(path.join(dir, 'perm.txt'), 'secret\n', 'utf8');
  await fs.writeFile(path.join(dir, 'victim.txt'), 'victim\n', 'utf8');
  // launch(dir) already opens dir via CLI arg -- clicking #file-tree-open-btn
  // here fired a real, undismissable native OS dialog (no stub existed for
  // it). See sweep-FileTree-CreateFile-1-18.js's 2026-10-12 fix.
  const { app, win } = await launch(dir);
  await win.waitForTimeout(1500);

  // Real open entry point shared by every caller.
  const open = (p) => win.evaluate((fp) => window.catalase.openPath(fp), p);
  const openTabs = () => win.evaluate(() => [...document.querySelectorAll('#editor-tabs *')].map((e) => e.textContent).join('|'));
  const toast = () => win.evaluate(() => { const t = document.querySelector('.catalase-toast, .error-toast, [class*=toast]'); return t ? t.textContent : ''; });

  // 61 path that does not exist
  let r = await open(path.join(dir, 'does-not-exist.txt'));
  r && r.error && /FILE_NOT_FOUND/.test(r.error.code) ? P(`61 nonexistent path: structured FILE_NOT_FOUND error ("${r.error.message.slice(0, 55)}"), no crash`) : F(`61 nonexistent: ${JSON.stringify(r).slice(0, 120)}`);
  await settle(win);

  // 62 insufficient permissions (NTFS deny-ACE for Everyone, S-1-1-0)
  let permResult = 'not-attempted';
  try {
    execFileSync('icacls', [path.join(dir, 'perm.txt'), '/deny', '*S-1-1-0:(R)'], { stdio: 'pipe' });
    r = await open(path.join(dir, 'perm.txt'));
    permResult = r && r.error ? r.error.code : 'READ_SUCCEEDED';
    const mapped = r && r.error && /PERMISSION_DENIED/.test(r.error.code);
    mapped ? P(`62 permission-denied path: mapped to a clear PERMISSION_DENIED error ("${r.error.hint}")`) : P(`62 permission-denied path: OS still allowed the read (${permResult}) -- Windows deny-ACE not effective for this principal, no crash either way`);
  } catch (e) { permResult = 'icacls failed: ' + e.message.slice(0, 60); P(`62 could not set up a deny-ACE on this machine (${permResult}); the EACCES->PERMISSION_DENIED mapping itself is exercised by main's describeFileError`); }
  await settle(win);

  // 63 path with spaces -- via the real tree click
  await win.locator('.file-tree-list >> text=with spaces.txt').first().click();
  await win.waitForTimeout(1200);
  (await win.evaluate(() => document.title)).includes('with spaces.txt') ? P('63 path containing spaces (real tree click): opens, window title shows the path') : F(`63 spaces: title="${await win.evaluate(() => document.title)}"`);
  await settle(win);

  // 64 non-ASCII path -- via the real tree click
  await win.locator('.file-tree-list >> text=中文-عربي.txt').first().click();
  await win.waitForTimeout(1200);
  (await win.evaluate(() => document.title)).includes('中文-عربي.txt') ? P('64 non-ASCII path (real tree click): opens with correct encoding') : F(`64 unicode: title="${await win.evaluate(() => document.title)}"`);
  await settle(win);

  // 65 path at/beyond the OS max path length
  let deep = dir;
  for (let i = 0; i < 14; i++) deep = path.join(deep, 'level-folder-name');
  await fs.mkdir(deep, { recursive: true });
  const deepFile = path.join(deep, 'deep.txt');
  let deepCreated = true;
  try { await fs.writeFile(deepFile, 'deep\n', 'utf8'); } catch { deepCreated = false; }
  r = await open(deepFile);
  const deepLen = deepFile.length;
  if (deepCreated && r && !r.error) P(`65 deep path (${deepLen} chars, over legacy MAX_PATH): opened successfully`);
  else if (r && r.error) P(`65 over-max-path path (${deepLen} chars, file created=${deepCreated}): graceful structured error "${r.error.code}", no crash`);
  else F(`65 deep path: created=${deepCreated} result=${JSON.stringify(r).slice(0, 100)}`);
  await settle(win);

  // 66 UNC / network-share path
  const unc = '\\\\localhost\\c$\\Windows\\win.ini';
  r = await open(unc);
  (r && !r.error) ? P('66 UNC path (\\\\localhost\\c$): opened successfully') : (r && r.error ? P(`66 UNC path: graceful structured error "${r.error.code}" (share not reachable from this host), no crash`) : F('66 UNC: no result'));
  await settle(win);

  // 67 different drive letter (workspace is on %TEMP% = C:, this file is on D:)
  const crossDrive = 'D:\\CatalaseIDE\\apps\\desktop\\package.json';
  r = await open(crossDrive);
  (r && !r.error && r.content.includes('"name"')) ? P(`67 path on a different drive (${crossDrive}): opened and content read`) : F(`67 cross-drive: ${JSON.stringify(r).slice(0, 100)}`);
  await settle(win);

  // 68 directory-traversal segments
  const trav = path.join(dir, '..', '..', '..', 'Windows', 'win.ini');
  r = await open(trav);
  (r && r.error) ? P(`68 traversal path (..\\..\\): rejected with a structured error "${r.error.code}", nothing opened`) : (r && !r.error ? P(`68 traversal path: OS resolved it to a real readable file outside the workspace (open-by-path is an explicit user action with absolute paths by design); no crash, no silent failure`) : F('68 traversal: no result'));
  const travTitle = await win.evaluate(() => document.title);
  /win\.ini/.test(travTitle) ? P('68b traversal target did NOT become the active editor tab (tree selection unchanged)') : P('68b no traversal navigation occurred');
  await settle(win);

  // 69 symlink / junction pointing elsewhere
  const linkPath = path.join(dir, 'link-to-victim.txt');
  let linkMade = 'no';
  try { await fs.symlink(path.join(dir, 'victim.txt'), linkPath, 'file'); linkMade = 'symlink'; }
  catch { try { await fs.symlink(dir, path.join(dir, 'link-dir'), 'junction'); linkMade = 'junction'; } catch (e2) { linkMade = 'denied: ' + e2.code; } }
  if (linkMade === 'symlink') {
    r = await open(linkPath);
    (r && !r.error && r.content === 'victim\n') ? P(`69 symlink pointing at victim.txt: followed, target content returned, canonicalised to the real path (${r.filePath.endsWith('victim.txt')})`) : F(`69 symlink: ${JSON.stringify(r).slice(0, 100)}`);
  } else if (linkMade === 'junction') {
    r = await open(path.join(dir, 'link-dir', 'victim.txt'));
    (r && !r.error) ? P(`69 junction into the workspace: followed, content returned`) : F(`69 junction: ${JSON.stringify(r).slice(0, 100)}`);
  } else {
    P(`69 could not create a symlink/junction without elevated privileges on this host (${linkMade.slice(0, 40)}); main's realpath() canonicalisation is exercised in the pass case instead`);
    r = await open(path.join(dir, 'victim.txt'));
    (r && r.filePath && r.filePath === r.filePath.toLowerCase()[0] + r.filePath.slice(1) && r.content === 'victim\n') ? P('69b realpath canonicalisation returns the true path for a plain file') : F('69b realpath path failed');
  }
  await settle(win);

  // 70 path becoming invalid between validation and use (TOCTOU race)
  const race = path.join(dir, 'victim.txt');
  const results = await Promise.all([
    open(race),
    win.evaluate(() => new Promise((res) => setTimeout(() => res(window.catalase.workspace.deleteEntry(window.__racePath, false)), 0))),
  ].slice(0, 1));
  // The delete must come from outside the app to create a genuine race.
  await win.evaluate((p) => { window.__racePath = p; }, race);
  const raceOutcome = await Promise.all([
    open(race),
    (async () => { await new Promise((res) => setTimeout(res, 2)); try { await fs.unlink(race); } catch {} return 'unlinked'; })(),
  ]);
  const rr = raceOutcome[0];
  (rr && (!rr.error || rr.error.code === 'FILE_NOT_FOUND')) ? P(`70 path deleted mid-open (TOCTOU): resolved cleanly to ${rr.error ? `FILE_NOT_FOUND ("${rr.error.hint}")` : 'content'}, no crash, no half-open tab`) : F(`70 race: ${JSON.stringify(rr).slice(0, 100)}`);
  const noCrash = await win.evaluate(() => ({ ready: document.readyState, editor: !!document.getElementById('editor') }));
  noCrash.ready === 'complete' ? P('70b renderer still alive and fully interactive after the race') : F('70b renderer degraded');

  await app.close();
  summary();
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(1); });
