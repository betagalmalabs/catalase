// Real drag-and-drop panel reordering (user request: grab any of the 3
// top-level panels -- Explorer/left-sidebar, Chat/chat-sidebar, Editor/
// main-column -- and drop it in a different left-to-right position, not
// just the old binary "Move chat" left/right swap). Verifies panelOrder.js
// end-to-end: real drags, persistence across a relaunch, the repurposed
// "Move chat" shortcut still working, and main-column's own conditional
// resize handle appearing/disappearing correctly as it enters/leaves the
// middle slot.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execSync } = require('node:child_process');

// SIGKILL on the main Electron process alone does NOT clean up its child
// renderer/GPU/utility processes on Windows (unlike a graceful app.close(),
// which tears down the whole family) -- a hard-kill test that doesn't also
// reap the orphaned children leaks processes into the next test run. Uses
// Windows' own process-tree-aware taskkill rather than tracking child PIDs
// ourselves.
function killElectronTree(pid) {
  try {
    execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
  } catch {
    // Already dead / no children -- not an error.
  }
}

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch(userDataDir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js'), `--user-data-dir=${userDataDir}`],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1400, height: 800 }).catch(() => {});
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  return { app, win };
}

async function getOrders(win) {
  return win.evaluate(() => ({
    left: getComputedStyle(document.getElementById('left-sidebar')).order,
    chat: getComputedStyle(document.getElementById('chat-sidebar')).order,
    main: getComputedStyle(document.getElementById('main-column')).order,
  }));
}

async function dragGripTo(win, gripSelector, targetX) {
  const grip = win.locator(gripSelector);
  const box = await grip.boundingBox();
  await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await win.mouse.down();
  await win.mouse.move(targetX, box.y + box.height / 2, { steps: 12 });
  await win.waitForTimeout(150);
  await win.mouse.up();
  await win.waitForTimeout(400);
}

(async () => {
  const userDataDir = path.join(os.tmpdir(), 'catalase-panel-reorder-' + Date.now());

  try {
    const { app, win } = await launch(userDataDir);

    // ---- 1. Default order is correct ----
    const defaultOrders = await getOrders(win);
    if (defaultOrders.left === '0' && defaultOrders.chat === '10' && defaultOrders.main === '20') {
      P(`default panel order is left-sidebar, chat-sidebar, main-column (orders: ${JSON.stringify(defaultOrders)})`);
    } else {
      F(`unexpected default order: ${JSON.stringify(defaultOrders)}`);
    }

    // ---- 2. Real drag: grab left-sidebar's grip, drop it at the far right ----
    const winWidth = await win.evaluate(() => window.innerWidth);
    await dragGripTo(win, '#left-sidebar .panel-drag-grip', winWidth - 30);
    const afterDrag1 = await getOrders(win);
    if (Number(afterDrag1.left) > Number(afterDrag1.chat) && Number(afterDrag1.left) > Number(afterDrag1.main)) {
      P(`dragging left-sidebar's grip to the far right made it the LAST panel (orders: ${JSON.stringify(afterDrag1)})`);
    } else {
      F(`expected left-sidebar to become the last panel after dragging right, got: ${JSON.stringify(afterDrag1)}`);
    }

    // ---- 3. Persisted order survives a relaunch against the same profile ----
    await app.close();
    const relaunch = await launch(userDataDir);
    const afterRelaunch = await getOrders(relaunch.win);
    if (JSON.stringify(afterRelaunch) === JSON.stringify(afterDrag1)) {
      P(`reordered panel layout persisted across a relaunch (${JSON.stringify(afterRelaunch)})`);
    } else {
      F(`expected persisted order ${JSON.stringify(afterDrag1)} after relaunch, got ${JSON.stringify(afterRelaunch)}`);
    }
    await relaunch.app.close();
  } catch (e) {
    F(`unexpected error in drag/persistence phase: ${e.message}`);
  }

  // ---- B8: real durability against a fast/hard quit, the exact reported
  // scenario -- a drag immediately followed by a hard process kill (no
  // graceful app.close(), no artificial wait). Before the fix, panel order
  // was localStorage-only; Chromium's LevelDB storage backend does not
  // guarantee a setItem() write is fsync'd to disk the instant the call
  // returns, so a write made milliseconds before teardown could plausibly
  // never reach disk. Now routed through preferencesStore.js (fs.writeFileSync
  // in the MAIN process, immune to renderer teardown timing) -- this test
  // reads catalase-preferences.json directly off disk AFTER the hard kill,
  // the most direct possible proof, rather than trusting a subsequent
  // relaunch (which could theoretically apply its own fallback default and
  // mask a real loss).
  try {
    const b8Dir = path.join(os.tmpdir(), 'catalase-panel-reorder-b8-' + Date.now());
    const { app, win } = await launch(b8Dir);
    const grip = win.locator('#left-sidebar .panel-drag-grip');
    const box = await grip.boundingBox();
    const winWidth = await win.evaluate(() => window.innerWidth);
    await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await win.mouse.down();
    await win.mouse.move(winWidth - 30, box.y + box.height / 2, { steps: 10 });
    await win.mouse.up();
    const orderAfterDrag = await getOrders(win);

    // No wait at all -- kill the instant the drag's mouseup handler returns.
    const pid = app.process().pid;
    killElectronTree(pid);
    await new Promise((resolve) => setTimeout(resolve, 1500)); // let the OS finish tearing down the killed process's file handles

    const prefsPath = path.join(b8Dir, 'catalase-preferences.json');
    if (!fs.existsSync(prefsPath)) {
      F('B8: catalase-preferences.json does not exist on disk after a drag + immediate hard kill');
    } else {
      const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
      const persistedOrder = prefs?.ui?.panelOrder;
      // left-sidebar was dragged to the far right -- confirm it's LAST in
      // the persisted array (the array is the source of truth pre-scaling,
      // not the computed CSS order values getOrders() reads live).
      if (Array.isArray(persistedOrder) && persistedOrder[persistedOrder.length - 1] === 'left-sidebar') {
        P(`B8 fix confirmed: panel order survived a drag + IMMEDIATE hard SIGKILL (no graceful quit, no artificial wait) -- persisted order on disk: ${JSON.stringify(persistedOrder)}, matching the live drag result ${JSON.stringify(orderAfterDrag)}`);
      } else {
        F(`B8: expected left-sidebar last in the persisted order after the hard-killed drag, got: ${JSON.stringify(persistedOrder)}`);
      }
    }
  } catch (e) {
    F(`unexpected error in B8 hard-kill durability phase: ${e.message}`);
  }

  // ---- 4. Fresh profile: "Move chat" one-click shortcut still works ----
  try {
    const freshDir = path.join(os.tmpdir(), 'catalase-panel-reorder-move-' + Date.now());
    const { app, win } = await launch(freshDir);
    const before = await getOrders(win);
    await win.click('#chat-position-toggle');
    await win.waitForTimeout(300);
    const after = await getOrders(win);
    if (after.chat !== before.chat) {
      P(`the repurposed "Move chat" one-click shortcut still swaps chat's position (chat order ${before.chat}->${after.chat})`);
    } else {
      F(`"Move chat" button had no effect on chat-sidebar's order (stayed at ${before.chat})`);
    }
    await app.close();
  } catch (e) {
    F(`unexpected error in Move-chat regression phase: ${e.message}`);
  }

  // ---- 5. main-column's own resize handle: present at an edge, absent in
  // the middle, and reappears correctly when dragged back to an edge ----
  try {
    const midDir = path.join(os.tmpdir(), 'catalase-panel-reorder-mid-' + Date.now());
    const { app, win } = await launch(midDir);

    const handleCountAtEdge = await win.evaluate(() => document.querySelectorAll('[aria-label="Resize mainColumn splitter"]').length);
    if (handleCountAtEdge === 1) {
      P('main-column has its OWN dedicated resize handle when it starts at an edge slot (the default)');
    } else {
      F(`expected exactly 1 mainColumn resize handle at the default edge position, found ${handleCountAtEdge}`);
    }

    // Drag main-column's grip to the middle (drop it onto chat-sidebar's position).
    const chatBox = await win.locator('#chat-sidebar').boundingBox();
    await dragGripTo(win, '#main-column .panel-drag-grip', chatBox.x + chatBox.width / 2);
    const ordersMiddle = await getOrders(win);
    const isMiddle = Number(ordersMiddle.main) > Math.min(Number(ordersMiddle.left), Number(ordersMiddle.chat))
      && Number(ordersMiddle.main) < Math.max(Number(ordersMiddle.left), Number(ordersMiddle.chat));
    const handleCountMiddle = await win.evaluate(() => document.querySelectorAll('[aria-label="Resize mainColumn splitter"]').length);
    if (isMiddle && handleCountMiddle === 0) {
      P(`main-column's own resize handle correctly disappears once it's dragged into the MIDDLE slot (orders: ${JSON.stringify(ordersMiddle)})`);
    } else {
      F(`expected main-column in the middle with 0 dedicated handles, got isMiddle=${isMiddle} handleCount=${handleCountMiddle} orders=${JSON.stringify(ordersMiddle)}`);
    }

    // Confirm main-column correctly returns to "fill remaining space" (no
    // leftover fixed-width inline style) once it's no longer an edge panel.
    const mainFlexInMiddle = await win.evaluate(() => document.getElementById('main-column').style.flex);
    if (!mainFlexInMiddle) {
      P('main-column correctly returns to fill-remaining-space (no stale fixed-width style) once moved into the middle slot');
    } else {
      F(`expected main-column's inline flex style to be cleared in the middle slot, got "${mainFlexInMiddle}"`);
    }

    // Drag it back out to an edge and confirm the handle comes back AND works.
    const leftBox = await win.locator('#left-sidebar').boundingBox();
    await dragGripTo(win, '#main-column .panel-drag-grip', leftBox.x + 5);
    const handleCountBackAtEdge = await win.evaluate(() => document.querySelectorAll('[aria-label="Resize mainColumn splitter"]').length);
    if (handleCountBackAtEdge === 1) {
      P('main-column\'s own resize handle correctly reappears once dragged back out to an edge slot');
      const mainHandle = win.locator('[aria-label="Resize mainColumn splitter"]');
      const hbox = await mainHandle.boundingBox();
      const widthBefore = await win.locator('#main-column').evaluate((el) => el.getBoundingClientRect().width);
      await win.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
      await win.mouse.down();
      await win.mouse.move(hbox.x + 40, hbox.y + hbox.height / 2, { steps: 8 });
      await win.mouse.up();
      await win.waitForTimeout(300);
      const widthAfter = await win.locator('#main-column').evaluate((el) => el.getBoundingClientRect().width);
      if (widthAfter !== widthBefore) {
        P(`main-column's reappeared edge handle genuinely resizes it (${widthBefore.toFixed(0)}->${widthAfter.toFixed(0)}px)`);
      } else {
        F(`main-column's reappeared edge handle had no effect on its width (${widthBefore} -> ${widthAfter})`);
      }
    } else {
      F(`expected exactly 1 mainColumn resize handle after dragging back to an edge, found ${handleCountBackAtEdge}`);
    }

    await app.close();
  } catch (e) {
    F(`unexpected error in main-column conditional-handle phase: ${e.message}`);
  }

  console.log(`\nPANEL REORDER SWEEP: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
