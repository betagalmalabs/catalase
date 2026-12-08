import { test, expect, type Page, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { TURN_IDLE_TEXT } from '../fixtures/status';

/**
 * Regenerates the screenshots used by the published User Guide.
 *
 * This is tooling, not a test: it asserts nothing and lives under `tools/` with its own
 * config so no test run picks it up. Run it when the UI changes:
 *
 *   GUIDE_DEMO_PROJECT=C:\demo\project GUIDE_OUT=..\documents\release-1.0.10\html\img \
 *     npx playwright test -c tools/playwright.capture.config.ts capture-guide
 *
 * Images are published at **1920x1080**, up from the 1440x900 these guides shipped at before,
 * so text and icons hold up when a reader opens one full width.
 *
 * Three things it is careful about, all learned the hard way:
 *
 *   - It shoots the Electron window through Playwright rather than grabbing the desktop, so
 *     only Catalase's own window contents can ever appear. No other window can intrude and
 *     nothing depends on which app has focus.
 *   - It clears the saved panel sizes before shooting and writes the tester's own values
 *     back afterwards. Without that, every screenshot shows whatever width someone last
 *     dragged a panel to instead of the layout a new user actually sees (the 1.0.10 layout
 *     test failed for exactly this reason).
 *   - It dismisses the chat's "a previous session is available" banner BEFORE the overview
 *     is shot, since that banner quotes the previous capture run's question.
 *
 * It opens a small demo project rather than the tester's real work, so no private code is
 * published.
 */

const DEMO = process.env.GUIDE_DEMO_PROJECT ?? '';
const OUT = process.env.GUIDE_OUT ?? path.join(__dirname, 'screenshots');
const LAYOUT_KEYS = /^catalase\.(panelSize\.|chatPosition)/;

/** The size the guide's images are published at: 2K (2560x1440) from 0.0.4-alpha; override with GUIDE_WIDTH/GUIDE_HEIGHT. */
const GUIDE_WIDTH = Number(process.env.GUIDE_WIDTH ?? 2560);
const GUIDE_HEIGHT = Number(process.env.GUIDE_HEIGHT ?? 1440);

/**
 * Captured straight at 1080p, one raster pixel per logical pixel.
 *
 * Supersampling (render at 2x, downscale) was built and then removed. `--force-device-scale-
 * factor=2` is ignored by this build - devicePixelRatio stayed 1 and the image came back
 * 1920x1080 either way. Zooming the page to 2x in a 3840x2160 window DOES raise the raster,
 * but only `page.screenshot()` honours device pixels: `locator.screenshot()` and
 * `page.screenshot({ clip })` both return CSS pixels whatever `scale` says, so panels had to
 * be cropped out of the window raster by hand - and under zoom the bounding boxes no longer
 * line up with it, which put the editor in the file labelled "chat". Two rounds of quiet
 * breakage for slightly smoother antialiasing was a bad trade. 1920x1080 native is already
 * 1.8x the pixels these guides used to ship.
 */

/**
 * Writes the sample documents the 1.0.25 viewer screenshots need into the demo project, and
 * returns false if there is nowhere to write them.
 *
 * These reuse the test suite's own OOXML builders rather than carrying checked-in binaries,
 * for the same reason the suite does: a generated document's contents are readable next to
 * the code that uses it, and nothing in the repo has to be a blob.
 */
async function writeViewerFixtures(demo: string): Promise<boolean> {
  if (!demo || !fs.existsSync(demo)) return false;
  const { writeDocx, writeXlsx } = await import('../fixtures/office-docs');

  // Richer content than the test fixtures carry: a guide image should show a spreadsheet a
  // reader recognises as one, and a two-row table does not.
  writeXlsx(path.join(demo, 'guide-sample.xlsx'), {
    'Q3 Budget': [
      ['Item', 'Owner', 'Budget', 'Spent', 'Remaining'],
      ['Hosting', 'Platform', '4,800', '4,120', '680'],
      ['Monitoring', 'Platform', '1,200', '1,185', '15'],
      ['Design contract', 'Product', '9,000', '6,500', '2,500'],
      ['Conference travel', 'Product', '3,500', '3,980', '-480'],
      ['Training budget', 'People', '2,000', '750', '1,250'],
      ['Contingency', 'Finance', '5,000', '0', '5,000'],
    ],
    Notes: [
      ['Note'],
      ['Conference travel is over budget; covered from contingency.'],
      ['Hosting renews in October at the same rate.'],
    ],
  });
  writeDocx(path.join(demo, 'guide-sample.docx'), [
    'Inventory Service — design note',
    'The store keeps items in memory, keyed by SKU. Persistence is deliberately out of scope '
      + 'for this iteration; the interface is narrow enough that adding it later does not '
      + 'change any caller.',
    'Restocking returns the new quantity so a caller never has to read the item back. '
      + 'Low-stock reporting takes a threshold rather than hard-coding one, because the '
      + 'warehouse and the storefront disagree about what "low" means.',
    'Open question: whether SKUs should be case-insensitive. Nothing depends on it yet.',
  ]);
  fs.writeFileSync(
    path.join(demo, 'guide-sample.html'),
    '<!doctype html><meta charset="utf-8"><title>Sample page</title>\n' +
      '<style>body{font:16px/1.6 system-ui;margin:2rem;color:#18202b}' +
      'h1{font-size:28px;margin:0 0 .5rem}code{background:#eef1f5;padding:2px 5px;border-radius:4px}</style>\n' +
      '<h1>Sample page</h1>\n' +
      '<p>Opening an <code>.html</code> file from the Explorer renders it here, in the ' +
      'Browser tab, served from your own machine.</p>\n' +
      '<p>Use the <code>{ }</code> button to edit the source instead.</p>\n',
    'utf-8'
  );
  return true;
}

async function readLayoutState(window: Page): Promise<Record<string, string>> {
  return window.evaluate((pattern) => {
    const re = new RegExp(pattern);
    const out: Record<string, string> = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && re.test(key)) out[key] = localStorage.getItem(key) ?? '';
      }
    } catch {
      /* storage unavailable */
    }
    return out;
  }, LAYOUT_KEYS.source);
}

async function writeLayoutState(window: Page, state: Record<string, string>): Promise<void> {
  await window.evaluate(([pattern, saved]) => {
    const re = new RegExp(pattern as string);
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && re.test(key)) localStorage.removeItem(key);
      }
      for (const [k, v] of Object.entries(saved as Record<string, string>)) localStorage.setItem(k, v);
    } catch {
      /* storage unavailable */
    }
  }, [LAYOUT_KEYS.source, state] as const);
}

test('capture guide screenshots', async () => {
  fs.mkdirSync(OUT, { recursive: true });

  // The viewer samples are written BEFORE anything launches, because the Explorer's file
  // tree is lazily loaded on folder-open and this build has no refresh button to make it
  // look again. Creating them later leaves them invisible to the capture run.
  const haveViewerDocs = await writeViewerFixtures(DEMO);

  // First launch exists only to save and clear the stored panel sizes.
  const first = await launchCatalaseWithFolder(DEMO);
  let savedLayout: Record<string, string> = {};
  try {
    await new OnboardingModal(first.window).dismissIfPresent();
    await first.window.waitForTimeout(3_000);
    savedLayout = await readLayoutState(first.window);
    await writeLayoutState(first.window, {});
  } finally {
    await closeCatalaseWithin(first.app);
  }

  await new Promise((r) => setTimeout(r, 3_000));
  const { app, window } = await launchCatalaseWithFolder(DEMO);
  const shots: string[] = [];
  // Captured during the run (see the 1.0.27 section) and written back in `finally`, so the
  // demo project keeps whatever layout it had before this tool ran.
  let savedViewMode: string | null = null;

  // `target` may be a selector string, a Locator (for a frame that can only be reached
  // relatively -- e.g. a Settings section found by its header text and then widened with
  // xpath=..), or omitted for the whole window.
  const shoot = async (name: string, target?: string | Locator) => {
    const file = path.join(OUT, name + '.png');
    const shotTarget = typeof target === 'string' ? window.locator(target) : (target ?? window);
    await shotTarget.screenshot({ path: file });
    shots.push(name + '.png  ' + fs.statSync(file).size + ' bytes');
  };

  try {
    await new OnboardingModal(window).dismissIfPresent();

    // Reset the page zoom before measuring anything.
    //
    // Electron remembers a zoom factor PER ORIGIN and it survives relaunches, so an
    // experiment that called `setZoomFactor(2)` left every later launch - including the
    // tester's own app - rendering at 2x. The symptom was not obvious: screenshots came out
    // the right pixel size, but the layout inside them was twice the scale and clipped, and
    // panels reported half their usual width. Setting it explicitly costs nothing and means
    // this tool never depends on what a previous run left behind.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1);
    });
    await window.waitForTimeout(500);

    // 1080p. The guides shipped at 1440x900 until 1.0.12; this is the same layout with
    // ~1.8x the pixels, so text and icons hold up when the page is read at full width.
    await window.setViewportSize({ width: GUIDE_WIDTH, height: GUIDE_HEIGHT });

    // The repo map indexes on open and the backend settles a moment later; shooting before
    // that gives empty panels and a "Plugging in…" status on every image.
    await window.waitForTimeout(12_000);

    // 1 — the resume banner, while it is still showing. It is the one part of the snapshot
    // feature a user actually sees, so it is captured before anything dismisses it.
    const banner = window.getByText(/project snapshot from today is available/i).first();
    if (await banner.count()) {
      await shoot('01-snapshot-banner', '#main-column');
      await window.getByRole('button', { name: 'Dismiss' }).first().click();
      await window.waitForTimeout(800);
    } else {
      console.log('NOTE: no resume banner this run (no snapshot from today)');
    }

    // The chat panel's "a previous session is available" banner quotes the LAST capture
    // run's question, so it has to go before the overview is shot, not just before the chat
    // close-up -- dismissing it later left it sitting in the middle of the overview image.
    const sessionBanner = window.locator('#chat-sidebar').getByRole('button', { name: 'Dismiss' });
    if (await sessionBanner.count()) {
      await sessionBanner.first().click();
      await window.waitForTimeout(600);
    }

    // 2 — open a file, so the editor and the overview are not shot empty. `store.py` sits
    // two levels down, so each folder is expanded in turn and waited for; clicking the leaf
    // before its parent has expanded silently does nothing.
    const tree = window.locator('#file-tree-body');
    for (const folder of ['src', 'inventory']) {
      const node = tree.getByText(folder, { exact: true }).first();
      if (await node.count()) {
        await node.click();
        await window.waitForTimeout(1_200);
      }
      console.log(`tree: expanded ${folder} -> ${await tree.getByText('store.py', { exact: true }).count()} leaf match(es)`);
    }
    const storeFile = tree.getByText('store.py', { exact: true }).first();
    if (await storeFile.count()) {
      await storeFile.click();
      await window.waitForTimeout(3_000);
    }
    console.log('editor lines rendered: ' + (await window.locator('#editor .view-line').count()));

    // 3 — the whole window, now with a project open and a file loaded.
    await shoot('02-overview');

    // 4 — Explorer, then the same with a context menu open.
    await shoot('03-explorer', '#file-tree-sidebar');
    const aFile = tree.getByText('README.md', { exact: true }).first();
    if (await aFile.count()) {
      await aFile.click({ button: 'right' });
      await window.waitForTimeout(800);
      await shoot('04-explorer-menu');
      await window.keyboard.press('Escape');
      await window.waitForTimeout(400);
    }

    // 5 — Editor.
    await shoot('05-editor', '#main-column');

    // 6 — Terminal, with a command typed and the output settled. xterm renders a keystroke
    // at a time, so the wait after typing is what makes the command appear in the image.
    const term = window.locator('#terminal-panel');
    if (await term.count()) {
      await term.locator('.xterm-screen').click();
      await window.keyboard.type('python -m pytest tests -q');
      await window.waitForTimeout(2_000);
      await shoot('06-terminal', '#terminal-panel');
    }

    // 5 — Source Control, populated. The panel needs a manual refresh before it fills.
    await window.locator('#git-refresh-btn').click();
    await window.waitForTimeout(2_000);
    await window.locator('#git-commit-message').fill('Tune the reorder point per SKU');
    await window.waitForTimeout(300);
    await shoot('07-source-control', '#git-panel-sidebar');

    // 6 — Chat. An empty composer makes a poor illustration, so this runs one real turn
    // against the installed local model: free, offline, and it gives the Conversations
    // panel below something real to show too. If the model is slow or absent the shot still
    // happens, just of the empty panel.
    // 0.0.4: the mode dropdown opens on Agent. Shoot that default first, then switch to Chat so the
    // sample question is answered rather than becoming an Agent task waiting for approval.
    await shoot('10-agent-mode', '#chat-agent-toggle');
    await window.locator('#chat-mode').selectOption('chat');
    await window.waitForTimeout(600);
    await expect(window.locator('#chat-input')).toBeEnabled({ timeout: 120_000 }); // 0.0.4 keeps the box off until Connected (~12 s)
    await window.locator('#chat-input').click();
    // The question is deliberately general knowledge rather than a question about the open
    // file. Without an @-mention the model has not read the code, and a small local model
    // asked about `store.py` confidently invents an answer -- which is fine in a test but
    // not something to publish in a guide as if it were the app working well.
    await window.locator('#chat-input').fill(
      'In two sentences, what is a reorder point in inventory management?'
    );
    await window.getByRole('button', { name: 'Send' }).click();
    // Wait for the turn to actually END (status back to an idle wording), not merely for
    // some text to appear -- otherwise the status line is captured mid-answer.
    for (let waited = 0; waited < 240_000; waited += 3_000) {
      const status = await window.locator('#chat-status').innerText();
      const replies = await window.locator('#chat-messages').innerText();
      if (replies.length > 200 && TURN_IDLE_TEXT.test(status)) break;
      await window.waitForTimeout(3_000);
    }
    await window.waitForTimeout(2_000);
    console.log('chat transcript chars: ' + (await window.locator('#chat-messages').innerText()).length);
    await shoot('08-chat', '#chat-sidebar');
    await shoot('09-status-line', '#chat-status');

    // 7 — the mode control set to Agent, which reveals the permission picker beside it.
    // 1.0.22 replaced the old "Agent mode" checkbox with a single Chat/Agent/Plan select;
    // `#chat-agent-checkbox` no longer exists in the build.
    await window.locator('#chat-mode').selectOption('agent');
    await window.waitForTimeout(800);
    await shoot('10-agent-mode', '#chat-agent-toggle');
    await window.locator('#chat-mode').selectOption('chat');
    await window.waitForTimeout(400);

    // 8 — the slash-command list.
    await window.locator('#chat-input').click();
    await window.locator('#chat-input').fill('/');
    await window.waitForTimeout(1_500);
    await shoot('11-slash-commands');
    await window.locator('#chat-input').fill('');
    await window.waitForTimeout(300);

    // 9 — the tiered Model picker, new in 1.0.12. Shot twice: as it opens, and with the
    // "Needs setup" tier expanded so the locked entries are visible. The popover is visible
    // well before it is populated -- rows arrive from /ollama/models and /coding-plans -- so
    // wait for the count to stop changing rather than for a fixed time.
    await window.locator('.model-picker-btn').click();
    await window.waitForTimeout(1_000);
    // Two equal readings a second apart is not enough: `/coding-plans` probes each CLI by
    // spawning it, so several hundred rows can arrive seconds later in one jump. A run using
    // the weaker rule shot the picker "settled" at 18 rows on a picker that reaches 514.
    let lastRows = -1;
    let stable = 0;
    const startedAt = Date.now();
    for (let i = 0; i < 40; i++) {
      const n = await window.locator('.model-picker-popover .model-picker-row').count();
      stable = n === lastRows ? stable + 1 : 0;
      lastRows = n;
      if (n > 0 && stable >= 4 && Date.now() - startedAt >= 10_000) break;
      await window.waitForTimeout(1_000);
    }
    console.log('model picker settled at ' + lastRows + ' rows');
    await shoot('12-model-picker', '.model-picker-popover');

    const tier = window.locator('.model-picker-tier-header');
    if (await tier.count()) {
      await tier.first().click();
      await window.waitForTimeout(800);
      await shoot('13-model-picker-needs-setup', '.model-picker-popover');
    }
    await window.keyboard.press('Escape');
    await window.waitForTimeout(400);

    // 10 — Agent Activity, which by now has a completed repo-map job and a scheduled snapshot.
    await shoot('14-activity', '#activity-dashboard-host');

    // 10 — the overlay panels, each opened through its own toolbar button.
    await window.locator('#session-history-toggle').click();
    await window.waitForTimeout(1_500);
    await shoot('15-conversations', '#session-history-panel');
    await window.locator('#session-history-close').click();
    await window.waitForTimeout(600);

    await window.locator('#marketplace-toggle').click();
    // The catalogue is fetched on open and merges a HuggingFace discovery pass, which on a
    // cold cache takes far longer than a fixed wait. Poll for the placeholder to go rather
    // than guessing a number — a fixed 6s produced an image of the word "loading catalog…".
    for (let waited = 0; waited < 90_000; waited += 2_000) {
      const text = (await window.locator('#marketplace-panel').innerText()).toLowerCase();
      if (!text.includes('loading catalog')) break;
      await window.waitForTimeout(2_000);
    }
    await window.waitForTimeout(1_500);
    console.log('marketplace height: ' + JSON.stringify(await window.locator('#marketplace-panel').boundingBox()));
    await shoot('16-marketplace', '#marketplace-panel');
    await window.locator('#marketplace-close').click();
    await window.waitForTimeout(600);

    // Focus-then-Enter rather than a click: B14 parks #zen-exit-btn over the toolbar's
    // right-hand end and it swallows the pointer. See page-objects/SettingsPanel.ts.
    await window.locator('#settings-toggle').focus();
    await window.keyboard.press('Enter');
    await window.waitForTimeout(2_000);
    await shoot('17-settings', '#settings-panel');
    await window.locator('#settings-close').click();
    await window.waitForTimeout(600);

    await window.locator('#agent-office-toggle').click();
    await window.waitForTimeout(2_000);
    await shoot('18-agent-office');
    // Close it by its own button, not Escape. Agent Office does not close on Escape, and
    // it is a floating panel rather than a full overlay — so a run that only pressed Escape
    // left it sitting on top of every screenshot taken afterwards. That cost a whole capture
    // run: the `.xlsx` viewer image was three-quarters Agent Office.
    await window.locator('#agent-office-close').click().catch(() => {});
    await expect(window.locator('#agent-office-panel')).toBeHidden({ timeout: 10_000 });
    await window.waitForTimeout(600);

    // 11 — the Default/Project chat context toggle, new in 1.0.23. Shot in BOTH states,
    // because the whole point of the control is which one it is showing: a single image of
    // it would document a button, not a feature. It carries no id, so it is reached by
    // class — `button.chat-context-toggle` in the chat header.
    const contextToggle = window.locator('button.chat-context-toggle');
    if (await contextToggle.count()) {
      // Framed on the whole chat toolbar, not the button alone. The button is ~110px wide,
      // and the guide renders every figure at the column width — a shot of just the control
      // arrives upscaled about tenfold and unreadable. In context it also shows the reader
      // WHERE the control is, which a cropped button cannot.
      await shoot('19-chat-context-project', '#chat-toolbar');
      await contextToggle.click();
      await window.waitForTimeout(1_000);
      await shoot('20-chat-context-default', '#chat-toolbar');
      await contextToggle.click(); // leave it as it was found
      await window.waitForTimeout(600);
    }

    // 12 — the 1.0.25 document viewers, shot from files written into the demo project so the
    // guide can show what they actually look like. Written here rather than expected in the
    // demo folder: the guide should not depend on whoever prepared that folder having
    // remembered to put a spreadsheet in it.
    if (haveViewerDocs) {
      // Framed on the viewer itself rather than the whole `#main-column`: the column also
      // carries the tab strip, the address bar and the terminal, so a column-width shot of a
      // small table is mostly empty space. `#preview-content` is the tab body (sheet tabs
      // included); `#preview-host` wraps it plus the address bar, which the Browser tab shot
      // does want.
      for (const [file, name, selector] of [
        ['guide-sample.xlsx', '21-xlsx-viewer', '#preview-content'],
        ['guide-sample.docx', '22-docx-viewer', '#preview-content'],
        ['guide-sample.html', '23-browser-tab', '#preview-host'],
      ] as const) {
        const row = window.locator('li.file-tree-entry').filter({ hasText: file });
        if (!(await row.count())) continue;
        await row.click();
        await window.waitForTimeout(3_500);
        await shoot(name, selector);
      }
    }

    // 13 - 1.0.27's three layouts, the reopen button and the Browser pop-out.
    //
    // Shot LAST, and the saved mode restored afterwards, because switching layout
    // rearranges every panel: doing this earlier would silently change the framing of
    // every screenshot above it. The mode lives in the demo project's own
    // .catalase/view-mode.json, so it is read first and written back in `finally`
    // alongside the panel sizes.
    const viewModeBefore = await window
      .evaluate(() => (window as any).catalase?.workspace?.getViewMode?.() ?? null)
      .catch(() => null);
    savedViewMode = typeof viewModeBefore === 'string' ? viewModeBefore : null;

    for (const [mode, name] of [
      ['editor-first', '24-layout-editor-first'],
      ['chat-first', '25-layout-chat-first'],
      ['zen', '26-layout-zen'],
    ] as const) {
      const btn = window.locator('#view-mode-' + mode);
      if (!(await btn.count())) continue;
      await btn.click();
      await window.waitForTimeout(1_500);
      await shoot(name);
    }

    // Back out of Zen before shooting anything that lives on the toolbar Zen hides.
    if (await window.locator('#zen-exit-btn').isVisible().catch(() => false)) {
      await window.locator('#zen-exit-btn').click();
      await window.waitForTimeout(1_200);
    }
    await window.locator('#view-mode-editor-first').click().catch(() => {});
    await window.waitForTimeout(1_200);

    // The reopen button only exists once something file-backed has been closed, so this
    // opens a file, closes it, and shoots the toolbar while the button is showing.
    const anyFile = window.locator('li.file-tree-entry').first();
    if (await anyFile.count()) {
      await anyFile.click();
      await window.waitForTimeout(1_500);
      const closeBtn = window.locator('.editor-tab').first().locator('.editor-tab-close');
      if (await closeBtn.count()) {
        await closeBtn.click();
        await window.waitForTimeout(1_000);
        if (await window.locator('#reopen-last-tab-btn').isVisible().catch(() => false)) {
          await shoot('27-reopen-last-tab', '.editor-tabs-row');
        }
      }
    }

    // The pop-out button lives in the Browser preview's own toolbar.
    if (await window.locator('#open-browser-tab-btn').count()) {
      await window.locator('#open-browser-tab-btn').click();
      await window.waitForTimeout(4_000);
      if (await window.locator('#preview-popout').isVisible().catch(() => false)) {
        await shoot('28-browser-popout', '#preview-host');
      }
    }

    // B14, documented with a picture: outside Zen the app sets #zen-exit-btn hidden, but
    // .icon-btn's `display: inline-flex` outranks the UA stylesheet's [hidden] rule, so the
    // "Exit focus" button stays painted over the top-right corner and swallows clicks meant
    // for Settings. Framed on the toolbar, which is where the overlap is.
    if (await window.locator('#global-toolbar').count()) {
      await shoot('29-b14-zen-button-over-settings', '#global-toolbar');
    }

    // ---- 0.0.1-alpha additions ----------------------------------------
    // Settings is opened by FOCUS + ENTER throughout this tool, not by clicking the
    // toolbar button: B14 (shot 29) puts "Exit focus" over that button, so a click there
    // activates the wrong control and switches the layout.
    const openSettings = async (): Promise<boolean> => {
      const panel = window.locator('#settings-panel');
      if (await panel.isVisible().catch(() => false)) return true;
      await window.locator('#settings-toggle').focus();
      await window.keyboard.press('Enter');
      return panel.isVisible({ timeout: 20_000 }).catch(() => false);
    };

    if (await openSettings()) {
      await window.waitForTimeout(1_500);

      // 30. Settings > About: the new updater UI. Expanded first, because an earlier run of
      // this tool may have left the section collapsed and that state persists.
      const aboutHeader = window
        .locator('#settings-panel .settings-header')
        .filter({ hasText: 'About' })
        .first();
      if (await aboutHeader.count()) {
        if ((await aboutHeader.getAttribute('aria-expanded')) === 'false') {
          await aboutHeader.click();
          await window.waitForTimeout(800);
        }
        // Let the update check settle on its "no published release" state so the status
        // line is not caught mid-"Checking for updates...".
        await window.waitForTimeout(3_000);
        await shoot('30-about-and-updates', aboutHeader.locator('xpath=..'));
      }

      // 31. A collapsed section beside expanded ones, which is what the feature looks like
      // in use.
      const collapsible = window.locator('#settings-panel .settings-header-collapsible');
      if ((await collapsible.count()) > 2) {
        const firstHeader = collapsible.nth(0);
        if ((await firstHeader.getAttribute('aria-expanded')) === 'true') {
          await firstHeader.click();
          await window.waitForTimeout(600);
        }
        await shoot('31-settings-collapsible-sections', '#settings-panel');
      }

      await window.locator('#settings-close').click().catch(() => {});
      await window.waitForTimeout(800);
    }

    // 32. The composer card and its resize grip. Nudged taller from the keyboard first, so
    // the card reads as resizable rather than as an ordinary input row.
    const composerGrip = window.locator('#chat-input-grip');
    if (await composerGrip.count()) {
      await composerGrip.focus();
      for (let i = 0; i < 8; i++) await window.keyboard.press('ArrowUp');
      await window.waitForTimeout(600);
      await shoot('32-chat-composer-resizable', '#chat-form');
      await composerGrip.dblclick().catch(() => {});
      await window.waitForTimeout(500);
    }

    console.log('=== CAPTURED ===\n' + shots.join('\n'));
  } finally {
    await writeLayoutState(window, savedLayout);
    if (savedViewMode) {
      await window
        .evaluate((m) => (window as any).catalase?.workspace?.setViewMode?.(m), savedViewMode)
        .catch(() => {});
    }
    await window
      .evaluate(() => (window as any).catalase?.preferences?.setSection('ui', { panelOrder: null }))
      .catch(() => {});
    await closeCatalaseWithin(app);
  }
});
