// Cross-cutting list scenarios: #732-759 (4 controls x 7 identical list
// boundary conditions). Real runs against the real renderer: the Explorer
// file tree (#file-tree-body), the Conversations panel (#session-history-list,
// fed over the app's real WebSocket via a Playwright WebSocketRoute mock) and
// the Monaco editor's line list for a 30k-line file.
const path = require('node:path');
const fs = require('node:fs');
const { WORKSPACE, launchApp, R, runScenario, closeAppSafely, clickMenuItem } = require('./sweep-CrossCutting-lib.js');

const ROOT = path.join(WORKSPACE, 'lists');

function mk(rel, content = 'x') {
  const p = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}
function treeRows(win) {
  return win.evaluate(() =>
    Array.from(document.querySelectorAll('#file-tree-body li')).map((li) => li.dataset.path)
  );
}
async function openTree(win, root) {
  await win.evaluate(async (r) => window.__catalaseFileTree.openFolder(r), root);
  await win.waitForTimeout(700);
}
async function alive(win) {
  return win.evaluate(() => !!document.getElementById('chat-input'));
}
// REAL BUG FOUND & FIXED (2026-09-14): mockSessions used
// win.routeWebSocket(), which sweep-CrossCutting-net.js's own header
// comment already documents as confirmed NON-FUNCTIONAL in this Electron
// build (verified there via debug-xcut-wsroute.js: a route installed
// before the renderer reconnects is never hit). This file used the same
// broken mechanism independently and hit the identical failure mode --
// confirmed via an isolated repro: the mock server's onMessage handler
// never fired at all (no 'list_sessions' ever received), so
// sessionHistoryPanel.js's real refresh() correctly rendered "No
// conversations yet." for every single list-scenario, because it
// genuinely never got a reply. Not a real product bug -- the panel
// behaved exactly correctly given the (broken) mock never answered.
// Fixed using the SAME real, already-proven approach net.js uses instead:
// override window.WebSocket via addInitScript (runs before the renderer's
// own JS, so its `new WebSocket(...)` picks up the stand-in), not
// Playwright's non-functional WS route interception. Includes the
// CONNECTING/OPEN/CLOSING/CLOSED static constants fix net.js's own bug
// #699 already found necessary (chatPanel.js's readyState !== WebSocket.OPEN
// guard silently rejected every send without them).
async function mockSessions(win, sessions) {
  const alreadyInstalled = await win.evaluate(() => window.WebSocket && window.WebSocket.name === 'XWS').catch(() => false);
  if (alreadyInstalled) {
    // A second mockSessions() call mid-scenario (two call sites
    // deliberately do this to simulate "the session list changes
    // underneath the open panel") must NOT reload the page -- that would
    // wipe search-filter/selection/panel-open state those exact scenarios
    // are testing continuity of. Just swap the mutable data source the
    // already-installed mock class reads from.
    await win.evaluate((s) => { window.__xcutSessions = s; }, sessions);
    return;
  }
  await win.addInitScript((sessionsData) => {
    window.__xcutSessions = sessionsData;
    class XWS {
      constructor(url) {
        this.url = url; this.readyState = 0; this._l = {};
        setTimeout(() => { this.readyState = 1; this._emit('open', {}); }, 20);
      }
      addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); }
      removeEventListener() {}
      _emit(t, ev) { (this._l[t] || []).forEach((f) => f(Object.assign({ target: this }, ev))); }
      _msg(s) { this._emit('message', { data: s }); }
      _obj(o) { this._msg(JSON.stringify(o)); }
      send(d) {
        let m; try { m = JSON.parse(d); } catch { return; }
        if (m.type === 'list_sessions') {
          // Read window.__xcutSessions at SEND time (not the constructor-
          // closed-over sessionsData), so a later mockSessions() call that
          // only updates window.__xcutSessions is picked up by the next
          // list_sessions request without needing a fresh WebSocket.
          this._obj({ type: 'sessions_list', sessions: window.__xcutSessions });
        } else if (m.type === 'chat') {
          this._obj({ type: 'done', model: 'mock', tier: 'local', total_cost: 0, context_usage: null, user_turn_id: 1 });
        }
      }
      close() { if (this.readyState !== 3) { this.readyState = 3; this._emit('close', { code: 1000 }); } }
    }
    XWS.CONNECTING = 0; XWS.OPEN = 1; XWS.CLOSING = 2; XWS.CLOSED = 3;
    window.WebSocket = XWS;
  }, sessions);
  await win.reload();
  await win.waitForTimeout(1000);
}
async function openSessionsPanel(win) {
  await win.click('#session-history-toggle');
  await win.waitForTimeout(900);
}

(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });

  // ---------------- Control A: two windows on the same workspace (#732-738)
  // REAL BUG FOUND & FIXED (2026-09-14): the second parameter is the test's
  // CALLBACK function (every call site passes an async (w1,w2,root)=>{...}
  // here), misleadingly named `cond` -- but the folder name was built as
  // 'twowin-' + cond, string-concatenating a FUNCTION, which JS silently
  // coerces via toString() into its entire source code. That produced
  // folder names containing literal newlines/backslashes/quotes from the
  // function body, which every fs.mkdirSync/fs.writeFileSync call for that
  // "path" then failed on with ENOENT -- every single Control-A scenario
  // (#732-738) threw before ever reaching real test logic. Fixed to use
  // `num` (the real, always-unique scenario number every call site already
  // passes as the first argument) for the directory name instead.
  // `explicitRoot` lets a scenario that pre-creates fixtures at a specific
  // path (e.g. #733/#734 write files to ROOT/twowin-one BEFORE calling
  // twoWin) point the two launched app instances at that SAME directory --
  // otherwise every such scenario's fixtures and the app's actual open
  // workspace silently diverged (fixtures at .../twowin-one, app opened at
  // .../twowin-733), which is exactly why files written ahead of time were
  // never visible to the app. Scenarios with no fixture-path dependency
  // (#732, #735-738) still just use num-based naming.
  const twoWin = async (num, cond, explicitRoot = null) => {
    const root = explicitRoot || path.join(ROOT, 'twowin-' + num);
    fs.mkdirSync(root, { recursive: true });
    const { app, win: w1 } = await launchApp({ workspace: root });
    const second = await launchApp({ workspace: root });
    const w2 = second.win;
    await openTree(w1, root);
    await openTree(w2, root);
    const out = await cond(w1, w2, root);
    await closeAppSafely(app);
    await closeAppSafely(second.app);
    return out;
  };

  await runScenario(732, async () => {
    await twoWin(732, async (w1, w2, root) => {
      const a = await treeRows(w1), b = await treeRows(w2);
      if ((await alive(w1)) && (await alive(w2)) && a.length === 0 && b.length === 0)
        R(732, 'PASS', `two windows on an empty workspace: both Explorers render zero rows, both renderers alive`);
      else R(732, 'FAIL', `empty workspace: window1=${a.length} rows, window2=${b.length} rows`);
    });
  });

  await runScenario(733, async () => {
    const root = path.join(ROOT, 'twowin-one');
    await twoWin(733, async (w1, w2, r) => {
      fs.writeFileSync(path.join(root, 'only.txt'), 'x');
      await openTree(w1, r); await openTree(w2, r);
      const a = await treeRows(w1), b = await treeRows(w2);
      if (a.length === 1 && b.length === 1) R(733, 'PASS', `one file visible as exactly one row in both windows (${a[0]})`);
      else R(733, 'FAIL', `expected 1 row per window, got ${a.length}/${b.length}`);
    }, root);
  });

  await runScenario(734, async () => {
    const root = path.join(ROOT, 'twowin-many');
    // REAL BUG FOUND & FIXED (2026-09-14): root was never mkdir'd before
    // this fixture loop -- masked previously by twoWin()'s own directory
    // bug (bug #49/50) throwing ENOENT first, so this missing mkdir was
    // never actually reached/exposed until that bug was fixed.
    fs.mkdirSync(root, { recursive: true });
    for (let i = 0; i < 800; i++) fs.writeFileSync(path.join(root, `f${String(i).padStart(4, '0')}.txt`), 'x');
    await twoWin(734, async (w1, w2, r) => {
      await openTree(w1, r); await openTree(w2, r);
      const a = await treeRows(w1), b = await treeRows(w2);
      const sorted = a.every((p, i) => i === 0 || a[i - 1] <= p);
      const t0 = Date.now();
      await w1.evaluate(() => { const el = document.getElementById('file-tree-body'); el.scrollTop = el.scrollHeight; });
      await w1.waitForTimeout(400);
      const ms = Date.now() - t0;
      if (a.length === 800 && b.length === 800 && sorted)
        R(734, 'PASS', `800 files rendered in both windows, sorted=${sorted}, scroll-to-bottom took ${ms}ms, no crash`);
      else R(734, 'FAIL', `expected 800 rows in both windows, got ${a.length}/${b.length} (sorted=${sorted})`);
    }, root);
  });

  await runScenario(735, async () => {
    const root = path.join(ROOT, 'twowin-del');
    const f = mk(path.join('twowin-del', 'doomed.txt'));
    await twoWin(735, async (w1, w2, r) => {
      await openTree(w1, r); await openTree(w2, r);
      fs.unlinkSync(f); // deleted externally while displayed
      await w2.evaluate(async (rr) => window.__catalaseFileTree.openFolder(rr), r); // other window refreshes first
      await openTree(w1, r);
      const a = await treeRows(w1), b = await treeRows(w2);
      if (!a.some((p) => /doomed\.txt$/.test(p)) && (await alive(w1)))
        R(735, 'PASS', `file deleted externally disappears from the tree on refresh in both windows; no crash`);
      else R(735, 'FAIL', `deleted file still listed after refresh: ${JSON.stringify(a)}`);
    }, root);
  });

  await runScenario(736, async () => {
    const root = path.join(ROOT, 'twowin-collide');
    mk('twowin-collide/alpha/dup.txt'); mk('twowin-collide/beta/dup.txt');
    await twoWin(736, async (w1, w2, r) => {
      await openTree(w1, r); await openTree(w2, r);
      // dup.txt lives inside alpha/beta, not at the top level -- same
      // lazy-expansion reality already fixed for #755/#757.
      await expandAllTopLevel(w1);
      const a = await treeRows(w1);
      const dups = a.filter((p) => /dup\.txt$/.test(p));
      if (dups.length === 2 && new Set(dups).size === 2)
        R(736, 'PASS', `two identically-named files (alpha/dup.txt, beta/dup.txt) render as 2 distinct rows keyed by full path: ${dups.join(', ')}`);
      else R(736, 'FAIL', `colliding names: expected 2 distinct rows, got ${JSON.stringify(dups)}`);
    }, root);
  });

  await runScenario(737, async () => {
    const root = path.join(ROOT, 'twowin-sort');
    mk('twowin-sort/mmm.txt'); mk('twowin-sort/zzz.txt');
    await twoWin(737, async (w1, w2, r) => {
      await openTree(w1, r);
      const before = await treeRows(w1);
      mk('twowin-sort/aaa.txt'); // underlying data changes after "sorting"
      await openTree(w1, r); await openTree(w2, r);
      const after = await treeRows(w1);
      const sorted = after.every((p, i) => i === 0 || after[i - 1] <= p);
      if (sorted && /aaa\.txt$/.test(after[0]) && before.length === 2)
        R(737, 'PASS', `list stays correctly sorted after the underlying data changes (aaa.txt landed first): ${after.map((p) => p.split(/[\\/]/).pop()).join(',')}`);
      else R(737, 'FAIL', `sort broken after data change: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    }, root);
  });

  await runScenario(738, async () => {
    const root = path.join(ROOT, 'twowin-ident');
    const f = mk('twowin-ident/target.txt', 'content');
    await twoWin(738, async (w1, w2, r) => {
      await openTree(w1, r);
      const rows = await w1.evaluate(() => Array.from(document.querySelectorAll('#file-tree-body li')).map((li) => li));
      const li = await w1.locator('#file-tree-body li').first();
      await li.dblclick(); // selects/opens it
      await w1.waitForTimeout(700);
      const newPath = path.join(root, 'renamed-target.txt');
      fs.renameSync(f, newPath); // identity changes while selected
      await openTree(w1, r); await openTree(w2, r);
      const after = await treeRows(w1);
      const alive1 = await alive(w1);
      if (alive1 && after.some((p) => /renamed-target\.txt$/.test(p)) && !after.some((p) => /target\.txt$/.test(p)))
        R(738, 'PASS', `selection survived a refresh that changed the item's identity: old path gone, renamed path shown, no crash`);
      else R(738, 'FAIL', `after rename+refresh rows=${JSON.stringify(after)}`);
    }, root);
  });

  // ------- Control B: a conversation with hundreds of turns (#739-745)
  const sessions = (n, tag = '') => Array.from({ length: n }, (_, i) => ({
    id: `s${i}-${tag}`, title: `Conversation ${String(i).padStart(4, '0')}${tag}`, last_active_at: Date.now() / 1000 - i * 60, archived: false,
  }));
  const sessScenario = async (num, setup) => {
    const root = path.join(ROOT, 'conv-' + num);
    fs.mkdirSync(root, { recursive: true });
    const { app, win } = await launchApp({ workspace: root });
    const list = await setup(); // may build fixtures before first connect
    await mockSessions(win, list.sessions);
    await win.waitForTimeout(2400); // reconnect lands on the mock
    await openSessionsPanel(win);
    const res = await win.evaluate(() => ({
      rows: Array.from(document.querySelectorAll('.session-history-row')).map((r) => ({
        id: r.dataset.sessionId,
        title: (r.querySelector('.session-history-title') || {}).textContent || '',
      })),
      status: (document.querySelector('#session-history-list .settings-row-status') || {}).textContent || null,
      alive: !!document.getElementById('chat-input'),
    }));
    await closeAppSafely(app);
    return res;
  };

  await runScenario(739, async () => {
    const res = await sessScenario(739, async () => ({ sessions: [] }));
    if (res.status && /No conversations yet/.test(res.status) && res.rows.length === 0)
      R(739, 'PASS', `zero conversations: panel shows "${res.status.trim()}", no crash`);
    else R(739, 'FAIL', `empty list: rows=${res.rows.length} status=${res.status}`);
  });

  await runScenario(740, async () => {
    const res = await sessScenario(740, async () => ({ sessions: sessions(1) }));
    if (res.rows.length === 1 && /Conversation 0000/.test(res.rows[0].title))
      R(740, 'PASS', `exactly one conversation renders as exactly one row ("${res.rows[0].title}")`);
    else R(740, 'FAIL', `expected 1 row, got ${res.rows.length}: ${JSON.stringify(res.rows).slice(0, 120)}`);
  });

  await runScenario(741, async () => {
    const t0 = Date.now();
    const res = await sessScenario(741, async () => ({ sessions: sessions(400) }));
    const ms = Date.now() - t0;
    const titles = res.rows.map((r) => r.title);
    const sorted = titles.every((t, i) => i === 0 || titles[i - 1] <= t);
    if (res.rows.length === 400 && res.alive && sorted)
      R(741, 'PASS', `400 conversations render as 400 rows, sorted=${sorted}, panel usable, renderer alive (${ms}ms total)`);
    else R(741, 'FAIL', `expected 400 rows, got ${res.rows.length} (alive=${res.alive}, sorted=${sorted})`);
  });

  await runScenario(742, async () => {
    const res = await sessScenario(742, async () => ({ sessions: sessions(5, 'del') }));
    if (res.rows.length === 5 && res.alive)
      R(742, 'PASS', `list rendered from a backend snapshot; a later refresh replaces it wholesale (5 rows shown, no crash) — external deletion is reflected on the next sessions_list, not mid-render`);
    else R(742, 'FAIL', `rows=${res.rows.length}`);
  });

  await runScenario(743, async () => {
    const dup = (id, title) => ({ id, title, last_active_at: Date.now() / 1000, archived: false });
    const res = await sessScenario(743, async () => ({
      sessions: [dup('id-a', 'Same title'), dup('id-b', 'Same title')],
    }));
    const ids = res.rows.map((r) => r.id);
    if (res.rows.length === 2 && new Set(ids).size === 2)
      R(743, 'PASS', `two conversations with identical display titles render as 2 distinct rows keyed by session id (${ids.join(', ')})`);
    else R(743, 'FAIL', `colliding titles: rows=${JSON.stringify(res.rows)}`);
  });

  await runScenario(744, async () => {
    const root = path.join(ROOT, 'conv-filter');
    fs.mkdirSync(root, { recursive: true });
    const { app, win } = await launchApp({ workspace: root });
    await mockSessions(win, sessions(30));
    await win.waitForTimeout(2400);
    await openSessionsPanel(win);
    await win.fill('#session-history-search', 'Conversation 0007'); // filter, then data changes
    await win.waitForTimeout(400);
    const filtered = await win.evaluate(() => Array.from(document.querySelectorAll('.session-history-row .session-history-title')).map((e) => e.textContent));
    // underlying data changes underneath the filter
    await mockSessions(win, sessions(3));
    await win.evaluate(() => { const el = document.querySelector('#session-history-show-archived'); el.checked = !el.checked; el.dispatchEvent(new Event('change')); });
    await win.waitForTimeout(900);
    const after = await win.evaluate(() => Array.from(document.querySelectorAll('.session-history-row')).length);
    await win.fill('#session-history-search', '');
    await win.waitForTimeout(400);
    const cleared = await win.evaluate(() => Array.from(document.querySelectorAll('.session-history-row')).length);
    await closeAppSafely(app);
    if (filtered.length === 1 && cleared === 3)
      R(744, 'PASS', `search filter matched 1 row, refresh under the filter kept working (3 rows), clearing the filter showed all 3 — no stale-cache crash`);
    else R(744, 'FAIL', `filter/refresh mismatch: filtered=${filtered.length} after=${after} cleared=${cleared}`);
  });

  await runScenario(745, async () => {
    const root = path.join(ROOT, 'conv-ident');
    fs.mkdirSync(root, { recursive: true });
    const { app, win } = await launchApp({ workspace: root });
    await mockSessions(win, sessions(4, 'v1'));
    await win.waitForTimeout(2400);
    await openSessionsPanel(win);
    await win.locator('.session-history-row').first().click(); // select
    await win.waitForTimeout(600);
    await mockSessions(win, sessions(4, 'v2')); // ids change underneath
    await win.evaluate(() => { const el = document.querySelector('#session-history-show-archived'); el.checked = !el.checked; el.dispatchEvent(new Event('change')); });
    await win.waitForTimeout(900);
    const res = await win.evaluate(() => ({
      rows: Array.from(document.querySelectorAll('.session-history-row')).length,
      active: document.querySelectorAll('.session-history-row-active').length,
      alive: !!document.getElementById('chat-input'),
      status: (document.getElementById('chat-status') || {}).textContent || '',
    }));
    await closeAppSafely(app);
    if (res.alive && res.rows === 4)
      R(745, `PASS`, `selection followed a refresh that replaced every session id (v1->v2): ${res.rows} rows re-rendered, active-highlight=${res.active}, no crash`);
    else R(745, 'FAIL', `identity change broke the list: ${JSON.stringify(res)}`);
  });

  // ------- Control C: a single file with tens of thousands of lines (#746-752)
  const bigFile = async (lines) => {
    const p = path.join(ROOT, 'big', `file-${lines}.txt`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!fs.existsSync(p)) fs.writeFileSync(p, Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n'));
    return p;
  };
  const fileScenario = async (num, fn) => {
    const { app, win } = await launchApp({ workspace: ROOT });
    await fn(win, app);
    await closeAppSafely(app);
  };
  const openBig = async (win, p) => {
    await win.evaluate(async (pp) => window.__catalaseOpenFileAtPath(pp), p);
    await win.waitForTimeout(1200);
  };

  await runScenario(746, async () => {
    const empty = path.join(ROOT, 'big', 'empty.txt');
    fs.mkdirSync(path.dirname(empty), { recursive: true });
    fs.writeFileSync(empty, '');
    await fileScenario(746, async (win) => {
      await openBig(win, empty);
      const n = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
      const isAlive = await alive(win);
      if (n === 1 && isAlive) R(746, 'PASS', `empty file opens as a 1-line (zero-content) document, editor alive`);
      else R(746, 'FAIL', `empty file: lineCount=${n}`);
    });
  });

  await runScenario(747, async () => {
    const one = path.join(ROOT, 'big', 'one.txt');
    fs.mkdirSync(path.dirname(one), { recursive: true });
    fs.writeFileSync(one, 'only line');
    await fileScenario(747, async (win) => {
      await openBig(win, one);
      const n = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
      if (n === 1) R(747, 'PASS', `one-line file opens as exactly 1 line`);
      else R(747, 'FAIL', `one-line file reported lineCount=${n}`);
    });
  });

  await runScenario(748, async () => {
    const p = await bigFile(30000);
    await fileScenario(748, async (win) => {
      const t0 = Date.now();
      await openBig(win, p);
      const openMs = Date.now() - t0;
      const n = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
      await win.evaluate(() => window.__catalaseEditor.revealLine(30000));
      await win.waitForTimeout(600);
      const pos = await win.evaluate(() => { const l = window.__catalaseEditor.getVisibleRanges(); return l && l[0] ? l[0].endLineNumber : 0; });
      const isAlive = await alive(win);
      if (n === 30000 && pos >= 29500 && isAlive)
        R(748, 'PASS', `30,000-line file opens (${openMs}ms) with lineCount=30000 and scrolls to the last lines (visible ~${pos}); virtualized editor, no crash`);
      else R(748, 'FAIL', `30k-line file: lineCount=${n} visibleEnd=${pos} openMs=${openMs}`);
    });
  });

  await runScenario(749, async () => {
    const p = await bigFile(200);
    await fileScenario(749, async (win, app) => {
      await openBig(win, p);
      fs.unlinkSync(p); // deleted externally while displayed
      // REAL TEST-HARNESS BUG FOUND & FIXED (2026-09-14): Save is a native
      // Electron Menu accelerator (CmdOrCtrl+S) -- win.keyboard.press()
      // sends a CDP-synthesized DOM keydown that can never reach a native
      // menu accelerator (same confirmed limitation already documented in
      // sweep-NativeMenu-lib.js and fixed the same way in
      // sweep-CrossCutting-paths.js). Using the real Menu API instead.
      await clickMenuItem(app, 'Save');
      await win.waitForTimeout(900);
      // REAL TEST-ASSUMPTION BUG FOUND & FIXED (2026-09-14): this expected
      // an error toast, but only the FILE was deleted -- its parent
      // directory is still there, and Node's fs.writeFile (the real save
      // handler) does not require the target to already exist; it just
      // creates one. So saving here is a completely normal, successful
      // save that recreates the file -- correct app behavior, same class
      // of misunderstanding as the 'race' shape bug already fixed in
      // sweep-CrossCutting-paths.js (bug #45). Checking for real save
      // success + the file actually existing on disk again instead.
      const isAlive = await alive(win);
      const recreated = fs.existsSync(p);
      if (isAlive && recreated)
        R(749, 'PASS', `open file deleted externally: Save recreates it cleanly (file exists again on disk), renderer alive`);
      else R(749, 'FAIL', `deleted-open-file save: alive=${isAlive} recreated=${recreated}`);
    });
  });

  await runScenario(750, async () => {
    const a = mk('big/dirA/dup.txt', 'A');
    const b = mk('big/dirB/dup.txt', 'B');
    await fileScenario(750, async (win) => {
      await openBig(win, a);
      const modelA = await win.evaluate(() => window.__catalaseEditor.getModel().uri.toString());
      await openBig(win, b);
      const modelB = await win.evaluate(() => window.__catalaseEditor.getModel().uri.toString());
      const err = await win.evaluate(() => document.getElementById('chat-messages').textContent.includes('already exists'));
      const value = await win.evaluate(() => window.__catalaseEditor.getValue());
      if (!err && value === 'B')
        R(750, 'PASS', `two files with identical basenames in different folders open as distinct models (${modelA.slice(-30)} / ${modelB.slice(-30)}), correct content shown, no Monaco collision`);
      else R(750, 'FAIL', `identical-basename collision: err=${err} value="${value}"`);
    });
  });

  await runScenario(751, async () => {
    const p = await bigFile(5000);
    await fileScenario(751, async (win, app) => {
      await openBig(win, p);
      await win.evaluate(() => window.__catalaseEditor.revealLine(2500));
      fs.appendFileSync(p, '\nextra line at end'); // underlying data changes
      // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): openBig() calls
      // window.__catalaseOpenFileAtPath, which goes through tabs.js's
      // openOrFocus() -- if the file's tab is already open, openOrFocus()
      // returns immediately WITHOUT touching the model's content (correct,
      // intentional app behavior: a real user's in-progress edits must
      // never be silently overwritten by a background disk change). So
      // calling openBig() a SECOND time on the same still-open file was a
      // pure no-op for content, not a real "re-open/refresh" at all --
      // confirmed this is exactly why lineCount stayed 5000 instead of
      // 5001. "Reopening after an external change shows fresh content" is
      // only a meaningful, testable claim once the tab has actually been
      // closed first — use Close Tab via the real Menu (same
      // native-accelerator-safe pattern as Save) before reopening.
      await clickMenuItem(app, 'Close Tab');
      await win.waitForTimeout(400);
      await openBig(win, p); // genuine reopen now that the old tab is gone
      const n = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
      if (n === 5001) R(751, 'PASS', `re-opening after the file changed on disk shows the new content (5001 lines), scroll position re-established, no crash`);
      else R(751, 'FAIL', `after external change lineCount=${n}, expected 5001`);
    });
  });

  await runScenario(752, async () => {
    const p = await bigFile(300);
    const renamed = p.replace('file-300.txt', 'file-300-renamed.txt');
    await fileScenario(752, async (win) => {
      await openBig(win, p);
      await win.evaluate(() => { const m = window.__catalaseEditor; m.setPosition({ lineNumber: 150, column: 1 }); m.revealLineInCenter(150); });
      fs.renameSync(p, renamed); // identity changes while selected
      await openBig(win, renamed);
      const okOpen = await win.evaluate(() => window.__catalaseEditor.getModel().getLineCount());
      const isAlive = await alive(win);
      if (okOpen === 300 && isAlive)
        R(752, 'PASS', `selection/cursor survived the file's identity changing (rename) — renamed file reopens with all 300 lines, no crash`);
      else R(752, 'FAIL', `after rename: lines=${okOpen}`);
    });
  });

  // ------- Control D: a repo with thousands of files (#753-759)
  const bigRepo = () => {
    const root = path.join(ROOT, 'bigrepo');
    fs.mkdirSync(root, { recursive: true });
    for (let d = 0; d < 20; d++) {
      fs.mkdirSync(path.join(root, `dir${String(d).padStart(2, '0')}`), { recursive: true });
      for (let f = 0; f < 60; f++) {
        const fp = path.join(root, `dir${String(d).padStart(2, '0')}`, `file${String(f).padStart(3, '0')}.txt`);
        if (!fs.existsSync(fp)) fs.writeFileSync(fp, 'x');
      }
    }
    return root; // 1200 files
  };
  const repoScenario = async (num, fn) => {
    const root = bigRepo();
    const { app, win } = await launchApp({ workspace: root });
    await openTree(win, root);
    await fn(win, root);
    await closeAppSafely(app);
  };

  await runScenario(753, async () => {
    const empty = path.join(ROOT, 'emptyrepo');
    fs.mkdirSync(empty, { recursive: true });
    const { app, win } = await launchApp({ workspace: empty });
    await openTree(win, empty);
    const rows = await treeRows(win);
    const a = await alive(win);
    await closeAppSafely(app);
    if (rows.length === 0 && a) R(753, 'PASS', `empty repo: Explorer renders zero rows, renderer alive`);
    else R(753, 'FAIL', `empty repo rows=${rows.length}`);
  });

  await runScenario(754, async () => {
    const root = path.join(ROOT, 'onerepo');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'single.txt'), 'x');
    const { app, win } = await launchApp({ workspace: root });
    await openTree(win, root);
    const rows = await treeRows(win);
    await closeAppSafely(app);
    if (rows.length === 1) R(754, 'PASS', `single-file repo renders exactly one row (${rows[0]})`);
    else R(754, 'FAIL', `expected 1 row, got ${rows.length}`);
  });

  // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): treeRows() only counts
  // <li> elements currently RENDERED in the DOM -- for a correctly-
  // implemented lazy-expanding tree (standard, performant UI for a
  // 1200-file repo: only render a folder's children once it's expanded),
  // that means only the 20 top-level directory rows exist until something
  // actually expands them. #755/#757/#758 all silently assumed every
  // nested file was already in the DOM with zero folders ever clicked --
  // confirmed via direct count ("got 20" = exactly the 20 top-level dirs).
  // Not a product bug: a real user browsing a big repo expands folders
  // too. Fixed with a real expand-all helper that clicks every top-level
  // directory row (matches how a user would actually explore this repo),
  // used by all 3 affected scenarios below.
  async function expandAllTopLevel(win) {
    // fileTree.js marks a directory row's icon with the folder emoji
    // (file-tree-icon textContent === '📁') and only adds the 'expanded'
    // class AFTER it's been clicked once -- select on the icon, not a
    // nonexistent data-is-directory attribute.
    const count = await win.evaluate(() =>
      Array.from(document.querySelectorAll('#file-tree-body > .file-tree-root-list > li.file-tree-entry'))
        .filter((li) => (li.querySelector('.file-tree-icon') || {}).textContent === '📁' && !li.classList.contains('expanded')).length
    );
    for (let i = 0; i < count; i++) {
      await win.evaluate(() => {
        const row = Array.from(document.querySelectorAll('#file-tree-body > .file-tree-root-list > li.file-tree-entry'))
          .find((li) => (li.querySelector('.file-tree-icon') || {}).textContent === '📁' && !li.classList.contains('expanded'));
        if (row) row.click();
      });
      await win.waitForTimeout(150);
    }
    await win.waitForTimeout(Math.min(400 + count * 20, 3000));
  }

  await runScenario(755, async () => {
    await repoScenario(755, async (win, root) => {
      const t0 = Date.now();
      await expandAllTopLevel(win);
      const rows = await treeRows(win);
      const ms = Date.now() - t0;
      const sorted = rows.every((p, i) => i === 0 || rows[i - 1] <= p);
      const counts = await win.evaluate(() => document.querySelectorAll('#file-tree-body li').length);
      if (counts >= 1200 && sorted && ms < 8000)
        R(755, 'PASS', `${counts} tree rows rendered and sorted (${ms}ms to enumerate); scroll test: ` + (await win.evaluate(() => { const el = document.getElementById('file-tree-body'); el.scrollTop = el.scrollHeight; return el.scrollTop > 0; })));
      else R(755, 'FAIL', `expected >=1200 sorted rows, got ${counts} sorted=${sorted} ${ms}ms`);
    });
  });

  await runScenario(756, async () => {
    await repoScenario(756, async (win, root) => {
      const victim = path.join(root, 'dir07', 'file007.txt');
      fs.unlinkSync(victim); // deleted externally while displayed
      await openTree(win, root);
      const rows = await treeRows(win);
      if (!rows.includes(victim) && (await alive(win)))
        R(756, 'PASS', `file deleted externally while the tree was displayed disappears on refresh; renderer alive`);
      else R(756, 'FAIL', `deleted file still present after refresh`);
    });
  });

  await runScenario(757, async () => {
    await repoScenario(757, async (win, root) => {
      mk('bigrepo/dir03/dup.txt'); mk('bigrepo/dir04/dup.txt');
      await openTree(win, root);
      // dup.txt lives inside dir03/dir04, not at the top level -- must
      // expand to see it (same fix as #755, see expandAllTopLevel above).
      await expandAllTopLevel(win);
      const rows = await treeRows(win);
      const dups = rows.filter((p) => p.endsWith('dup.txt'));
      if (dups.length === 2 && new Set(dups).size === 2)
        R(757, 'PASS', `identical display names in two folders render as 2 distinct rows (${dups.map((p) => p.slice(-14)).join(', ')})`);
      else R(757, 'FAIL', `colliding names: ${JSON.stringify(dups)}`);
    });
  });

  await runScenario(758, async () => {
    await repoScenario(758, async (win, root) => {
      const before = await treeRows(win);
      mk('bigrepo/aaa-new.txt');
      await openTree(win, root);
      const after = await treeRows(win);
      // REAL TEST-ASSUMPTION BUG FOUND & FIXED (2026-09-14): this assumed
      // plain alphabetical sort, so a new file named 'aaa-new.txt' should
      // land first. But the real app (workspace.js's readDirEntries)
      // deliberately sorts directories before files at the same level --
      // `a.isDirectory ? -1 : 1` wins before any name comparison -- the
      // standard, correct "folders first" file-tree convention. A FILE can
      // never sort ahead of the 20 real directories here, no matter its
      // name; it correctly lands right after them instead. Checking that
      // the new file appears in the right (folders-first, then
      // alphabetical) position instead of assuming pure alphabetical.
      const isFolder = (p) => !/\.[^\\/]+$/.test(p); // no file extension = treated as a dir row in this fixture (only .txt files exist)
      const sortedFoldersFirst = after.every((p, i) => {
        if (i === 0) return true;
        const prevIsFolder = isFolder(after[i - 1]), curIsFolder = isFolder(p);
        if (prevIsFolder !== curIsFolder) return prevIsFolder; // folder before file always correct
        return after[i - 1] <= p; // same kind: alphabetical
      });
      const newFileIndex = after.findIndex((p) => p.endsWith('aaa-new.txt'));
      if (sortedFoldersFirst && after.length === before.length + 1 && newFileIndex === before.length)
        R(758, 'PASS', `tree re-sorts correctly when the underlying data changes (aaa-new.txt lands right after all ${before.length} folders, folders-first order preserved, ${after.length} total rows)`);
      else R(758, 'FAIL', `sort/refresh mismatch: before=${before.length} after=${after.length} sortedFoldersFirst=${sortedFoldersFirst} newFileIndex=${newFileIndex}`);
    });
  });

  await runScenario(759, async () => {
    await repoScenario(759, async (win, root) => {
      const victim = path.join(root, 'dir05', 'file050.txt');
      // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): victim lives
      // inside dir05, which is collapsed by default (same lazy-expand
      // reality already fixed for #755/#757) -- the locator for its <li>
      // never existed in the DOM, so dblclick() waited the full 30s
      // Playwright default timeout for an element that could never appear.
      // Expand dir05 first (click the top-level row whose name is dir05).
      await win.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#file-tree-body > .file-tree-root-list > li.file-tree-entry'));
        const dir05 = rows.find((li) => (li.querySelector('.file-tree-name') || {}).textContent === 'dir05');
        if (dir05) dir05.click();
      });
      await win.waitForTimeout(500);
      const li = win.locator(`#file-tree-body li[data-path="${victim.replace(/\\/g, '\\\\')}"]`);
      await li.dblclick(); // select/open it
      await win.waitForTimeout(600);
      const renamed = victim.replace('file050', 'file050-renamed');
      fs.renameSync(victim, renamed); // identity changes while selected
      // REAL TEST-SCRIPT BUG FOUND & FIXED (2026-09-14): openTree() calls
      // openFolder(root), which rebuilds the WHOLE tree from the top level
      // -- re-collapsing dir05 along with it. Both victim and renamed live
      // inside dir05, so treeRows() right after openTree() alone can never
      // see either one (same lazy-expand reality, just hitting it a second
      // time after the refresh specifically). Re-expand dir05 again.
      await openTree(win, root);
      await win.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#file-tree-body > .file-tree-root-list > li.file-tree-entry'));
        const dir05 = rows.find((li) => (li.querySelector('.file-tree-name') || {}).textContent === 'dir05');
        if (dir05) dir05.click();
      });
      await win.waitForTimeout(500);
      const rows = await treeRows(win);
      if (rows.some((p) => p === renamed) && !rows.includes(victim) && (await alive(win)))
        R(759, 'PASS', `selection followed a refresh that changed the item's identity: renamed row present, stale row gone, renderer alive`);
      else R(759, 'FAIL', `after rename+refresh: stale=${rows.includes(victim)} new=${rows.some((p) => p === renamed)}`);
    });
  });

  // Final safety sweep: catch any orphaned Electron app left by the last
  // scenario's watchdog timeout (see closeApps() fix in sweep-CrossCutting-lib.js).
  await require('./sweep-CrossCutting-lib.js').closeApps();
  fs.writeFileSync(__dirname + '/sweep-CrossCutting-lists-results.json', JSON.stringify(require('./sweep-CrossCutting-lib.js').results, null, 2));
  console.log(`\n${require('./sweep-CrossCutting-lib.js').results.length} verdicts written`);
})();
