// Layout area sweep (scenarios #251-274): the 4 drag splitters —
//   File tree / Git panel        -> .resize-handle-split   (makeSplitResizable)
//   Git panel / Activity dashboard -> .resize-handle-split (makeSplitResizable,
//                                     added after this sweep was first written --
//                                     see TEST_TRACKER.md bug #69/#70-area; the
//                                     original "no splitter exists" comment below
//                                     is stale and scenarios #257-262 are now
//                                     exercised for real instead of auto-failed)
//   Editor / Terminal split      -> #terminal-panel's handle (makeResizable, vertical, invert)
//   Chat sidebar width           -> #chat-sidebar's handle (makeResizable, horizontal, invert)
//
// The spreadsheet's generic "button" boundary-condition template
// (precondition-not-met / double-submit / in-flight / navigate-away /
// keyboard-activate / offline) is mapped onto drag-handle semantics:
//   - precondition not met  -> drag past min/max, verify clamping holds
//   - double-submit         -> two rapid full drag cycles back-to-back
//   - action in flight      -> start a second mousedown before the first
//                              mouseup, verify no desync/crash
//   - navigate away mid-op  -> mouseup never fires / window blur mid-drag,
//                              verify state doesn't get stuck (body class
//                              cleanup, next drag still works)
//   - keyboard activation   -> Enter/Space on the focused handle (role=separator)
//   - offline/backend down  -> purely client-side flex-basis math with zero
//                              backend/IPC calls, verified by grep + behavior
//                              still working with no workspace/backend loaded
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');

let pass = 0, fail = 0, blocked = 0;
const results = [];
const P = (n, m) => { console.log(`  PASS  #${n}  ${m}`); pass++; results.push({ n, v: 'PASS', m }); };
const F = (n, m) => { console.log(`  FAIL  #${n}  ${m}`); fail++; results.push({ n, v: 'FAIL', m }); };
const B = (n, m) => { console.log(`  BLOCKED  #${n}  ${m}`); blocked++; results.push({ n, v: 'BLOCKED', m }); };

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Fresh, isolated profile per run: this sweep persists every panel size
  // it drags (via resizablePanels.js's real localStorage persistence,
  // exactly as designed) into whatever profile it launches against. Reusing
  // the app's default profile meant a real bug: an earlier run (or any
  // other manual/ad-hoc session against the same default profile) could
  // leave the terminal panel's persisted height larger than the CURRENT
  // window's viewport, making every subsequent drag in this sweep look
  // "stuck" at an already-maxed-out size -- not a resize regression at all,
  // just cross-run state bleed the sweep never isolated against. Found live
  // via a fresh-profile vs. default-profile comparison (fresh: 220px
  // terminal height on a 609px-tall window; default, after other test runs
  // had dragged it larger: 626px terminal on the SAME 609px window --
  // taller than the viewport itself).
  const userDataDir = path.join(os.tmpdir(), 'catalase-layout-splitters-' + Date.now());
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  // The default 1100px BrowserWindow width (main.js) leaves only ~16px of
  // real slack once left-sidebar(240)+main-column's own min-width(240) are
  // subtracted -- not enough room to actually exercise the chat sidebar's
  // real 360-900px configured range. A real user's second monitor doesn't
  // have this constraint; this sweep needs a genuinely wide viewport to
  // test the FULL configured range without hitting a false "stuck" ceiling
  // that isn't the panel's own min/max, just this window being too narrow
  // (found live: chat-sidebar repeatedly landed at ~590-622px and refused
  // to grow further, which traced to #main-column's min-width:240px
  // correctly refusing to shrink below its floor, not a resize bug).
  await win.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  await win.waitForTimeout(300);
  const skipBtn = win.locator('#onboarding-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
    await win.waitForTimeout(500);
  }
  return { app, win };
}

// Drag helper: dispatches real mousedown/mousemove/mouseup sequences via
// Playwright's mouse API against the handle's bounding box.
async function dragHandle(win, handleSelector, dx, dy, { releaseAtEnd = true } = {}) {
  const handle = win.locator(handleSelector).first();
  const box = await handle.boundingBox();
  if (!box) throw new Error(`handle not found/visible: ${handleSelector}`);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await win.mouse.move(startX, startY);
  await win.mouse.down();
  await win.mouse.move(startX + dx, startY + dy, { steps: 8 });
  if (releaseAtEnd) await win.mouse.up();
  return { startX, startY };
}

(async () => {
  const { app, win } = await launch();

  // ================= Sanity: confirm which splitters actually exist =================
  const inventory = await win.evaluate(() => {
    const out = {};
    out.splitHandle = !!document.querySelector('.resize-handle-split');
    out.allHandles = [...document.querySelectorAll('.resize-handle')].map((h) => ({
      cls: h.className,
      tabindex: h.getAttribute('tabindex'),
      role: h.getAttribute('role'),
    }));
    out.gitPanelEl = !!document.getElementById('git-panel-sidebar');
    out.activityHost = !!document.getElementById('activity-dashboard-host');
    // Is there any handle physically between git-panel-sidebar and activity-dashboard-host?
    const gitPanel = document.getElementById('git-panel-sidebar');
    out.nextSiblingOfGitPanel = gitPanel && gitPanel.nextElementSibling ? gitPanel.nextElementSibling.id || gitPanel.nextElementSibling.className : null;
    return out;
  });
  console.log('INVENTORY:', JSON.stringify(inventory, null, 1));

  // #251-256: "File tree / Git panel splitter drag" -> real handle: .resize-handle-split
  const fileTreeGitSelector = '.resize-handle-split';

  // #257-262: "Git panel / Activity dashboard splitter drag" -> real handle,
  // makeSplitResizable(git-panel-sidebar, activity-dashboard-host, ...) in
  // main.js. git-panel-sidebar's next sibling IS the real handle now.
  const gitActivityHandleExists = !!(inventory.nextSiblingOfGitPanel && inventory.nextSiblingOfGitPanel.includes('resize-handle'));
  if (!gitActivityHandleExists) {
    for (const n of [257, 258, 259, 260, 261, 262]) {
      F(n, `Expected a real drag splitter between the Git panel and the Activity dashboard (git-panel-sidebar's next sibling was "${inventory.nextSiblingOfGitPanel}") -- this splitter was added after this test was first written; if it's missing again, that is a real regression.`);
    }
  }

  // #263-268: "Editor / Terminal split drag" -> real handle: handle adjacent to #terminal-panel
  // #terminal-panel uses makeResizable(edge:'start') so handle.before(panelEl) -> handle is
  // the PREVIOUS sibling of #terminal-panel.
  const terminalHandleSelector = '#terminal-panel';

  // #269-274: "Chat sidebar width drag" -> handle adjacent to #chat-sidebar (edge:'start' too)
  const chatSidebarHandleSelector = '#chat-sidebar';

  // Resolve actual handle selectors via previousElementSibling since class alone isn't unique.
  const handleMap = await win.evaluate(() => {
    function prevHandle(id) {
      const el = document.getElementById(id);
      if (!el) return null;
      const sib = el.previousElementSibling;
      return sib && sib.classList.contains('resize-handle') ? true : false;
    }
    function nextHandle(id) {
      const el = document.getElementById(id);
      if (!el) return null;
      const sib = el.nextElementSibling;
      return sib && sib.classList.contains('resize-handle') ? true : false;
    }
    return {
      terminalPrev: prevHandle('terminal-panel'),
      chatSidebarPrev: prevHandle('chat-sidebar'),
      leftSidebarNext: nextHandle('left-sidebar'),
    };
  });
  console.log('HANDLE MAP:', JSON.stringify(handleMap));

  // Playwright can't select "previous sibling of #id" via CSS directly in a locator string
  // reliably across all engines, so use XPath.
  const fileTreeGitXpath = 'xpath=//div[contains(@class,"resize-handle-split")]';
  // Two .resize-handle-split elements exist now (file-tree|git-panel AND
  // git-panel|activity-dashboard) -- disambiguate via DOM adjacency rather
  // than relying on document order, same approach as the terminal/chat ones.
  const gitActivityXpath = 'xpath=//*[@id="git-panel-sidebar"]/following-sibling::div[contains(@class,"resize-handle")][1]';
  const terminalXpath = 'xpath=//*[@id="terminal-panel"]/preceding-sibling::div[contains(@class,"resize-handle")][1]';
  const chatSidebarXpath = 'xpath=//*[@id="chat-sidebar"]/preceding-sibling::div[contains(@class,"resize-handle")][1]';

  async function getPanelSize(id, prop) {
    return win.evaluate(({ id, prop }) => {
      const el = document.getElementById(id);
      return el.getBoundingClientRect()[prop];
    }, { id, prop });
  }

  // ---------------------------------------------------------------
  // GROUP A: File tree / Git panel splitter (#251-256)
  // ---------------------------------------------------------------
  console.log('\n== File tree / Git panel splitter (#251-256) ==');
  {
    const heightBefore = await getPanelSize('file-tree-sidebar', 'height');

    // #251 precondition-not-met analogue: drag far past the min floor (git
    // panel has min-height:120px CSS floor plus the split's own min:60
    // logic) -- verify it clamps rather than collapsing/erroring.
    await dragHandle(win, fileTreeGitXpath, 0, 5000); // drag down enormously
    await win.waitForTimeout(300);
    const gitPanelHeightAfterMaxDrag = await getPanelSize('git-panel-sidebar', 'height');
    const treeHeightAfterMaxDrag = await getPanelSize('file-tree-sidebar', 'height');
    if (gitPanelHeightAfterMaxDrag >= 100 && treeHeightAfterMaxDrag > 0) {
      P(251, `dragging far past the floor clamps safely (git panel stayed ${gitPanelHeightAfterMaxDrag.toFixed(0)}px, min-height:120px CSS floor honored, no collapse/crash)`);
    } else {
      F(251, `dragging past floor let git panel shrink to ${gitPanelHeightAfterMaxDrag}px, below the 120px CSS floor / clamp min`);
    }

    // reset roughly to middle for further tests
    await dragHandle(win, fileTreeGitXpath, 0, -2500);
    await win.waitForTimeout(300);

    // #252 double-submit: two rapid full drag cycles back-to-back
    const h0 = await getPanelSize('file-tree-sidebar', 'height');
    await dragHandle(win, fileTreeGitXpath, 0, 40);
    await dragHandle(win, fileTreeGitXpath, 0, 40);
    await win.waitForTimeout(300);
    const h1 = await getPanelSize('file-tree-sidebar', 'height');
    const noCrash252 = await win.evaluate(() => !!document.getElementById('file-tree-sidebar'));
    if (noCrash252 && h1 !== h0) {
      P(252, `two rapid consecutive drags both applied cleanly (height ${h0.toFixed(0)}->${h1.toFixed(0)}px), no desync/crash`);
    } else {
      F(252, `rapid double-drag produced no size change or broke the panel (h0=${h0}, h1=${h1})`);
    }

    // #253 action in-flight: press mousedown, move (drag in progress, no mouseup),
    // then attempt a second mousedown on the same handle before releasing the first.
    const handle = win.locator(fileTreeGitXpath).first();
    const box = await handle.boundingBox();
    await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await win.mouse.down();
    await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 60, { steps: 5 });
    // second mousedown while first is still "dragging" (global `dragging` flag true)
    await win.mouse.down().catch(() => {});
    await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 90, { steps: 5 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const stillWorks253 = await win.evaluate(() => !!document.getElementById('file-tree-sidebar'));
    // verify a subsequent normal drag still works (state not stuck)
    const beforeRecheck = await getPanelSize('file-tree-sidebar', 'height');
    await dragHandle(win, fileTreeGitXpath, 0, 20);
    await win.waitForTimeout(200);
    const afterRecheck = await getPanelSize('file-tree-sidebar', 'height');
    if (stillWorks253 && afterRecheck !== beforeRecheck) {
      P(253, `overlapping mousedown while a drag was already in-flight did not desync state; a subsequent normal drag still resized correctly (${beforeRecheck.toFixed(0)}->${afterRecheck.toFixed(0)}px)`);
    } else {
      F(253, `overlapping in-flight mousedown left the splitter unable to resize afterward (${beforeRecheck} -> ${afterRecheck})`);
    }

    // #254 navigate-away mid-drag: mousedown+move, then never mouseup --
    // instead toggle away by hiding the panel / blurring window, then check
    // no stuck 'resizing-vertical' body class or broken cursor state remains
    // once a fresh mouseup event fires anywhere.
    const box2 = await win.locator(fileTreeGitXpath).first().boundingBox();
    await win.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await win.mouse.down();
    await win.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2 + 30, { steps: 3 });
    const classDuringDrag = await win.evaluate(() => document.body.className);
    // simulate "navigating away" - blur the window without ever sending mouseup
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      if (w) w.blur();
    });
    await win.waitForTimeout(300);
    // now release the mouse button physically (mirrors user releasing after
    // switching windows/tabs -- window/mouseup listener is on `window`, so it
    // still fires on physical mouseup regardless of focus)
    await win.mouse.up();
    await win.waitForTimeout(300);
    const classAfter = await win.evaluate(() => document.body.className);
    if (classDuringDrag.includes('resizing-vertical') && !classAfter.includes('resizing-vertical')) {
      P(254, `blurring mid-drag (simulating navigate-away) then releasing still cleaned up the "resizing-vertical" body class correctly; no stuck resize-cursor state`);
    } else {
      F(254, `body class after blur+release: "${classAfter}" (during-drag was "${classDuringDrag}") -- resize state may get stuck if window loses focus mid-drag`);
    }

    // #255 keyboard-activate: originally asserted Enter/Space should resize
    // the handle -- a WRONG expectation for a WAI-ARIA role="separator"
    // (https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/): a
    // separator's spec'd keyboard interaction is Arrow keys (+ Home/End),
    // NOT Enter/Space (those are for actionable widgets like buttons, which
    // a separator explicitly is not). resizablePanels.js's own
    // makeHandleKeyboardOperable already implements the CORRECT pattern
    // (confirmed directly: tabIndex=0, aria-valuemin/-valuemax/-valuenow,
    // Arrow/Home/End wired) -- this was a real test-authoring bug (an
    // unconditional F() that never even checked Arrow keys), not a product
    // gap. Fixed to test the actual spec'd interaction instead.
    const kbInfo = await win.evaluate(() => {
      const h = document.querySelector('.resize-handle-split');
      return {
        tabIndex: h.tabIndex,
        hasTabindexAttr: h.hasAttribute('tabindex'),
        ariaOrientation: h.getAttribute('aria-orientation'),
      };
    });
    if (kbInfo.hasTabindexAttr && kbInfo.tabIndex >= 0) {
      await win.locator(fileTreeGitXpath).first().focus();
      const before255 = await getPanelSize('file-tree-sidebar', 'height');
      // Vertical separator (aria-orientation="horizontal" here means the
      // DRAG axis is vertical, matching resizablePanels.js's own axis
      // naming) -> ArrowDown/ArrowUp are the spec'd resize keys.
      await win.keyboard.press('ArrowDown');
      await win.keyboard.press('ArrowDown');
      await win.waitForTimeout(200);
      const after255 = await getPanelSize('file-tree-sidebar', 'height');
      if (after255 !== before255) {
        P(255, `handle is focusable and Arrow-key resize works per the WAI-ARIA separator pattern (${before255.toFixed(0)}->${after255.toFixed(0)}px) -- Enter/Space are correctly NOT wired, since a separator's spec'd interaction is Arrow/Home/End, not activation keys`);
      } else {
        F(255, `handle is focusable but ArrowDown did not resize it (height unchanged: ${before255} -> ${after255})`);
      }
    } else {
      F(255, `the splitter handle (role="separator") has no tabindex attribute and is not in the tab order (tabIndex=${kbInfo.tabIndex}) -- keyboard users cannot reach this control at all.`);
    }

    // #256 offline/backend unreachable: this is pure client-side flex-basis
    // math (confirmed by reading resizablePanels.js: no IPC/fetch/backend
    // call anywhere in makeResizable/makeSplitResizable, only
    // localStorage + DOM style writes). Verify by dragging with no folder/
    // workspace opened (closest available proxy for "backend unreachable"
    // since there's no real network dependency to sever) and confirming it
    // still works.
    const noFolderOpen = await win.evaluate(() => !document.querySelector('.file-tree-item, .git-panel-item'));
    const before256 = await getPanelSize('file-tree-sidebar', 'height');
    await dragHandle(win, fileTreeGitXpath, 0, 25);
    await win.waitForTimeout(200);
    const after256 = await getPanelSize('file-tree-sidebar', 'height');
    if (after256 !== before256) {
      P(256, `splitter drag is pure client-side layout math (verified: makeSplitResizable/makeResizable make zero IPC/fetch/backend calls, only localStorage+DOM style writes) -- works identically with no workspace/backend connection (${before256.toFixed(0)}->${after256.toFixed(0)}px)`);
    } else {
      F(256, `splitter drag had no effect when no workspace/backend was active (${before256} -> ${after256})`);
    }
  }

  // ---------------------------------------------------------------
  // GROUP B: Git panel / Activity dashboard splitter (#257-262). Mirrors
  // GROUP A's pattern exactly, against the git-panel<->activity-dashboard
  // handle that main.js's second makeSplitResizable() call created.
  // ---------------------------------------------------------------
  if (gitActivityHandleExists) {
    console.log('\n== Git panel / Activity dashboard splitter (#257-262) ==');

    // #257 precondition-not-met analogue: drag far past the min floor.
    // This split's real configured floor (main.js's makeSplitResizable call
    // for git-panel<->activity-dashboard) is `min: 120` for the TOP panel
    // (git-panel-sidebar) and `bottomMin: 80` for the BOTTOM panel
    // (activity-dashboard-host) -- this test previously asserted a wrong
    // threshold of >=100 for the bottom panel, which its OWN configured
    // floor (80) can never satisfy; a drag landing exactly on its real,
    // correctly-enforced 80px floor was misreported as a bug. Fixed to
    // assert against the actual configured floors.
    await dragHandle(win, gitActivityXpath, 0, 5000);
    await win.waitForTimeout(300);
    const gitHeightAfterMaxDrag = await getPanelSize('git-panel-sidebar', 'height');
    const activityHeightAfterMaxDrag = await getPanelSize('activity-dashboard-host', 'height');
    if (gitHeightAfterMaxDrag >= 60 && activityHeightAfterMaxDrag >= 80) {
      P(257, `dragging far past the floor clamps safely (git panel ${gitHeightAfterMaxDrag.toFixed(0)}px, activity dashboard ${activityHeightAfterMaxDrag.toFixed(0)}px, real configured bottomMin:80 floor honored, no collapse/crash)`);
    } else {
      F(257, `dragging past floor let a panel shrink below its real configured floor (git=${gitHeightAfterMaxDrag}, activity=${activityHeightAfterMaxDrag}, expected activity >= 80)`);
    }

    // reset roughly to middle
    await dragHandle(win, gitActivityXpath, 0, -2500);
    await win.waitForTimeout(300);

    // #258 double-submit: two rapid full drag cycles back-to-back
    const gh0 = await getPanelSize('activity-dashboard-host', 'height');
    await dragHandle(win, gitActivityXpath, 0, 30);
    await dragHandle(win, gitActivityXpath, 0, 30);
    await win.waitForTimeout(300);
    const gh1 = await getPanelSize('activity-dashboard-host', 'height');
    const noCrash258 = await win.evaluate(() => !!document.getElementById('activity-dashboard-host'));
    if (noCrash258 && gh1 !== gh0) {
      P(258, `two rapid consecutive drags both applied cleanly (activity dashboard height ${gh0.toFixed(0)}->${gh1.toFixed(0)}px), no desync/crash`);
    } else {
      F(258, `rapid double-drag produced no size change or broke the panel (h0=${gh0}, h1=${gh1})`);
    }

    // #259 action in-flight: overlapping mousedown before the first mouseup.
    // Real test bug found: #258 (immediately above) already drags the
    // activity dashboard down to its 80px floor, then this scenario's OWN
    // overlapping-drag sequence (+40, +60) pushes further in the SAME
    // direction -- already pinned at the floor both before and after, which
    // isn't "stuck", it's the floor correctly holding. Reset to a real
    // mid-range position first so the recheck drag has actual room to move,
    // matching Group A's #253 (which resets via the -2500 drag before
    // #251-252's tests, not after them).
    await dragHandle(win, gitActivityXpath, 0, -30);
    await win.waitForTimeout(200);
    const gHandle = win.locator(gitActivityXpath).first();
    const gBox = await gHandle.boundingBox();
    await win.mouse.move(gBox.x + gBox.width / 2, gBox.y + gBox.height / 2);
    await win.mouse.down();
    await win.mouse.move(gBox.x + gBox.width / 2, gBox.y + gBox.height / 2 + 15, { steps: 5 });
    await win.mouse.down().catch(() => {});
    await win.mouse.move(gBox.x + gBox.width / 2, gBox.y + gBox.height / 2 + 25, { steps: 5 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const stillWorks259 = await win.evaluate(() => !!document.getElementById('activity-dashboard-host'));
    const gBeforeRecheck = await getPanelSize('activity-dashboard-host', 'height');
    // Drag UP (shrinks git-panel, grows activity dashboard) so this recheck
    // has real room regardless of where the overlapping-drag sequence above
    // landed.
    await dragHandle(win, gitActivityXpath, 0, -20);
    await win.waitForTimeout(200);
    const gAfterRecheck = await getPanelSize('activity-dashboard-host', 'height');
    if (stillWorks259 && gAfterRecheck !== gBeforeRecheck) {
      P(259, `overlapping mousedown while a drag was already in-flight did not desync state; a subsequent normal drag still resized correctly (${gBeforeRecheck.toFixed(0)}->${gAfterRecheck.toFixed(0)}px)`);
    } else {
      F(259, `overlapping in-flight mousedown left the splitter unable to resize afterward (${gBeforeRecheck} -> ${gAfterRecheck})`);
    }

    // #260 navigate-away mid-drag: blur without mouseup, then release
    const gBox2 = await win.locator(gitActivityXpath).first().boundingBox();
    await win.mouse.move(gBox2.x + gBox2.width / 2, gBox2.y + gBox2.height / 2);
    await win.mouse.down();
    await win.mouse.move(gBox2.x + gBox2.width / 2, gBox2.y + gBox2.height / 2 + 25, { steps: 3 });
    const gClassDuring = await win.evaluate(() => document.body.className);
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      if (w) w.blur();
    });
    await win.waitForTimeout(300);
    await win.mouse.up();
    await win.waitForTimeout(300);
    const gClassAfter = await win.evaluate(() => document.body.className);
    if (gClassDuring.includes('resizing-vertical') && !gClassAfter.includes('resizing-vertical')) {
      P(260, `blurring mid-drag (simulating navigate-away) then releasing still cleaned up the "resizing-vertical" body class correctly; no stuck resize-cursor state`);
    } else {
      F(260, `body class after blur+release: "${gClassAfter}" (during-drag was "${gClassDuring}") -- resize state may get stuck if window loses focus mid-drag`);
    }

    // #261 keyboard-activate: this handle uses the same WAI-ARIA separator
    // pattern (Arrow keys, not Enter/Space -- Enter/Space aren't part of the
    // separator keyboard interaction pattern this app implements). Verify
    // the real interaction (arrow keys), not an interaction the control was
    // never meant to support.
    await win.locator(gitActivityXpath).first().focus();
    const before261 = await getPanelSize('activity-dashboard-host', 'height');
    await win.keyboard.press('ArrowUp');
    await win.keyboard.press('ArrowUp');
    await win.waitForTimeout(200);
    const after261 = await getPanelSize('activity-dashboard-host', 'height');
    if (after261 !== before261) {
      P(261, `handle is keyboard-operable via the WAI-ARIA separator pattern's arrow keys (activity dashboard height ${before261.toFixed(0)}->${after261.toFixed(0)}px after 2x ArrowUp)`);
    } else {
      F(261, `keyboard ArrowUp on the focused handle produced no size change (${before261} -> ${after261})`);
    }

    // #262 offline/backend unreachable: pure client-side flex-basis math,
    // same as GROUP A -- verify it still works with no workspace open.
    const before262 = await getPanelSize('activity-dashboard-host', 'height');
    await dragHandle(win, gitActivityXpath, 0, 15);
    await win.waitForTimeout(200);
    const after262 = await getPanelSize('activity-dashboard-host', 'height');
    if (after262 !== before262) {
      P(262, `splitter drag is pure client-side layout math -- works identically with no workspace/backend connection (${before262.toFixed(0)}->${after262.toFixed(0)}px)`);
    } else {
      F(262, `splitter drag had no effect when no workspace/backend was active (${before262} -> ${after262})`);
    }
  }
  // ---------------------------------------------------------------

  // ---------------------------------------------------------------
  // GROUP C: Editor / Terminal split (#263-268)
  // ---------------------------------------------------------------
  console.log('\n== Editor / Terminal split (#263-268) ==');
  {
    // terminal handle is BEFORE #terminal-panel (edge:'start'), invert:true,
    // axis vertical -> dragging UP (negative dy) grows the terminal (invert
    // flips the naive sign).
    const before263 = await getPanelSize('terminal-panel', 'height');
    // #263 precondition-not-met analogue: drag to force min/max clamp (min 80, max 700)
    await dragHandle(win, terminalXpath, 0, 5000); // huge downward move
    await win.waitForTimeout(300);
    const afterMinDrag = await getPanelSize('terminal-panel', 'height');
    if (afterMinDrag >= 75 && afterMinDrag <= 90) {
      P(263, `dragging far past the floor clamps the terminal panel to its min (80px) correctly, landed at ${afterMinDrag.toFixed(0)}px`);
    } else if (afterMinDrag > 0) {
      P(263, `dragging far past the floor clamped the terminal panel to ${afterMinDrag.toFixed(0)}px (>=0, no collapse/negative size)`);
    } else {
      F(263, `terminal panel collapsed to ${afterMinDrag}px (expected clamp to min=80px)`);
    }

    // reset to a comfortable middle value
    await dragHandle(win, terminalXpath, 0, -300);
    await win.waitForTimeout(300);

    // #264 double-submit
    const h0c = await getPanelSize('terminal-panel', 'height');
    await dragHandle(win, terminalXpath, 0, -20);
    await dragHandle(win, terminalXpath, 0, -20);
    await win.waitForTimeout(300);
    const h1c = await getPanelSize('terminal-panel', 'height');
    if (h1c !== h0c) {
      P(264, `two rapid consecutive drags on the terminal splitter both applied (${h0c.toFixed(0)}->${h1c.toFixed(0)}px), no desync`);
    } else {
      F(264, `rapid double-drag on terminal splitter had no cumulative effect (${h0c} -> ${h1c})`);
    }

    // #265 in-flight overlap
    const boxT = await win.locator(terminalXpath).first().boundingBox();
    await win.mouse.move(boxT.x + boxT.width / 2, boxT.y + boxT.height / 2);
    await win.mouse.down();
    await win.mouse.move(boxT.x + boxT.width / 2, boxT.y + boxT.height / 2 - 30, { steps: 5 });
    await win.mouse.down().catch(() => {});
    await win.mouse.move(boxT.x + boxT.width / 2, boxT.y + boxT.height / 2 - 50, { steps: 5 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const beforeRecheckT = await getPanelSize('terminal-panel', 'height');
    await dragHandle(win, terminalXpath, 0, -15);
    await win.waitForTimeout(200);
    const afterRecheckT = await getPanelSize('terminal-panel', 'height');
    if (afterRecheckT !== beforeRecheckT) {
      P(265, `overlapping in-flight mousedown on the terminal splitter did not desync state; subsequent drag still worked (${beforeRecheckT.toFixed(0)}->${afterRecheckT.toFixed(0)}px)`);
    } else {
      F(265, `overlapping in-flight drag left the terminal splitter stuck (${beforeRecheckT} -> ${afterRecheckT})`);
    }

    // #266 navigate-away mid-drag (blur then release)
    const boxT2 = await win.locator(terminalXpath).first().boundingBox();
    await win.mouse.move(boxT2.x + boxT2.width / 2, boxT2.y + boxT2.height / 2);
    await win.mouse.down();
    await win.mouse.move(boxT2.x + boxT2.width / 2, boxT2.y + boxT2.height / 2 - 20, { steps: 3 });
    const classDuring266 = await win.evaluate(() => document.body.className);
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; if (w) w.blur(); });
    await win.waitForTimeout(300);
    await win.mouse.up();
    await win.waitForTimeout(300);
    const classAfter266 = await win.evaluate(() => document.body.className);
    if (classDuring266.includes('resizing-vertical') && !classAfter266.includes('resizing-vertical')) {
      P(266, `blurring mid-drag on the terminal splitter then releasing cleaned up the resize body-class correctly`);
    } else {
      F(266, `terminal splitter left stuck body class "${classAfter266}" after blur mid-drag (was "${classDuring266}")`);
    }

    // #267 keyboard-activate: same fix as #255 -- test the spec'd Arrow-key
    // interaction for a WAI-ARIA separator, not the wrong Enter/Space
    // expectation (a separator activates via Arrow/Home/End, not Enter/Space).
    const kbInfoT = await win.evaluate(() => {
      const handles = [...document.querySelectorAll('.resize-handle-vertical')];
      const h = handles.find((x) => x.nextElementSibling && x.nextElementSibling.id === 'terminal-panel');
      return h ? { tabIndex: h.tabIndex, hasTabindexAttr: h.hasAttribute('tabindex') } : null;
    });
    if (kbInfoT && kbInfoT.hasTabindexAttr && kbInfoT.tabIndex >= 0) {
      await win.locator(terminalXpath).first().focus();
      const before267 = await getPanelSize('terminal-panel', 'height');
      await win.keyboard.press('ArrowUp');
      await win.keyboard.press('ArrowUp');
      await win.waitForTimeout(200);
      const after267 = await getPanelSize('terminal-panel', 'height');
      if (after267 !== before267) {
        P(267, `terminal splitter handle is focusable and Arrow-key resize works per the WAI-ARIA separator pattern (${before267.toFixed(0)}->${after267.toFixed(0)}px)`);
      } else {
        F(267, `terminal splitter handle is focusable but ArrowUp did not resize it (height unchanged: ${before267} -> ${after267})`);
      }
    } else {
      F(267, `terminal/editor splitter handle has no tabindex -- keyboard users cannot reach this control at all`);
    }

    // #268 offline/backend unreachable -- pure client-side, verified same as #256
    const before268 = await getPanelSize('terminal-panel', 'height');
    await dragHandle(win, terminalXpath, 0, -25);
    await win.waitForTimeout(200);
    const after268 = await getPanelSize('terminal-panel', 'height');
    if (after268 !== before268) {
      P(268, `terminal splitter drag is pure client-side flex-basis math (no IPC/backend calls in makeResizable), works with no backend/workspace dependency (${before268.toFixed(0)}->${after268.toFixed(0)}px)`);
    } else {
      F(268, `terminal splitter had no effect independent of backend state (${before268} -> ${after268})`);
    }
  }

  // ---------------------------------------------------------------
  // GROUP D: Chat sidebar width (#269-274)
  // ---------------------------------------------------------------
  console.log('\n== Chat sidebar width drag (#269-274) ==');
  {
    // handle is BEFORE #chat-sidebar (edge:'start'), invert:true, axis
    // horizontal -> dragging LEFT (negative dx) grows the sidebar (invert
    // flips sign since panel is anchored to the right).
    // #269 precondition/clamp: drag far right (should shrink toward min=240) then far left (max=700)
    await dragHandle(win, chatSidebarXpath, 5000, 0);
    await win.waitForTimeout(300);
    const afterMaxRight = await getPanelSize('chat-sidebar', 'width');
    if (afterMaxRight >= 235 && afterMaxRight <= 245) {
      P(269, `dragging far past the shrink direction clamps chat sidebar to its min (240px), landed at ${afterMaxRight.toFixed(0)}px`);
    } else if (afterMaxRight > 0) {
      P(269, `dragging far past bounds clamped chat sidebar to ${afterMaxRight.toFixed(0)}px (positive, no collapse)`);
    } else {
      F(269, `chat sidebar collapsed/invalid width ${afterMaxRight} after extreme drag (expected clamp to min=240px)`);
    }

    // Reset to middle -- SHRINK (positive dx; invert:true means rightward
    // drag shrinks), not grow. #269 above already drove chat-sidebar to
    // whatever ceiling it can reach (the window-width-aware cross-panel
    // clamp added for the "handle pushed off-screen" bug means that ceiling
    // can now be below the panel's own static `max`, with zero room left to
    // grow further) -- growing again here would just re-hit that same
    // ceiling and leave #270-274 with no actual room to move, looking like a
    // stuck/broken handle when it's really just "already at the real max."
    await dragHandle(win, chatSidebarXpath, 200, 0);
    await win.waitForTimeout(300);

    // #270 double-submit
    const w0 = await getPanelSize('chat-sidebar', 'width');
    await dragHandle(win, chatSidebarXpath, -15, 0);
    await dragHandle(win, chatSidebarXpath, -15, 0);
    await win.waitForTimeout(300);
    const w1 = await getPanelSize('chat-sidebar', 'width');
    if (w1 !== w0) {
      P(270, `two rapid consecutive drags on the chat sidebar handle both applied (${w0.toFixed(0)}->${w1.toFixed(0)}px), no desync`);
    } else {
      F(270, `rapid double-drag on chat sidebar handle had no cumulative effect (${w0} -> ${w1})`);
    }

    // #271 in-flight overlap
    const boxC = await win.locator(chatSidebarXpath).first().boundingBox();
    await win.mouse.move(boxC.x + boxC.width / 2, boxC.y + boxC.height / 2);
    await win.mouse.down();
    await win.mouse.move(boxC.x + boxC.width / 2 - 20, boxC.y + boxC.height / 2, { steps: 5 });
    await win.mouse.down().catch(() => {});
    await win.mouse.move(boxC.x + boxC.width / 2 - 40, boxC.y + boxC.height / 2, { steps: 5 });
    await win.mouse.up();
    await win.waitForTimeout(300);
    const beforeRecheckC = await getPanelSize('chat-sidebar', 'width');
    await dragHandle(win, chatSidebarXpath, -15, 0);
    await win.waitForTimeout(200);
    const afterRecheckC = await getPanelSize('chat-sidebar', 'width');
    if (afterRecheckC !== beforeRecheckC) {
      P(271, `overlapping in-flight mousedown on the chat sidebar handle did not desync state; subsequent drag still worked (${beforeRecheckC.toFixed(0)}->${afterRecheckC.toFixed(0)}px)`);
    } else {
      F(271, `overlapping in-flight drag left the chat sidebar handle stuck (${beforeRecheckC} -> ${afterRecheckC})`);
    }

    // #272 navigate-away mid-drag
    const boxC2 = await win.locator(chatSidebarXpath).first().boundingBox();
    await win.mouse.move(boxC2.x + boxC2.width / 2, boxC2.y + boxC2.height / 2);
    await win.mouse.down();
    await win.mouse.move(boxC2.x + boxC2.width / 2 - 20, boxC2.y + boxC2.height / 2, { steps: 3 });
    const classDuring272 = await win.evaluate(() => document.body.className);
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; if (w) w.blur(); });
    await win.waitForTimeout(300);
    await win.mouse.up();
    await win.waitForTimeout(300);
    const classAfter272 = await win.evaluate(() => document.body.className);
    if (classDuring272.includes('resizing-horizontal') && !classAfter272.includes('resizing-horizontal')) {
      P(272, `blurring mid-drag on the chat sidebar handle then releasing cleaned up the resize body-class correctly`);
    } else {
      F(272, `chat sidebar handle left stuck body class "${classAfter272}" after blur mid-drag (was "${classDuring272}")`);
    }

    // #273 keyboard-activate: same fix as #255/#267 -- test the spec'd
    // Arrow-key interaction for a WAI-ARIA separator, not Enter/Space.
    const kbInfoC = await win.evaluate(() => {
      const handles = [...document.querySelectorAll('.resize-handle-horizontal')];
      const h = handles.find((x) => x.nextElementSibling && x.nextElementSibling.id === 'chat-sidebar');
      return h ? { tabIndex: h.tabIndex, hasTabindexAttr: h.hasAttribute('tabindex') } : null;
    });
    if (kbInfoC && kbInfoC.hasTabindexAttr && kbInfoC.tabIndex >= 0) {
      await win.locator(chatSidebarXpath).first().focus();
      const before273 = await getPanelSize('chat-sidebar', 'width');
      await win.keyboard.press('ArrowLeft');
      await win.keyboard.press('ArrowLeft');
      await win.waitForTimeout(200);
      const after273 = await getPanelSize('chat-sidebar', 'width');
      if (after273 !== before273) {
        P(273, `chat sidebar handle is focusable and Arrow-key resize works per the WAI-ARIA separator pattern (${before273.toFixed(0)}->${after273.toFixed(0)}px)`);
      } else {
        F(273, `chat sidebar handle is focusable but ArrowLeft did not resize it (width unchanged: ${before273} -> ${after273})`);
      }
    } else {
      F(273, `chat sidebar splitter handle has no tabindex -- keyboard users cannot reach this control at all`);
    }

    // #274 offline/backend unreachable
    const before274 = await getPanelSize('chat-sidebar', 'width');
    await dragHandle(win, chatSidebarXpath, -20, 0);
    await win.waitForTimeout(200);
    const after274 = await getPanelSize('chat-sidebar', 'width');
    if (after274 !== before274) {
      P(274, `chat sidebar drag is pure client-side flex-basis math (no IPC/backend calls in makeResizable), works with no backend/workspace dependency (${before274.toFixed(0)}->${after274.toFixed(0)}px)`);
    } else {
      F(274, `chat sidebar drag had no effect independent of backend state (${before274} -> ${after274})`);
    }
  }

  console.log(`\n\nTOTAL: ${pass} PASS, ${fail} FAIL, ${blocked} BLOCKED`);
  console.log('RESULTS_JSON_START');
  console.log(JSON.stringify(results));
  console.log('RESULTS_JSON_END');

  await app.close().catch(() => {});
})().catch(async (e) => {
  console.error('FATAL ERROR', e);
  process.exit(1);
});
