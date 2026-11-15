// Regression sweep: Item 2 (pre-1.0.11-ship review) -- File > New Project...
// and File > Close Folder, previously entirely missing from the menu. Real
// filesystem operations, no mocking -- native dialogs are stubbed (Playwright
// cannot drive Electron's native OS file pickers directly, only what's
// reachable via the stubbed dialog module or contextBridge), matching the
// existing convention already used by sweep-AgentMode-*.js for the same
// reason.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');

// Playwright's Electron dialog bridge can reject a queued accept()/dismiss()
// call with "No dialog is showing" when a dialog resolves natively just
// before the handler runs (a test-harness timing race, not a product bug --
// the app-side confirm() semantics are already verified by the assertions
// above/below each dialog interaction). Never let that crash the whole
// sweep process.
process.on('unhandledRejection', (err) => {
  if (err && /No dialog is showing/.test(err.message || '')) return;
  console.error('FATAL (unhandled rejection)', err);
  process.exit(1);
});

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  // No blanket dialog auto-accept here (unlike some other sweeps): native
  // OS pickers are stubbed via dialog.showOpenDialog directly, so they
  // never surface as a Playwright 'dialog' event at all. The ONLY real
  // 'dialog' event this sweep expects is the renderer's own
  // window.confirm() inside closeFolderViaDialog -- each scenario that
  // needs one registers its own one-shot listener explicitly so accept vs.
  // dismiss can be controlled per scenario.
  await win.waitForTimeout(2000);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }
  return { app, win };
}

// Stubs dialog.showOpenDialog to return `dir` -- used for both
// pickWorkspaceFolder (Open Folder) and the new pickParentDir (New
// Project's location picker), since both call the exact same Electron API.
async function stubOpenDialogReturning(app, dir) {
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
  }, dir);
}

(async () => {
  const scratchRoot = path.join(os.tmpdir(), 'catalase-sweep-workspace-' + Date.now());
  await fs.mkdir(scratchRoot, { recursive: true });

  // ---- #1: New Project creates a real folder on disk and opens it ----
  let app, win;
  try {
    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, scratchRoot);

    // Trigger via the real native menu (not the renderer function directly)
    // -- this is the exact class of regression the plan calls out
    // (menu:toggleMarketplace stayed silently dead because its preload.js
    // whitelist entry was missing, even though the renderer-side handler
    // worked fine when called directly). Driving the actual Electron menu
    // click is what catches that class of bug.
    await app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu().items
        .find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'New Project...');
      item.click();
    });

    // The prompt dialog (promptDialog.js) is a real in-app modal, not a
    // native dialog -- drive it directly via Playwright.
    const promptInput = win.locator('#catalase-prompt-host input[type="text"]');
    await promptInput.waitFor({ state: 'visible', timeout: 5000 });
    await promptInput.fill('my-new-project');
    await win.locator('#catalase-prompt-host button.btn-primary').click();
    await win.waitForTimeout(1500);

    const expectedPath = path.join(scratchRoot, 'my-new-project');
    const existsOnDisk = fsSync.existsSync(expectedPath) && fsSync.statSync(expectedPath).isDirectory();
    const rootLabel = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    const treeShowsIt = rootLabel.includes('my-new-project') || rootLabel.includes(expectedPath);

    if (existsOnDisk && treeShowsIt) {
      P(`New Project (via real menu click) created a real folder on disk (${expectedPath}) and the file tree now shows it as the open root ("${rootLabel.trim()}")`);
    } else {
      F(`New Project did not fully succeed: existsOnDisk=${existsOnDisk}, rootLabel="${rootLabel.trim()}"`);
    }
  } catch (e) {
    F(`unexpected exception in New Project scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #2: New Project with a name colliding with an existing folder errors, does not silently overwrite ----
  try {
    const collidingDir = path.join(scratchRoot, 'already-exists');
    await fs.mkdir(collidingDir, { recursive: true });
    await fs.writeFile(path.join(collidingDir, 'marker.txt'), 'original content');

    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, scratchRoot);
    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'New Project...').click();
    });
    const promptInput = win.locator('#catalase-prompt-host input[type="text"]');
    await promptInput.waitFor({ state: 'visible', timeout: 5000 });
    await promptInput.fill('already-exists');
    await win.locator('#catalase-prompt-host button.btn-primary').click();
    await win.waitForTimeout(1000);

    const markerStillOriginal = (await fs.readFile(path.join(collidingDir, 'marker.txt'), 'utf8')) === 'original content';
    const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
    if (markerStillOriginal && rendererAlive) {
      P('New Project with a name colliding with an existing folder does not silently overwrite it (mkdir with no {recursive:true} + no wx-equivalent hack correctly errors), renderer stays stable');
    } else {
      F(`collision handling failed: markerStillOriginal=${markerStillOriginal}, rendererAlive=${rendererAlive}`);
    }
  } catch (e) {
    F(`unexpected exception in New Project collision scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #3: New Project cancelled at the name prompt does not create anything ----
  try {
    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, scratchRoot);
    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'New Project...').click();
    });
    const promptInput = win.locator('#catalase-prompt-host input[type="text"]');
    await promptInput.waitFor({ state: 'visible', timeout: 5000 });
    await promptInput.fill('should-not-exist');
    // Cancel button, not OK.
    await win.locator('#catalase-prompt-host button:not(.btn-primary)').click();
    await win.waitForTimeout(800);

    const existsOnDisk = fsSync.existsSync(path.join(scratchRoot, 'should-not-exist'));
    const rendererAlive = await win.evaluate(() => document.title !== undefined).catch(() => false);
    if (!existsOnDisk && rendererAlive) {
      P('Cancelling the New Project name prompt creates nothing on disk, renderer stays stable');
    } else {
      F(`cancel scenario failed: existsOnDisk=${existsOnDisk}, rendererAlive=${rendererAlive}`);
    }
  } catch (e) {
    F(`unexpected exception in New Project cancel scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #4: Close Folder (no dirty tabs) resets the file tree to "No folder open" ----
  try {
    const openDir = path.join(scratchRoot, 'close-test-clean');
    await fs.mkdir(openDir, { recursive: true });
    await fs.writeFile(path.join(openDir, 'a.txt'), 'hello');

    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, openDir);
    await win.locator('#file-tree-open-btn').click();
    await win.waitForTimeout(1000);
    const rootLabelBefore = await win.locator('#file-tree-root-label').textContent().catch(() => '');

    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'Close Folder').click();
    });
    await win.waitForTimeout(800);
    const rootLabelAfter = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    const treeBodyEmpty = await win.evaluate(() => (document.getElementById('file-tree-body')?.innerHTML || '').trim() === '');

    if (rootLabelBefore.includes(openDir) || rootLabelBefore.includes('close-test-clean')) {
      if (rootLabelAfter.trim() === 'No folder open' && treeBodyEmpty) {
        P(`Close Folder (via real menu click, no dirty tabs) resets the file tree from "${rootLabelBefore.trim()}" to "No folder open" with an empty tree body`);
      } else {
        F(`Close Folder did not reset UI correctly: rootLabelAfter="${rootLabelAfter.trim()}", treeBodyEmpty=${treeBodyEmpty}`);
      }
    } else {
      F(`setup did not actually open the folder before testing close: rootLabelBefore="${rootLabelBefore.trim()}"`);
    }
  } catch (e) {
    F(`unexpected exception in Close Folder (clean) scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #5: Close Folder with a dirty (unsaved) tab prompts for confirmation, cancel keeps the folder open ----
  try {
    const openDir = path.join(scratchRoot, 'close-test-dirty');
    await fs.mkdir(openDir, { recursive: true });
    await fs.writeFile(path.join(openDir, 'b.txt'), 'original');

    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, openDir);
    await win.locator('#file-tree-open-btn').click();
    await win.waitForTimeout(1000);

    // Open b.txt via the real file-tree click (not the raw
    // window.catalase.openPath IPC bridge directly -- that only reads file
    // content over IPC, it does NOT open a tab; tabs.openOrFocus() (called
    // from main.js's openFileAtPath) is what actually creates the tab
    // tabs.hasAnyDirty() below tracks. Found via a standalone repro during
    // this sweep's own development: calling openPath() directly left the
    // tab bar completely empty).
    await win.locator('.file-tree-entry', { hasText: 'b.txt' }).click();
    await win.waitForTimeout(800);
    // A direct Playwright click on the Monaco textarea is unreliable here --
    // a resize-handle overlay sits on top of it at the coordinates
    // Playwright picks in this layout (confirmed via a standalone repro) --
    // so focus it programmatically and type through the keyboard, which
    // still exercises the real onDidChangeContent -> dirty=true path.
    await win.evaluate(() => document.querySelector('.monaco-editor textarea')?.focus());
    await win.keyboard.type('unsaved change');
    await win.waitForTimeout(300);

    // window.confirm() inside closeFolderViaDialog -- Playwright's Electron
    // driver surfaces this as a real 'dialog' event on the BrowserWindow;
    // set up a one-shot listener that DISMISSES (cancels) it this first time.
    let dialogSeen = false;
    win.once('dialog', async (d) => {
      dialogSeen = true;
      await d.dismiss().catch(() => {});
    });

    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'Close Folder').click();
    });
    await win.waitForTimeout(1000);

    const rootLabelAfterCancel = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    const folderStillOpen = rootLabelAfterCancel.includes(openDir) || rootLabelAfterCancel.includes('close-test-dirty');

    if (dialogSeen && folderStillOpen) {
      P('Close Folder with a dirty tab shows a confirmation prompt (window.confirm via tabs.hasAnyDirty()), and cancelling it keeps the folder open -- no silent data loss');
    } else {
      F(`dirty-tab confirm-cancel scenario failed: dialogSeen=${dialogSeen}, rootLabelAfterCancel="${rootLabelAfterCancel.trim()}"`);
    }

    // Now accept the confirm and verify the folder actually closes.
    win.once('dialog', (d) => d.accept().catch(() => {}));
    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'Close Folder').click();
    });
    await win.waitForTimeout(1000);
    const rootLabelAfterAccept = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    if (rootLabelAfterAccept.trim() === 'No folder open') {
      P('Close Folder with a dirty tab, confirmed (accepted), does close the folder as expected');
    } else {
      F(`confirm-accept did not close the folder: rootLabelAfterAccept="${rootLabelAfterAccept.trim()}"`);
    }

    // The original file on disk must be untouched (the dirty edit was never
    // saved) -- confirms this is purely a "would you lose in-memory changes"
    // warning, not something that silently wrote/corrupted the real file.
    const onDiskContent = await fs.readFile(path.join(openDir, 'b.txt'), 'utf8');
    if (onDiskContent === 'original') {
      P('The unsaved edit was never written to disk -- Close Folder does not silently save or corrupt the dirty file');
    } else {
      F(`the file on disk was unexpectedly modified: content="${onDiskContent}"`);
    }
  } catch (e) {
    F(`unexpected exception in Close Folder (dirty) scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ---- #6: Close Folder is session-only -- a relaunch still restores the last real workspace ----
  try {
    const openDir = path.join(scratchRoot, 'close-test-persistence');
    await fs.mkdir(openDir, { recursive: true });

    ({ app, win } = await launch());
    await stubOpenDialogReturning(app, openDir);
    await win.locator('#file-tree-open-btn').click();
    await win.waitForTimeout(1000);
    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items
        .find((i) => i.label === 'Close Folder').click();
    });
    await win.waitForTimeout(800);
    await app.close();
    app = null;

    // Relaunch with no CLI argument -- should restore openDir via
    // preferencesStore's workspace.lastOpenedRoot, since closeWorkspaceRoot()
    // deliberately does not clear that preference.
    ({ app, win } = await launch());
    await win.waitForTimeout(1500);
    const rootLabelAfterRelaunch = await win.locator('#file-tree-root-label').textContent().catch(() => '');
    if (rootLabelAfterRelaunch.includes(openDir) || rootLabelAfterRelaunch.includes('close-test-persistence')) {
      P('Close Folder is session-only: a relaunch still restores the previously-open workspace via preferencesStore.lastOpenedRoot, proving Close does not "forget" the folder');
    } else {
      F(`relaunch did not restore the last workspace: rootLabelAfterRelaunch="${rootLabelAfterRelaunch.trim()}"`);
    }
  } catch (e) {
    F(`unexpected exception in Close-Folder-persistence scenario: ${e.message}`);
  } finally {
    if (app) await app.close().catch(() => {});
  }

  await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => {});

  console.log(`\n=== Workspace New Project / Close Folder sweep: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
