import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCatalaseWithFolder, closeCatalaseWithin } from '../fixtures/electron-app';
import { OnboardingModal } from '../page-objects/OnboardingModal';
import { ChatPanel } from '../page-objects/ChatPanel';
import { WorkspacePanel } from '../page-objects/WorkspacePanel';
import { CONNECT_TIMEOUT_MS } from '../fixtures/status';

/**
 * 1.0.27's two agent-driven refresh fixes:
 *
 *   - the Explorer never updated after the agent created or changed files;
 *   - a document/Browser preview left open while the agent edited that same file kept
 *     showing the pre-edit content.
 *
 * Both hang off ONE callback in the build (`onFilesChanged`, raised by the chat module when
 * an agent turn reports file changes), which reloads the tree and then re-opens the active
 * preview. There is no filesystem watcher anywhere in the main process — confirmed by
 * inspection — so the refresh is specifically tied to an agent turn finishing, not to the
 * file changing. That is why these tests drive a real agent turn and cannot be reduced to
 * "write the file from the test and wait".
 *
 * TAGGED @live-ai, and run with `npm run test:live-ai`. They need a real model turn through
 * the locally-installed Ollama (same dependency as tests/chat.spec.ts) and real local
 * compute, so they are excluded from `test:ci` by the same convention as every other
 * live-model test here.
 *
 * INCONCLUSIVE IS NOT FAILURE. The claim under test is "the app refreshes when the agent
 * changes files", not "a small local model reliably decides to call a write tool". If the
 * turn finishes without the file appearing, the agent never did the thing whose consequence
 * is under test, so these skip with that stated rather than reporting a defect the evidence
 * does not support. A red result here therefore means something specific: the agent DID
 * write, and the UI did not follow.
 */

test.describe.configure({ timeout: 600_000 });

/** Generous: a local model on CPU, in Agent mode, with a tool call in the middle. */
const TURN_TIMEOUT_MS = 300_000;

let workspace: string;

test.beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'catalase-agentrefresh-'));
  fs.writeFileSync(
    path.join(workspace, 'README.md'),
    '# Scratch project\n\nORIGINAL-MARKER-TEXT\n',
    'utf-8'
  );
});

test.afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    /* %TEMP% gets reclaimed by the OS */
  }
});

/**
 * The model matters, and has to be chosen explicitly.
 *
 * MEASURED: with the app's own default pick (qwen2.5-coder:1.5b) an Agent turn on this
 * prompt finishes without ever calling the write tool, so there is no file change and
 * nothing to observe. qwen2.5-coder:7b calls `write_file` and the turn reports
 * "auto-approved (low risk) / Wrote 26 chars" — ~70s to the write on this machine. These
 * tests therefore select 7b rather than inheriting the default, and skip outright if no
 * suitable local model is installed, instead of reporting the small model's choice as an
 * app defect.
 */
const AGENT_MODEL = /qwen2\.5-coder:7b/;

async function selectAgentModel(window: Page): Promise<string | null> {
  const selector = window.locator('#model-selector');
  const values = await selector.locator('option').evaluateAll((opts) =>
    opts
      .filter((o) => !(o as HTMLOptionElement).disabled)
      .map((o) => (o as HTMLOptionElement).value)
  );
  const wanted = values.find((v) => AGENT_MODEL.test(v));
  if (!wanted) return null;
  await selector.selectOption(wanted);
  return wanted;
}

/** Puts chat into Agent mode with permission prompts off, so a turn can write unattended. */
async function enterAgentMode(window: Page): Promise<void> {
  const chat = new ChatPanel(window);
  await chat.setMode('agent');
  // The permission sub-dropdown only exists once Agent is chosen. Its three values are
  // manual / auto / edit_automatically; only the last lets a turn write without a modal
  // that no test can answer.
  const permission = window.locator('#chat-agent-permission-mode');
  await expect(permission).toBeVisible({ timeout: 15_000 });
  await permission.selectOption('edit_automatically');
}

/**
 * Waits for the agent to actually touch the filesystem, and reports whether it did.
 *
 * Deliberately NOT a wait on a progress indicator. 1.0.27's status line cycles through
 * playful, changing strings — measured: "🤔 Piecing it together…", "⏳ Still on the case…",
 * "👨‍🍳 Chef is cooking…" — and an earlier version of this file waited for
 * /Analyzing your request|Thinking|Gathering context/, which this build never shows. That
 * matcher resolved "not visible" immediately, the test read the disk before the turn had
 * begun, and both tests skipped as inconclusive while the feature worked. Waiting on the
 * side effect itself cannot go wrong that way.
 */
async function waitForAgentWrite(check: () => boolean, timeoutMs = 300_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

test('@live-ai the Explorer picks up a file the agent created', async ({}, testInfo) => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    const panel = new WorkspacePanel(window);
    await expect(chat.connectedStatus).toBeVisible({ timeout: CONNECT_TIMEOUT_MS });
    await expect(panel.fileTreeItem('README.md')).toBeVisible({ timeout: 60_000 });

    // The file must not be in the tree beforehand, or the assertion proves nothing.
    await expect(panel.fileTreeItem('agent_made_this.py')).toHaveCount(0);

    const model = await selectAgentModel(window);
    test.skip(
      model === null,
      'inconclusive: no local qwen2.5-coder:7b installed, and smaller local models do not ' +
        'reliably call the write tool on this prompt.'
    );
    await enterAgentMode(window);
    await chat.ask(
      'Create a new file named exactly agent_made_this.py in the project root. ' +
        'Its entire contents must be this one line: print("made by the agent")'
    );

    const onDisk = path.join(workspace, 'agent_made_this.py');
    const wrote = await waitForAgentWrite(() => fs.existsSync(onDisk));
    testInfo.annotations.push({
      type: 'measured',
      description: `model=${model}; agent wrote the file on disk: ${wrote}`,
    });
    test.skip(
      !wrote,
      'inconclusive: the agent turn finished without creating the file, so there was no ' +
        'file-change for the Explorer to pick up. Not evidence either way about the refresh.'
    );

    // The refresh fires when the turn FINISHES, not when the write lands, so this waits
    // past the remainder of the turn rather than expecting an instant update.
    await expect(
      panel.fileTreeItem('agent_made_this.py'),
      'the file is on disk, so the Explorer should show it without reopening the folder'
    ).toBeVisible({ timeout: 180_000 });
  } finally {
    await closeCatalaseWithin(app);
  }
});

/**
 * B15 — when the agent edits a file whose MARKDOWN preview is open, the preview is not
 * refreshed. The raw Markdown is opened in a new editor tab and focus moves to it, leaving
 * the stale rendered preview behind on an inactive tab.
 *
 * MEASURED on 1.0.27. One tab open, the rendered preview of README.md, active; agent told
 * to overwrite README.md; the write landed on disk at T+36s:
 *
 *   before      tabs [md:...README.md (active)]
 *               previewVisible true   editorVisible false
 *               preview text "Scratch / ORIGINAL-MARKER-TEXT"
 *
 *   T+5s .. T+120s (identical at every sample)
 *               tabs [md:...README.md (inactive), README.md (ACTIVE)]
 *               previewVisible false  editorVisible true
 *               preview text still "Scratch / ORIGINAL-MARKER-TEXT"
 *               document.title switched from "preview:md:...README.md" to "...README.md"
 *
 * So two things go wrong, and the second is the worse one: the preview keeps pre-edit
 * content, AND the user is moved out of the rendered view into the raw source without
 * asking.
 *
 * ROOT CAUSE. The post-turn refresh takes the active tab key, matches it against the
 * preview prefixes ["preview:md:", "preview:img:", "preview:pdf:", "preview:docx:",
 * "preview:xlsx:", "preview:pptx:"], strips the prefix and hands the bare path to the
 * app's generic "open this file" function. For `.pdf`, images and the three Office types
 * that function re-opens the correct viewer, so the refresh works. `.md` matches none of
 * its viewer extension sets, so it falls through to the plain-text branch and opens the
 * file in Monaco. The Markdown preview is created by a separate function behind the 👁
 * button, which the generic opener never calls — so `preview:md:` is listed as refreshable
 * by a handler that has no way to refresh it.
 *
 * SCOPE, stated precisely. The release notes list "Word/Excel/PowerPoint/PDF/image
 * previews, and the Browser preview" as auto-refreshing and do NOT mention Markdown, so
 * this is not a broken promise in the notes; the feature summary's "These previews now
 * auto-refresh" does read as including the Markdown preview. The Office/PDF/image paths
 * could not be exercised end to end here: driving them needs an agent turn that rewrites a
 * valid .docx/.xlsx/.pptx/PDF binary, which a local text model cannot author. Their
 * dispatch is correct by inspection; that is not the same as measured, and is not claimed
 * as such.
 *
 * Tagged @known-bug: kept out of `test:ci`, run by `npm run test:known-bugs`.
 */
test('@known-bug @live-ai an open Markdown preview follows an agent edit to that file', async ({}, testInfo) => {
  const { app, window } = await launchCatalaseWithFolder(workspace);
  try {
    await new OnboardingModal(window).dismissIfPresent();
    const chat = new ChatPanel(window);
    const panel = new WorkspacePanel(window);
    await expect(chat.connectedStatus).toBeVisible({ timeout: CONNECT_TIMEOUT_MS });

    // Open README.md's rendered preview and leave it open, which is the reported scenario.
    await panel.fileTreeItem('README.md').click();
    await expect(window.locator('#open-md-preview-btn')).toBeVisible({ timeout: 30_000 });
    await window.locator('#open-md-preview-btn').click();
    const preview = window.locator('#preview-content');
    await expect(preview).toContainText('ORIGINAL-MARKER-TEXT', { timeout: 60_000 });

    const model = await selectAgentModel(window);
    test.skip(
      model === null,
      'inconclusive: no local qwen2.5-coder:7b installed, and smaller local models do not ' +
        'reliably call the write tool on this prompt.'
    );
    await enterAgentMode(window);
    // Phrased as a whole-file write rather than a find-and-replace: measured, the 7b model
    // completes the write-shaped task reliably and times out on the edit-shaped one, and an
    // inconclusive run tells us nothing about the refresh.
    await chat.ask(
      'Use the write_file tool to overwrite the existing file README.md in the project ' +
        'root. Its entire new contents must be exactly these two lines:' +
        String.fromCharCode(10) +
        '# Scratch' +
        String.fromCharCode(10) +
        'UPDATED-MARKER-TEXT'
    );

    const readme = path.join(workspace, 'README.md');
    const edited = await waitForAgentWrite(() =>
      fs.readFileSync(readme, 'utf-8').includes('UPDATED-MARKER-TEXT')
    );
    testInfo.annotations.push({
      type: 'measured',
      description: `model=${model}; README.md on disk now contains UPDATED-MARKER-TEXT: ${edited}`,
    });
    test.skip(
      !edited,
      'inconclusive: the agent turn finished without making the edit, so there was no ' +
        'change for the preview to follow.'
    );

    // Give the turn time to finish and the post-turn refresh to run.
    await window.waitForTimeout(20_000);

    const after = await window.evaluate(() => ({
      tabs: Array.from(document.querySelectorAll('.editor-tab')).map((t) => ({
        text: ((t as HTMLElement).innerText || '').replace(/\s*×\s*$/, '').trim(),
        active: (t as HTMLElement).className.includes('active'),
      })),
      previewText: document.getElementById('preview-content')?.innerText ?? '',
      title: document.title,
    }));
    testInfo.annotations.push({ type: 'measured', description: JSON.stringify(after) });

    expect(
      after.tabs.filter((t) => t.active).map((t) => t.text).join(),
      'the agent edit must not move the user out of the rendered preview into the raw source'
    ).toMatch(/^.*md:/);

    await expect(
      preview,
      'the preview was open while the agent edited the file it is showing, so it should no ' +
        'longer be displaying the pre-edit text'
    ).toContainText('UPDATED-MARKER-TEXT', { timeout: 60_000 });
    await expect(preview).not.toContainText('ORIGINAL-MARKER-TEXT');
  } finally {
    await closeCatalaseWithin(app);
  }
});
