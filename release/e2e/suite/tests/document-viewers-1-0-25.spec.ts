import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import {
  writeDocx,
  writeXlsx,
  writePptx,
  DOCX_PARAGRAPHS,
  XLSX_SHEETS,
  PPTX_SLIDES,
} from '../fixtures/office-docs';

/**
 * In-app document viewers — `.docx`, `.xlsx` and `.pptx` added in 1.0.25, plus 1.0.25's
 * change that `.html` opens in the Browser tab rather than the code editor. First delivered
 * here in 1.0.26.
 *
 * Each viewer parses its input a different way (mammoth, SheetJS, and the app's own slide
 * XML split respectively), so "the viewers work" is three unrelated claims and is tested as
 * three unrelated tests.
 *
 * WHAT COUNTS AS FAILURE. Every one of these viewers has a visible failure mode built in: it
 * renders `.preview-error` with the exception's message. That means a viewer can be
 * completely broken while the tab still opens and still shows text, so each test asserts
 * both that the expected content rendered AND that `.preview-error` is absent. Asserting
 * only the first would pass on "Could not render document: …".
 *
 * These tests use their own temporary workspace rather than `fixtures/sample-project`,
 * because the documents are generated binaries and the shared fixture is a git repo whose
 * contents other tests assert on.
 */

const VIEWER_TIMEOUT_MS = 30_000;

/**
 * Each test here launches the app from scratch, and on 1.0.26 that means waiting out a
 * 403MB PyInstaller onefile extraction before the backend serves anything — ~37s by the
 * app's own measurement. Add the preview server's own startup and the default 60s per-test
 * budget is not enough for the `.html` case, which timed out on it while the feature worked.
 *
 * 1.0.27 brings that back down (149MB payload, 26.0s/23.6s measured to backend-ready), but
 * the budget is left where it is on purpose: it is a ceiling, not a target, and lowering it
 * would only buy a faster failure on the next build that regresses startup.
 */
test.describe.configure({ timeout: 240_000 });

let workspace: string;

test.beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-docs-'));
  writeDocx(path.join(workspace, 'report.docx'));
  writeXlsx(path.join(workspace, 'budget.xlsx'));
  writePptx(path.join(workspace, 'deck.pptx'));
  fs.writeFileSync(
    path.join(workspace, 'page.html'),
    '<!doctype html><title>Fixture page</title><h1>Hello from the fixture page</h1>\n',
    'utf-8'
  );
});

test.afterAll(() => {
  // Tolerant on purpose: the backend may still hold the indexed folder, and a failed
  // cleanup of a temp directory must never turn passing assertions red (learned the hard
  // way in the 1.0.12 round).
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    /* the OS will reclaim %TEMP% */
  }
});

/** Opens a file from the Explorer tree and waits for the editor area to settle. */
async function openFromTree(window: Page, fileName: string): Promise<void> {
  const panel = new WorkspacePanel(window);
  await expect(panel.fileTreeItem(fileName)).toBeVisible({ timeout: VIEWER_TIMEOUT_MS });
  await panel.fileTreeItem(fileName).click();
}

async function expectNoViewerError(window: Page): Promise<void> {
  const error = window.locator('.preview-error');
  // `.preview-error` is also used as the transient "Loading document…" placeholder, so the
  // assertion is on its settled text rather than its mere presence.
  if (await error.count()) {
    await expect(error.first()).not.toContainText(/could not render|error/i, { timeout: 5_000 });
  }
}

test('a .docx file renders as formatted text, not an error', async () => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await openFromTree(window, 'report.docx');

    const body = window.locator('.preview-doc-body');
    await expect(body).toBeVisible({ timeout: VIEWER_TIMEOUT_MS });
    for (const paragraph of DOCX_PARAGRAPHS) {
      await expect(body).toContainText(paragraph);
    }
    await expectNoViewerError(window);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('an .xlsx file renders as a real table with working per-sheet tabs', async () => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await openFromTree(window, 'budget.xlsx');

    const table = window.locator('.preview-xlsx-table');
    await expect(table).toBeVisible({ timeout: VIEWER_TIMEOUT_MS });

    // "A real table", per the feature summary — so a <table> element, not pre-formatted text.
    await expect(table.locator('table')).toHaveCount(1);
    const [firstSheet, secondSheet] = Object.keys(XLSX_SHEETS);
    for (const cell of XLSX_SHEETS[firstSheet as keyof typeof XLSX_SHEETS].flat()) {
      await expect(table).toContainText(cell);
    }

    // One tab per sheet, with the first active.
    const tabs = window.locator('.preview-xlsx-tab');
    await expect(tabs).toHaveCount(Object.keys(XLSX_SHEETS).length);
    await expect(window.locator('.preview-xlsx-tab-active')).toHaveText(firstSheet);

    // Switching tabs must actually re-render the other sheet, which is the only part of the
    // tab strip that can silently do nothing.
    await tabs.filter({ hasText: secondSheet }).click();
    await expect(window.locator('.preview-xlsx-tab-active')).toHaveText(secondSheet);
    await expect(table).toContainText(
      XLSX_SHEETS[secondSheet as keyof typeof XLSX_SHEETS][0][0]
    );
    await expectNoViewerError(window);
  } finally {
    await closeCatalaseWithin(app);
  }
});

test('a .pptx file renders a text outline, one block per slide', async () => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await openFromTree(window, 'deck.pptx');

    const slides = window.locator('.preview-pptx-slide');
    await expect(slides.first()).toBeVisible({ timeout: VIEWER_TIMEOUT_MS });

    // One rendered block per slide in the package — the outline's whole contract.
    await expect(slides).toHaveCount(PPTX_SLIDES.length);
    for (const [index, paragraphs] of PPTX_SLIDES.entries()) {
      for (const paragraph of paragraphs) {
        await expect(slides.nth(index)).toContainText(paragraph);
      }
    }
    await expectNoViewerError(window);
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * 1.0.25: "`.html`/`.htm` files now open directly into this Browser tab by default, with a
 * `{ }` button to switch to editing the raw source."
 *
 * The observable difference between the new behaviour and the old is which surface receives
 * the file: the browser preview host, or Monaco. Asserting the preview host is visible is
 * not enough on its own — it can be present from an earlier action — so this also asserts
 * the raw markup did NOT land in the editor.
 */
test('an .html file opens in the Browser tab rather than the code editor', async () => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    await openFromTree(window, 'page.html');

    // SELECTOR NOTE: these are ids (`#preview-host`, `#preview-url`), not the `.preview-*`
    // CLASSES the document viewers use. An earlier version of this test reached for
    // `.preview-host` and failed while the feature was working correctly — the browser tab
    // was open on the file with its iframe loaded. Worth recording, because the class and the
    // id share a name and only one of them exists.
    const previewHost = window.locator('#preview-host');
    await expect(previewHost).toBeVisible({ timeout: VIEWER_TIMEOUT_MS });
    await expect(previewHost).not.toHaveClass(/preview-hidden/);

    // The local static server serves it over http on an ephemeral port, so the URL bar
    // should show that rather than a file:// path.
    await expect(window.locator('#preview-url')).toHaveValue(/^https?:\/\/127\.0\.0\.1:\d+\//, {
      timeout: VIEWER_TIMEOUT_MS,
    });
    await expect(window.locator('#preview-url')).toHaveValue(/page\.html$/);

    // Rendered, not merely routed: the tab holds a real iframe for the page.
    await expect(previewHost.locator('iframe')).toHaveCount(1);

    // "…with a { } button to switch to editing the raw source" — the documented escape
    // hatch, which is the part that makes opening in the browser by default acceptable.
    await expect(window.locator('#view-html-source-btn')).toBeVisible();

    // The raw source must not have been dumped into Monaco as well.
    const editorText = await new WorkspacePanel(window)
      .editorContent.innerText()
      .catch(() => '');
    expect(
      editorText,
      'an .html file should open in the Browser tab, not as raw source in the editor'
    ).not.toContain('Hello from the fixture page');

    // And the escape hatch has to actually work, or "you can still edit the source" is just
    // a button. Clicking it should bring the raw markup into the editor.
    //
    // WHITESPACE: Monaco renders spaces in `.view-lines` as non-breaking spaces (U+00A0), so
    // a plain `toContain` on a phrase with spaces in it fails against text that is visibly
    // identical. Normalised here rather than matched on a single word, because a single word
    // would also match the rendered PAGE and so would not distinguish source from render.
    // The "Local models" banner is fixed over the top of the window and, on a machine with no
    // Ollama (every CI runner), can appear late and sit on this button. Dismiss it, and click
    // through the DOM so a banner that comes back for another state cannot swallow the click.
    await new OnboardingModal(window).dismissIfPresent();
    await window.locator('#view-html-source-btn').dispatchEvent('click');
    await expect
      .poll(
        async () =>
          (await new WorkspacePanel(window).editorContent.innerText().catch(() => '')).replace(
            /\s+/g,
            ' '
          ),
        {
          message: 'the { } button should open the raw .html source for editing',
          timeout: VIEWER_TIMEOUT_MS,
        }
      )
      .toContain('<h1>Hello from the fixture page</h1>');
  } finally {
    await closeCatalaseWithin(app);
  }
});
