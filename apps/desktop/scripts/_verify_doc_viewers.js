// Verifies the new 1.0.25 doc viewers (docx/xlsx/pptx) and .html -> Browser
// routing, all driven programmatically via window.catalase.openPath-style
// calls through the app's own exposed openFileAtPath equivalent -- no real
// mouse clicks, no native OS dialogs, per the standing "avoid human
// interaction" instruction. Launches dev-mode with the fixtures dir as the
// workspace root (CLI arg), matching every other sweep's launch convention.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const APP_DIR = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, '_fixtures');
let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS ', m); pass++; };
const F = (m) => { console.log('  FAIL ', m); fail++; };

const safeEval = async (win, fn, timeoutMs = 10000) => Promise.race([
  win.evaluate(fn).catch((e) => ({ __err: e.message })),
  new Promise((r) => setTimeout(() => r({ __timeout: true }), timeoutMs)),
]);

// Fixtures aren't committed (real binary office files in a repo add noise
// for no benefit) -- regenerate them on demand via the Python helper,
// matching other sweeps' "build a throwaway temp workspace at the top of
// the script" convention, just with real files instead of plain text ones
// since that's what the docx/xlsx/pptx parsers actually need to exercise.
if (!fs.existsSync(path.join(FIXTURES, 'sample.docx'))) {
  console.log('fixtures missing, regenerating via Python (python-docx/openpyxl/python-pptx)...');
  execFileSync('python', [path.join(__dirname, '_fixtures-office-lib.py')], { stdio: 'inherit' });
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(APP_DIR, 'main', 'main.js'), FIXTURES],
    cwd: APP_DIR,
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(3000);

  try {
    // Open each file via the file tree's exact entry point, programmatically
    // (window.catalase.openPath is the IPC primitive; the app's own
    // openFileAtPath dispatch logic -- which we're testing -- is only
    // reachable via the real UI click handler, so drive it through the
    // file tree's exposed click target by path instead of a raw mouse click
    // coordinate, using Playwright's locator API which dispatches a real
    // DOM click event without touching the OS).
    async function openViaTree(filename) {
      const loc = win.locator(`.file-tree-list >> text=${filename}`).first();
      await loc.click();
      await win.waitForTimeout(1500);
    }

    // ---- docx ----------------------------------------------------------
    await openViaTree('sample.docx');
    const docxCheck = await safeEval(win, () => {
      const body = document.querySelector('.preview-doc-body');
      return body ? body.textContent.slice(0, 200) : null;
    });
    if (docxCheck && typeof docxCheck === 'string' && /Catalase Doc Viewer Test/.test(docxCheck)) {
      P(`docx renders readable content: "${docxCheck.slice(0, 60)}..."`);
    } else {
      F(`docx did not render expected text: ${JSON.stringify(docxCheck)}`);
    }

    // ---- xlsx ------------------------------------------------------------
    await openViaTree('sample.xlsx');
    const xlsxCheck = await safeEval(win, () => {
      const table = document.querySelector('.preview-xlsx-table');
      const tabs = [...document.querySelectorAll('.preview-xlsx-tab')].map((b) => b.textContent);
      return { tableText: table ? table.textContent.slice(0, 200) : null, tabs };
    });
    if (xlsxCheck && xlsxCheck.tableText && /Alice/.test(xlsxCheck.tableText) && xlsxCheck.tabs.includes('Sheet2')) {
      P(`xlsx renders table with real data and sheet tabs: ${JSON.stringify(xlsxCheck.tabs)}`);
    } else {
      F(`xlsx did not render expected content: ${JSON.stringify(xlsxCheck)}`);
    }

    // Switch to Sheet2 via the tab button (real DOM click, no OS dialog).
    await win.locator('.preview-xlsx-tab[data-sheet="Sheet2"]').click();
    await win.waitForTimeout(500);
    const sheet2Check = await safeEval(win, () => document.querySelector('.preview-xlsx-table')?.textContent || '');
    // Sheet2's cells are X/Y/1/2 with no separating whitespace once
    // concatenated as table textContent -- match the literal header+data
    // run instead of \b-bounded single letters, which could never match
    // adjacent to another non-word char in a tight table dump anyway.
    if (/XY12/.test(sheet2Check) && !/Alice/.test(sheet2Check)) P('xlsx sheet-tab switching works (Sheet2 content shown, Sheet1 content gone)');
    else F(`xlsx sheet switch failed: "${sheet2Check.slice(0, 100)}"`);

    // ---- pptx --------------------------------------------------------
    await openViaTree('sample.pptx');
    const pptxCheck = await safeEval(win, () => {
      const slides = [...document.querySelectorAll('.preview-pptx-slide')].map((s) => s.textContent);
      const notice = document.querySelector('.preview-pptx-notice')?.textContent || '';
      return { slideCount: slides.length, firstSlide: slides[0] || '', notice };
    });
    if (pptxCheck && pptxCheck.slideCount === 2 && /Catalase Slide Outline Test/.test(pptxCheck.firstSlide)) {
      P(`pptx renders ${pptxCheck.slideCount} slides as text outline with correct content, notice="${pptxCheck.notice}"`);
    } else {
      F(`pptx did not render expected outline: ${JSON.stringify(pptxCheck)}`);
    }

    // ---- corrupt docx: must show a graceful error, never blank/garbage --
    await openViaTree('corrupt.docx');
    const corruptCheck = await safeEval(win, () => {
      const err = document.querySelector('.preview-error');
      return err ? err.textContent : null;
    });
    if (corruptCheck && /could not render/i.test(corruptCheck)) {
      P(`corrupt docx shows a graceful error, not garbage/blank: "${corruptCheck.slice(0, 80)}"`);
    } else {
      F(`corrupt docx did not show the expected graceful error: ${JSON.stringify(corruptCheck)}`);
    }

    // ---- html -> Browser routing -----------------------------------------
    await openViaTree('sample.html');
    const htmlCheck = await safeEval(win, () => {
      const activeTab = document.querySelector('.editor-tab.active .editor-tab-name')?.textContent || '';
      const sourceBtnHidden = document.getElementById('view-html-source-btn')?.hidden;
      return { activeTab, sourceBtnHidden };
    });
    if (htmlCheck && /browser/i.test(htmlCheck.activeTab) && htmlCheck.sourceBtnHidden === false) {
      P(`.html opens into the Browser tab by default, "View source" button visible (tab="${htmlCheck.activeTab}")`);
    } else {
      F(`.html routing failed: ${JSON.stringify(htmlCheck)}`);
    }

    // Verify the iframe points at the real file -- NOT by reading
    // iframe.contentDocument: the host page is file:// and the iframe is
    // http://127.0.0.1:<port>, genuinely different origins, so the
    // browser's same-origin policy blocks that read regardless of the
    // sandbox's allow-same-origin flag (which only affects how the IFRAME
    // itself is treated, not what the PARENT may read across origins).
    // Fetch the same URL directly instead, proving the static server is
    // actually serving the real file content the iframe's src points at.
    const iframeSrc = await safeEval(win, () => document.querySelector('#preview-content iframe')?.src || null);
    let iframeBodyText = null;
    if (iframeSrc) {
      // Fetch from THIS script's own Node process, not win.evaluate -- the
      // renderer document is file://, so a fetch from inside it to
      // http://127.0.0.1 is itself cross-origin and subject to the same
      // kind of restriction being worked around above.
      try { iframeBodyText = await (await fetch(iframeSrc)).text(); } catch { /* leave null */ }
    }
    if (iframeSrc && iframeBodyText && /Catalase HTML Preview Test/.test(iframeBodyText)) {
      P(`Browser iframe's src serves the real file content (src="${iframeSrc}")`);
    } else {
      F(`Browser iframe content check failed: src=${iframeSrc} body=${JSON.stringify(iframeBodyText?.slice(0, 100))}`);
    }

    // "View source" toggle: click it, confirm we land back in a plain
    // editable Monaco tab showing the raw HTML text.
    await win.locator('#view-html-source-btn').click();
    await win.waitForTimeout(800);
    const sourceCheck = await safeEval(win, () => {
      const activeTab = document.querySelector('.editor-tab.active .editor-tab-name')?.textContent || '';
      return { activeTab, editorText: window.monaco ? undefined : 'no-monaco-global' };
    });
    if (sourceCheck && /sample\.html/.test(sourceCheck.activeTab) && !/Browser/.test(sourceCheck.activeTab)) {
      P(`"View source" correctly switches back to the plain editable tab (tab="${sourceCheck.activeTab}")`);
    } else {
      F(`"View source" toggle failed: ${JSON.stringify(sourceCheck)}`);
    }
  } catch (e) {
    F('exception: ' + e.message);
  } finally {
    await app.close().catch(() => {});
  }

  console.log(`\n=== doc viewers: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})();
