// Catalase — renderer entry point.
// Monaco editor with multi-tab file open/save, a file tree (open-folder +
// git status overlay), an AI chat sidebar, and an integrated terminal.
import * as monaco from 'monaco-editor';
import { createChatPanel } from './chatPanel.js';
import { getEffectiveChatRoot, resetToProjectForFolderOpen } from './chatContext.js';
import { createTerminalPanel } from './terminalPanel.js';
import { createSettingsPanel } from './settingsPanel.js';
import { createMarketplacePanel } from './marketplacePanel.js';
import { createSessionHistoryPanel } from './sessionHistoryPanel.js';
import { createAgentOfficePanel } from './agentOfficePanel.js';
import { registerInlineCompletion } from './inlineCompletion.js';
import { showErrorToast, showToast, installGlobalErrorHandler } from './toast.js';
import { makeResizable, makeSplitResizable, reclampAllHorizontalPanels } from './resizablePanels.js';
import { loadOrderSync, loadSavedOrderSync, clearSavedOrder, saveOrder, applyOrder, makePanelReorderable } from './panelOrder.js';
import { createOnboarding } from './onboarding.js';
import { createOllamaBanner } from './ollamaSetup.js';
import { createStartupGate, runWhenBackendReady, runOnEveryBackendReady } from './startupGate.js';
import { createFileTree } from './fileTree.js';
import { showPromptDialog } from './promptDialog.js';
import { createTabManager } from './tabs.js';
import { openMarkdownPreview, openImagePreview, openPdfPreview, openDocxPreview, openXlsxPreview, openPptxPreview, createBrowserPreview } from './previewPane.js';
import { createGitPanel } from './gitPanel.js';
import { createLspManager, detectLspLanguage } from './lsp.js';
import { buildRepoMap, updateRepoMapFile, findFileInRepoMap } from './repoMapClient.js';
import { createSymbolSearch } from './symbolSearch.js';
import { iconButtonHtml } from './icons.js';
import { VIEW_MODES, applyViewMode, detectCurrentViewMode } from './viewModes.js';

document.getElementById('agent-office-toggle').innerHTML = iconButtonHtml('agent', 'Agent Office');
document.getElementById('session-history-toggle').innerHTML = iconButtonHtml('clock', 'Conversations');
document.getElementById('marketplace-toggle').innerHTML = iconButtonHtml('store', 'Marketplace');
document.getElementById('settings-toggle').innerHTML = iconButtonHtml('settings', 'Settings');
document.getElementById('view-mode-editor-first').innerHTML = iconButtonHtml('layoutEditor', 'Editor');
document.getElementById('view-mode-chat-first').innerHTML = iconButtonHtml('layoutChat', 'Chat');
document.getElementById('view-mode-zen').innerHTML = iconButtonHtml('layoutZen', 'Zen');
document.getElementById('zen-exit-btn').innerHTML = iconButtonHtml('layoutEditor', 'Exit focus');
import { takeVcmSnapshot } from './vcmClient.js';
import { createVcmRestoreBanner } from './vcmRestoreBanner.js';
import { startActivity, scheduleActivity } from './activityLog.js';
import { createActivityDashboard } from './activityDashboard.js';

// Monaco's language services normally run in web workers, loaded by URL.
// Under the Vite dev server those URLs resolve fine, but in the PACKAGED
// app the renderer is served over file:// from inside an asar archive,
// where they do not — every attempt failed with "Unexpected usage at
// _u.loadForeignModule". That was not just noisy toasts: it disrupted
// renderer execution badly enough that clicking Accept on an agent tool
// call never sent the decision back, leaving the backend stuck at
// "awaiting approval" indefinitely.
//
// Disabling the workers entirely is the right trade for this app: real
// language intelligence comes from actual LSP servers (see lsp.js —
// pyright and friends), so Monaco's built-in workers were only ever
// duplicating syntax-level validation.
//
// Disabling the workers is NOT a viable fix here, though it looks like
// one: returning null from getWorker() throws "Cannot read properties of
// null (reading 'then')" (the caller awaits the result), and throwing
// instead makes Monaco take a main-thread fallback path that itself calls
// loadForeignModule and dies with the same "Unexpected usage". Both were
// tried against the real packaged build and both still broke it.
//
// The fix is to give Monaco workers it can actually construct. Vite
// rewrites `new Worker(new URL(..., import.meta.url), {type:'module'})`
// into a real bundled worker chunk with a correct relative URL, which
// resolves under file:// inside the asar — unlike the URLs Monaco derives
// on its own. Each language service gets its own worker, matching how
// monaco-editor is designed to be bundled.
//
// Verified against the packaged asar via
// scripts/verify-packaged-renderer.js, not just the dev server — the dev
// server resolved Monaco's default URLs fine and so never reproduced this.
self.MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case 'json':
        return new Worker(new URL('monaco-editor/esm/vs/language/json/json.worker.js', import.meta.url), { type: 'module' });
      case 'css':
      case 'scss':
      case 'less':
        return new Worker(new URL('monaco-editor/esm/vs/language/css/css.worker.js', import.meta.url), { type: 'module' });
      case 'html':
      case 'handlebars':
      case 'razor':
        return new Worker(new URL('monaco-editor/esm/vs/language/html/html.worker.js', import.meta.url), { type: 'module' });
      case 'typescript':
      case 'javascript':
        return new Worker(new URL('monaco-editor/esm/vs/language/typescript/ts.worker.js', import.meta.url), { type: 'module' });
      default:
        return new Worker(new URL('monaco-editor/esm/vs/editor/editor.worker.js', import.meta.url), { type: 'module' });
    }
  },
};

// Installed before anything else can throw: an uncaught renderer error
// would otherwise die in the console with the UI simply appearing frozen,
// giving the user no signal that anything broke.
installGlobalErrorHandler();

// Backend-readiness coordination. Installed before Monaco so deferred work
// is registered before anything can need it.
//
// NOTE: this deliberately does NOT block the UI. An earlier version put a
// full-window overlay here and it caused a worse bug than the one it was
// meant to solve -- a user reported "constantly observing a blank screen",
// because an opaque overlay that waits on the backend turns ANY missed
// readiness signal into a black window over a perfectly working app. The
// editor, file tree, tabs, terminal and git panel need no backend at all and
// must never be hidden behind its startup. Progress is reported where it
// belongs instead: chat's own status line ("Starting the AI backend…") and
// the activity dashboard's "Indexing workspace" entry.
createStartupGate(document.getElementById('startup-gate-host'));

const editor = monaco.editor.create(document.getElementById('editor'), {
  theme: 'vs-dark',
  automaticLayout: true,
});

function showFileError(error) {
  // Non-blocking toast rather than window.alert(): alert() freezes the whole
  // renderer until dismissed, which is disproportionate for a file error and
  // genuinely disruptive if it fires mid-keystroke. The structured
  // {code, message, hint} shape is rendered as distinct lines (spec UX-09).
  showErrorToast(error);
}

function updateWindowTitle(filePath) {
  // RCA (2026-10-29, user-reported): the read-only "Plan" tab Plan mode
  // opens (tabs.js's PLAN_TAB_KEY, 'untitled:Plan') was treated like any
  // other untitled file here, so switching to it set the window title to
  // "Catalase — Plan" -- and because nothing about picking a different
  // Agent permission mode in the chat panel ever changes the ACTIVE EDITOR
  // TAB (those are two unrelated pieces of state), the title stayed stuck
  // on "Plan" indefinitely after the user moved on to Agent/Chat mode,
  // reading as if the app itself were still "in Plan mode" when it wasn't.
  // The Plan tab is a synthetic review surface, not a real file -- it
  // never deserves to be the thing the window title names, the same way
  // it's never been considered "no file open" either. Falls through to
  // the exact same bare-"Catalase" title as the no-tab-open case below.
  if (!filePath || tabs.isPlanTab(filePath)) {
    document.title = 'Catalase';
    syncMarkdownPreviewButton(null);
    return;
  }
  const isUntitledPath = filePath.startsWith('untitled:');
  const dirty = tabs.isDirty(filePath);
  const label = isUntitledPath ? filePath.slice('untitled:'.length) : filePath;
  document.title = `${dirty ? '● ' : ''}Catalase — ${label}`;
  syncMarkdownPreviewButton(filePath);
  // Switching away from the Browser tab to any other tab must hide "View
  // source" -- it only makes sense while that tab is the active one.
  if (filePath !== 'preview:browser') document.getElementById('view-html-source-btn').hidden = true;
  else syncHtmlSourceButton();
}

// 👁 Preview button (1.0.22): visible only when the active tab is an
// editable .md file (not a preview tab itself, not any other language) --
// see openFileAtPath's comment for why .md intentionally stays a normal
// editable tab rather than always opening straight into a render.
function syncMarkdownPreviewButton(filePath) {
  const btn = document.getElementById('open-md-preview-btn');
  const isMd = Boolean(filePath) && !filePath.startsWith('preview:') && filePath.toLowerCase().endsWith('.md');
  btn.hidden = !isMd;
}

// "View source" button (1.0.25): the mirror image of the Markdown preview
// button above -- .html defaults to the RENDERED Browser-tab view (per
// explicit user choice), so this is the opt-in path back to plain editable
// Monaco text, visible only while the Browser tab is actively showing a
// file-tree-opened .html file (not a manually typed URL, and not a
// workspace-less preview with nothing to toggle back to in that same way --
// those still get a button since the file path itself is always known).
function syncHtmlSourceButton() {
  const btn = document.getElementById('view-html-source-btn');
  const sourcePath = browserPreview.getCurrentSourcePath();
  btn.hidden = !sourcePath;
}

const lsp = createLspManager({ monaco });

const tabBarEl = document.getElementById('editor-tabs');
const editorEl = document.getElementById('editor');
const previewHostEl = document.getElementById('preview-host');
const previewContentEl = document.getElementById('preview-content');
const tabs = createTabManager({
  monaco,
  editor,
  editorEl,
  previewHostEl,
  previewContentEl,
  tabBarEl,
  onActiveChange: (filePath) => updateWindowTitle(filePath),
  confirmDiscard: async (name) => window.confirm(`${name} has unsaved changes. Close anyway and discard them?`),
  onFileOpened: (filePath, content) => {
    const language = detectLspLanguage(filePath);
    const workspaceRoot = fileTree.getWorkspaceRoot();
    if (language && workspaceRoot) {
      lsp.notifyDocOpened(filePath, content, language, workspaceRoot);
    }
  },
  onFileContentChanged: (filePath, content) => {
    const language = detectLspLanguage(filePath);
    if (language) lsp.notifyDocChanged(filePath, content, language);
  },
  // syncReopenLastTabBtn is a hoisted function declaration (defined later
  // in this file) -- safe to reference here despite the earlier position,
  // same reasoning as toggleOverlayPanelExclusive's existing forward-ref
  // above: this callback only ever RUNS later, on an actual render() call,
  // never during this synchronous createTabManager(...) call itself.
  onTabsChanged: () => syncReopenLastTabBtn(),
});

// Built-in browser preview tab (1.0.22) -- see previewPane.js's header
// comment. Defaults to the open workspace's static-preview server
// (main/previewServer.js) when opened with no URL already entered; the
// toolbar's URL field also accepts any http(s) address, so this is a
// general-purpose browser tab, not just a project-file viewer.
const browserPreview = createBrowserPreview(tabs, {
  urlInputEl: document.getElementById('preview-url'),
  reloadBtnEl: document.getElementById('preview-reload'),
  popoutBtnEl: document.getElementById('preview-popout'),
  getPreviewInfo: () => window.catalase.preview.info(),
});
document.getElementById('open-browser-tab-btn').addEventListener('click', () => browserPreview.openTab());

// Reopens whatever file-backed tab (regular file, or a docx/xlsx/pptx/pdf/
// image/markdown preview) was most recently closed -- docx/xlsx/pptx/pdf/
// image previews have no dedicated reopen button of their own the way
// Browser does (🌐), so closing one by accident meant going back to the
// Explorer tree to find the source file again. Hoisted function
// declaration (not a const arrow) so it's safe to reference from
// createTabManager's onTabsChanged callback above despite being textually
// defined after that call.
const reopenLastTabBtn = document.getElementById('reopen-last-tab-btn');
function syncReopenLastTabBtn() {
  reopenLastTabBtn.hidden = !tabs.getLastClosedFilePath();
}
reopenLastTabBtn.addEventListener('click', () => {
  const path = tabs.getLastClosedFilePath();
  if (path) openFileAtPath(path);
});

document.getElementById('open-md-preview-btn').addEventListener('click', () => {
  const activePath = tabs.getActiveFilePath();
  if (!activePath || !activePath.toLowerCase().endsWith('.md')) return;
  // Captured directly from the markdown tab's OWN Monaco model, not
  // editor.getModel() -- by the time onDomTab's onShow callback runs
  // (after switching to the preview tab), editor.getModel() would already
  // be null/the preview's own placeholder, not the markdown file's model.
  // getModelForFile is a small lookup tabs.js exposes for exactly this.
  const mdModel = tabs.getModelForFile(activePath);
  openMarkdownPreview(tabs, activePath, () => mdModel?.getValue() ?? '');
});

document.getElementById('view-html-source-btn').addEventListener('click', () => {
  const sourcePath = browserPreview.getCurrentSourcePath();
  if (sourcePath) window.catalase.openPath(sourcePath).then((result) => {
    if (result.error) { showFileError(result.error); return; }
    tabs.openOrFocus(result.filePath, result.content);
  });
});

// Built-in doc viewers (1.0.22): markdown/PDF/image files open into a
// preview tab instead of raw Monaco. Deliberately NOT routed for .md --
// markdown is still genuinely plain text developers edit directly, so it
// stays a normal editable tab; a separate "Preview" affordance would be the
// right UX for toggling a rendered view, but opening straight into a
// read-only render on every .md click would fight the common "edit the
// README" case. PDFs and images were never editable in Monaco anyway
// (binary content shown as garbage), so for THOSE extensions a viewer tab
// is strictly better than what existed before (nothing usable).
const PDF_EXT = new Set(['.pdf']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
// 1.0.25: lightweight in-app renderers for Office formats -- see
// previewPane.js's header comment for the libraries and their exact
// fidelity (docx/xlsx are full renders; pptx is a text outline, not a
// visual slide view, since no mature lightweight pure-JS slide renderer
// exists). All three were previously unhandled: file:openPath's raw
// fs.readFile(filePath, 'utf-8') silently force-decoded the binary
// ZIP/OOXML bytes as text and dumped the resulting garbage into Monaco.
const DOCX_EXT = new Set(['.docx']);
const XLSX_EXT = new Set(['.xlsx']);
const PPTX_EXT = new Set(['.pptx']);
// 1.0.25: .html/.htm preview by default in the Browser tab, matching how
// .pdf/images already route into a dedicated viewer instead of plain
// Monaco text -- per explicit user choice, HTML defaults to the rendered
// view (opposite of .md, which defaults to source + opt-in preview,
// because most .html files in a project are demo/output artifacts to
// LOOK AT, not hand-edit, while markdown is routinely hand-edited prose).
const HTML_EXT = new Set(['.html', '.htm']);

function extOf(filePath) {
  const dot = filePath.lastIndexOf('.');
  return dot >= 0 ? filePath.slice(dot).toLowerCase() : '';
}

// Makes `filePath` relative to `root` using forward slashes, for handing to
// previewServer.js's static server (which serves the workspace rooted at
// `/`). Deliberately simple string-prefix logic, not a full path library --
// renderer code has no access to Node's `path.relative`, and every path
// here already comes from the SAME file tree (so casing/separators match).
function relativeToRoot(filePath, root) {
  if (!root) return null;
  const normFile = filePath.replace(/\\/g, '/');
  const normRoot = root.replace(/\\/g, '/').replace(/\/$/, '');
  if (!normFile.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) return null;
  return normFile.slice(normRoot.length + 1);
}

async function openFileAtPath(filePath, lineNumber) {
  const ext = extOf(filePath);
  if (HTML_EXT.has(ext)) {
    const root = fileTree.getWorkspaceRoot();
    const relPath = relativeToRoot(filePath, root);
    if (relPath !== null) {
      const info = await window.catalase.preview.info();
      if (info) browserPreview.openTab(relPath, `http://127.0.0.1:${info.port}/${relPath}`, filePath);
      else browserPreview.openTab(relPath, undefined, filePath);
    } else {
      // No workspace open (a standalone .html opened via File > Open) --
      // the preview server has nothing to serve it relative to, so point
      // the iframe straight at the file. allow-same-origin already covers
      // a plain static page; no relative-asset resolution is expected here.
      browserPreview.openTab(null, `file:///${filePath.replace(/\\/g, '/')}`, filePath);
    }
    syncHtmlSourceButton();
    return;
  }
  if (PDF_EXT.has(ext) || IMAGE_EXT.has(ext) || DOCX_EXT.has(ext) || XLSX_EXT.has(ext) || PPTX_EXT.has(ext)) {
    const result = await window.catalase.openBinary(filePath);
    if (result.error) {
      showFileError(result.error);
      return;
    }
    if (PDF_EXT.has(ext)) {
      await openPdfPreview(tabs, result.filePath, result.base64);
    } else if (IMAGE_EXT.has(ext)) {
      openImagePreview(tabs, result.filePath, `data:${result.mimeType};base64,${result.base64}`);
    } else if (DOCX_EXT.has(ext)) {
      await openDocxPreview(tabs, result.filePath, result.base64);
    } else if (XLSX_EXT.has(ext)) {
      await openXlsxPreview(tabs, result.filePath, result.base64);
    } else {
      await openPptxPreview(tabs, result.filePath, result.base64);
    }
    return;
  }
  const result = await window.catalase.openPath(filePath);
  if (result.error) {
    showFileError(result.error);
    return;
  }
  tabs.openOrFocus(result.filePath, result.content);
  if (lineNumber) {
    editor.revealLineInCenter(lineNumber);
    editor.setPosition({ lineNumber, column: 1 });
    editor.focus();
  }
}

// Cross-file go-to-definition (F12 / Ctrl+click / lsp.js's
// registerDefinitionProvider): Monaco's DefinitionProvider can return a
// location in a file that ISN'T currently open, but without an editor
// opener registered Monaco has no model for that uri and just does
// nothing -- the jump would silently fail for any definition outside the
// current file, which is the common case (jumping into another module or
// a library). registerEditorOpener is Monaco's hook for exactly this: it's
// asked to open a location itself, real file I/O and all, instead of
// Monaco assuming a model already exists.
monaco.editor.registerEditorOpener({
  openCodeEditor(_source, resource, selectionOrPosition) {
    const filePath = resource.fsPath || resource.path;
    const lineNumber = selectionOrPosition
      ? (selectionOrPosition.startLineNumber || selectionOrPosition.lineNumber)
      : undefined;
    openFileAtPath(filePath, lineNumber);
    return true; // handled -- Monaco should not also try its own default (no-op) behavior
  },
});

// Resolves a bare filename (as it appears in a chat message, e.g.
// "cost_tracker.py") to a real path via the repo map's symbol index, then
// opens it at the referenced line. Falls back to a no-op with a console
// warning if the workspace hasn't been indexed or the file isn't found —
// this is best-effort UX, not a hard requirement (spec UX-05 acceptance is
// about the link being clickable/present, not a 100%-resolution guarantee).
async function openFileLineFromChat(fileRef, lineNumber) {
  const workspaceRoot = fileTree.getWorkspaceRoot();
  if (!workspaceRoot) {
    console.warn('[chat-link] no workspace open, cannot resolve', fileRef);
    return;
  }
  // The model may reference either a bare filename or something closer to
  // a full relative path — resolve by the last path segment against the
  // repo map's file-path index (find_file), not the symbol-name index.
  const baseName = fileRef.split(/[\\/]/).pop();
  const findResult = await findFileInRepoMap(workspaceRoot, baseName);
  if (findResult.error || !findResult.paths?.length) {
    console.warn('[chat-link] could not resolve', fileRef, 'via repo map');
    return;
  }
  await openFileAtPath(findResult.paths[0], lineNumber);
}

async function openFileViaDialog() {
  const result = await window.catalase.openFile();
  if (!result) return;
  if (result.error) {
    showFileError(result.error);
    return;
  }
  tabs.openOrFocus(result.filePath, result.content);
}

function newFile() {
  tabs.openUntitled();
}

async function saveActiveFile({ forceDialog = false } = {}) {
  const filePath = tabs.getActiveFilePath();
  if (!filePath) return;
  const content = editor.getValue();
  const isUntitled = tabs.isUntitled(filePath);
  const targetPath = isUntitled || forceDialog ? null : filePath;
  const result = await window.catalase.saveFile({ filePath: targetPath, content });
  if (result.error) {
    showFileError(result.error);
    return;
  }
  if (result.saved) {
    if (filePath !== result.filePath) {
      tabs.rekey(filePath, result.filePath);
    }
    tabs.markSaved(result.filePath);
    fileTree.refreshGitStatus();
    gitPanelHandle.refresh();
    const workspaceRoot = fileTree.getWorkspaceRoot();
    if (workspaceRoot) updateRepoMapFile(workspaceRoot, result.filePath);
  }
}

function saveActiveFileAs() {
  return saveActiveFile({ forceDialog: true });
}

async function closeActiveTab() {
  const filePath = tabs.getActiveFilePath();
  if (!filePath) return;
  await tabs.closeTab(filePath);
}

editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO, openFileViaDialog);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveActiveFile);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, saveActiveFileAs);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN, newFile);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, closeActiveTab);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Tab, () => tabs.cycleTab(1));
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Tab, () => tabs.cycleTab(-1));

// Code references (spec Agent Interaction Model): select code in Monaco,
// press Alt+K, and a `filename.ext:L10-L25` token (or just `:L10` for a
// single-line selection) is inserted into the chat input at the cursor —
// lets the user point the model at a specific snippet without typing the
// file:line by hand.
function insertCodeReferenceFromSelection() {
  const filePath = tabs.getActiveFilePath();
  const selection = editor.getSelection();
  if (!filePath || !selection || tabs.isUntitled(filePath)) return;
  const fileName = filePath.split(/[\\/]/).pop();
  const startLine = selection.startLineNumber;
  const endLine = selection.endLineNumber;
  const lineRange = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  chatPanelHandle.insertCodeReference(`${fileName}:${lineRange}`);
}
editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyK, insertCodeReferenceFromSelection);
// Test hook (same pattern as window.__catalaseEditor/__catalaseFileTree):
// addCommand's keybinding is dispatched through Monaco's internal keybinding
// service, not plain DOM keydown, so a headless smoke test can't fire a
// real Alt+K keystroke the way it fires a <textarea> KeyboardEvent —
// exposing the handler directly lets the test call the exact same code
// path a real Alt+K press would invoke.
window.__catalaseInsertCodeReference = insertCodeReferenceFromSelection;

// Right-click "Explain function" / "Explain selection" (spec E2E-03,
// UX-05: "every AI response references the source file:line it used").
// Monaco's editor.addAction registers a REAL context-menu entry (not a
// custom-drawn menu) — contextMenuGroupId places it in the
// "navigation"-adjacent group so it doesn't get buried under Monaco's many
// built-in items, contextMenuOrder controls its position within that group.
function explainSelectionOrFunction() {
  const filePath = tabs.getActiveFilePath();
  if (!filePath || tabs.isUntitled(filePath)) return;
  const model = editor.getModel();
  const selection = editor.getSelection();
  const fileName = filePath.split(/[\\/]/).pop();
  const hasRealSelection = selection && !selection.isEmpty();
  // No selection: fall back to the current line, matching what a user
  // right-clicking mid-function (cursor placed, nothing highlighted) would
  // expect explained — the line they clicked on, not the whole file.
  const startLine = hasRealSelection ? selection.startLineNumber : editor.getPosition().lineNumber;
  const endLine = hasRealSelection ? selection.endLineNumber : startLine;
  const codeText = model.getValueInRange(
    hasRealSelection ? selection : { startLineNumber: startLine, startColumn: 1, endLineNumber: endLine, endColumn: model.getLineMaxColumn(endLine) }
  );
  const lineRange = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  const prompt = `Explain this code from \`${fileName}:${lineRange}\`:\n\n\`\`\`\n${codeText}\n\`\`\``;
  chatPanelHandle.submitPrefilledMessage(prompt);
}
editor.addAction({
  id: 'catalase.explainSelection',
  label: 'Explain with Catalase',
  contextMenuGroupId: 'catalase',
  contextMenuOrder: 1,
  run: explainSelectionOrFunction,
});
// Test hook — same reasoning as __catalaseInsertCodeReference: driving a
// real Monaco context-menu click in a headless Electron smoke test is
// possible but brittle (menu is rendered async, positioned by viewport);
// exposing the action's own run() function lets the test invoke the exact
// same code path a real right-click → "Explain with Catalase" click would.
window.__catalaseExplainSelection = explainSelectionOrFunction;
// Also bind at the window level: Ctrl+Tab only reaches Monaco's own command
// dispatcher when the editor has focus, but a user cycling tabs is often
// focused on the tab bar or sidebar instead.
window.addEventListener('keydown', (event) => {
  if (!event.ctrlKey || event.key !== 'Tab') return;
  event.preventDefault();
  tabs.cycleTab(event.shiftKey ? -1 : 1);
});
// Same gap, same fix, for Ctrl+W (close active tab). The Monaco-only binding
// a few lines above (editor.addCommand(... KeyW, closeActiveTab)) silently
// never fires whenever a PREVIEW tab is active -- Browser/PDF/image/docx/
// xlsx/pptx previews all hide/empty the Monaco instance while shown, so it
// never has focus, so Ctrl+W pressed while looking at e.g. the Browser tab
// did nothing. Plausibly contributed to the unresolved "closing native
// browser doesn't show editor" report (TEST_TRACKER #93): a user pressing
// Ctrl+W on the Browser tab expecting it to close, getting no response, is
// a very plausible lead-in to then trying something else (closing the real
// OS browser window instead) and getting confused about which window's
// close did what. Window-level listener covers every focus target the
// Monaco-only binding couldn't, mirroring the Ctrl+Tab fix immediately
// above; Monaco's own binding stays as the fast path when it IS focused.
window.addEventListener('keydown', (event) => {
  if (!event.ctrlKey || event.key.toLowerCase() !== 'w') return;
  event.preventDefault();
  closeActiveTab();
});

const fileTree = createFileTree(document.getElementById('file-tree-sidebar'), {
  onOpenFile: openFileAtPath,
});

const gitPanelHandle = createGitPanel(document.getElementById('git-panel-sidebar'), { monaco });
gitPanelHandle.refresh();

createActivityDashboard(document.getElementById('activity-dashboard-host'));

// createTerminalPanel is async (spawns a local PTY); the chat panel needs
// its handle for the @terminal reference (getRecentOutput) but must not
// block its own construction on that -- terminalPanelHandle starts null
// and getTerminalOutput's lazy lookup just returns '' until the promise
// resolves, which happens near-instantly in practice.
let terminalPanelHandle = null;
createTerminalPanel(document.getElementById('terminal-panel')).then((handle) => {
  terminalPanelHandle = handle;
});

// Doc-viewer/Browser-preview counterpart to fileTree.reloadTree() above:
// all six doc-preview kinds (md/img/pdf/docx/xlsx/pptx) snapshot their
// content once at open time -- openFileAtPath fetches fresh bytes from
// disk and re-renders, but nothing re-calls it automatically, so a preview
// left open while the agent rewrites that same file keeps showing the
// pre-edit version. Browser preview has the same gap: its iframe only
// re-fetches on an explicit reload/navigate, not on its own. Re-running
// whichever one is CURRENTLY ACTIVE (not every open tab -- there's no
// batching need here since at most one preview tab can be visible at a
// time) covers both the same way reloadTree() covers the Explorer.
const PREVIEW_KEY_PREFIXES = ['preview:md:', 'preview:img:', 'preview:pdf:', 'preview:docx:', 'preview:xlsx:', 'preview:pptx:'];
async function refreshActivePreviewIfStale() {
  const activePath = tabs.getActiveFilePath();
  if (!activePath) return;
  if (activePath === 'preview:browser') {
    browserPreview.reload();
    return;
  }
  const prefix = PREVIEW_KEY_PREFIXES.find((p) => activePath.startsWith(p));
  if (!prefix) return;
  const filePath = activePath.slice(prefix.length);
  // A Markdown preview has no binary opener of its own: openFileAtPath()
  // would open the raw source in the editor (and steal focus) -- re-render
  // the preview from the file's fresh contents instead.
  if (prefix === 'preview:md:') {
    const result = await window.catalase.openPath(filePath);
    if (result.error) return;
    // The user may have switched tabs while the read was in flight.
    if (tabs.getActiveFilePath() !== activePath) return;
    openMarkdownPreview(tabs, filePath, () => result.content);
    return;
  }
  openFileAtPath(filePath);
}

const chatPanelHandle = createChatPanel(document.getElementById('chat-sidebar'), {
  monaco,
  onOpenFileLine: openFileLineFromChat,
  getWorkspaceRoot: () => fileTree.getWorkspaceRoot(),
  onRemembered: () => takeVcmSnapshotForCurrentWorkspace('remember'),
  onFilesChanged: () => { fileTree.reloadTree(); refreshActivePreviewIfStale(); },
  onShowPlan: (markdownText) => tabs.showPlan(markdownText),
  getTerminalOutput: () => (terminalPanelHandle ? terminalPanelHandle.getRecentOutput() : ''),
  // Wired to the same toggleOverlayPanelExclusive() the real Settings/
  // Conversations buttons already use, so "/config" and "/resume" open the
  // identical panel a click would -- not a second, parallel settings/
  // session-picker surface. toggleOverlayPanelExclusive is a hoisted
  // function declaration (defined later in this file), so it's already
  // callable here despite the earlier position in file order.
  onOpenSettings: () => toggleOverlayPanelExclusive('settings'),
  onOpenConversations: () => toggleOverlayPanelExclusive('conversations'),
  // Git panel has no dedicated overlay toggle -- the diff view lives inline
  // in the left sidebar's Source Control section, so "/diff" scrolls that
  // section into view and opens the diff for the first changed file (or
  // says there is nothing to show).  
  onOpenDiff: () => {
    document.getElementById('git-panel-sidebar')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return gitPanelHandle.openDiffView();
  },
});

// Global, folder-independent chat (new in 1.0.22): if the app launches with
// no folder restored from a previous session and no CLI-argument path (see
// main/main.js's openWorkspaceFromArgvOrLastSession, which pushes a root via
// workspace:onRootChanged — async, so this can't just check synchronously at
// module load), load the GLOBAL conversation history instead of leaving
// chat on an ephemeral, never-persisted session id until a folder happens to
// be opened. 800ms is generous slack for that IPC round trip (main process
// is already fully initialized and pushes immediately once the window's
// ready) without being long enough for a user to notice chat sitting idle.
// If a folder DOES open within the window, fileTree.setOnFolderOpened's own
// restoreHistory(root) call below takes over and this is a no-op (chat
// already correctly switches to that project's own history).
// The 800ms above was sized for an IPC round trip but the call it makes is a
// BACKEND request -- and the measured cold start is ~37s, so on a packaged
// launch this fired against a backend that was never going to answer and
// global chat history silently never restored. Wait for real readiness
// instead of a guessed constant; the 800ms delay is kept only as the
// "has a folder opened yet?" settling window it was actually good for.
runWhenBackendReady('global-chat-history', () => {
  setTimeout(() => {
    if (!fileTree.getWorkspaceRoot()) {
      chatPanelHandle.restoreHistory(null);
    }
  }, 800);
});

// 💬 Default-chat toggle button re-sync (1.0.22): the button's "is there a
// project to toggle to" state must track the REAL workspace root, which can
// change via paths that don't run through setOnFolderOpened's callback --
// most notably Close Folder (fileTree.js's resetToNoFolderOpen() returns
// early and never calls onFolderOpened at all). window.catalase.workspace.
// onRootChanged fires on every root change (open via CLI arg/dialog, AND
// close), so subscribing here independently of fileTree's own
// setOnFolderOpened callback is what actually covers both directions.
window.catalase.workspace.onRootChanged(() => {
  chatPanelHandle.syncChatContext();
});

// View mode (editor-first/chat-first/zen) -- persisted per-workspace in
// <root>/.catalase/view-mode.json (see workspace.js), not in the global
// preferences file panelOrder.js itself uses. Deliberately NO localStorage
// mirror here (unlike panelOrder.js's own global-preference mirror): a
// same-session global mirror would leak workspace A's mode into a newly-
// opened workspace B before the real per-workspace IPC read resolves.
const toolbarEl = document.getElementById('global-toolbar');
const zenExitBtn = document.getElementById('zen-exit-btn');
// Single source of truth for "the app's default view" -- used for a
// workspace that's never saved a preference, for no-workspace launches,
// and as zen's exit target, so these three can't silently drift out of
// sync if the default is ever changed again.
const DEFAULT_VIEW_MODE = 'chat-first';
const viewModeButtons = {
  'editor-first': document.getElementById('view-mode-editor-first'),
  'chat-first': document.getElementById('view-mode-chat-first'),
  zen: document.getElementById('view-mode-zen'),
};

function syncViewModeButtons(mode) {
  for (const [key, btn] of Object.entries(viewModeButtons)) {
    btn.setAttribute('aria-checked', String(key === mode));
  }
  zenExitBtn.hidden = mode !== 'zen';
}

// reset=true only for an explicit click on a layout button; every other
// caller (start-up, opening a folder, leaving zen) restores the mode without
// touching the user's dragged panel order or sizes (see viewModes.js).
function setViewMode(mode, { reset = false } = {}) {
  const appliedOrder = applyViewMode(mode, {
    panelEls,
    toolbarEl,
    applyOrder,
    loadSavedOrder: () => loadSavedOrderSync(DEFAULT_PANEL_ORDER),
    clearSavedOrder,
    reclampAllHorizontalPanels,
    reset,
  });
  if (!appliedOrder) return;
  // Keep this file's own `panelOrder` variable in sync with what
  // applyViewMode just set -- #chat-position-toggle and
  // makePanelReorderable's onReorder both read/write this SAME variable
  // directly (not re-fetched from anywhere), so it needs to reflect
  // reality immediately, not just the DOM's `order` style.
  panelOrder = appliedOrder;
  syncViewModeButtons(mode);
}

for (const [mode, btn] of Object.entries(viewModeButtons)) {
  btn.addEventListener('click', () => {
    // Zen only hides panels; picking it should not discard a custom arrangement.
    setViewMode(mode, { reset: mode !== 'zen' });
    // Fire-and-forget, same posture as panelOrder.js's own saveOrder() --
    // don't block the UI on the IPC round trip.
    window.catalase.workspace.setViewMode(mode);
  });
}

zenExitBtn.addEventListener('click', () => {
  // Exits to whatever the app's default mode is (chat-first) rather than
  // "whatever was active before zen" -- a simple, unambiguous mental model,
  // and kept in sync with the DEFAULT_VIEW_MODE constant below so this
  // doesn't silently drift out of step if the default changes again later.
  setViewMode(DEFAULT_VIEW_MODE);
  window.catalase.workspace.setViewMode(DEFAULT_VIEW_MODE);
});

// Redundant Zen exit path. Scoped to only fire when no overlay (Settings/
// Marketplace/session-history/agent-office) is currently open, so it
// doesn't steal Escape from one of those closing itself. OVERLAY_PANEL_IDS
// is declared later in this same module (const, not hoisted) -- safe to
// reference here anyway since this callback only ever runs on a real
// keydown event, long after the whole module has finished evaluating.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (zenExitBtn.hidden) return; // not in zen mode
  const anyOverlayOpen = Object.values(OVERLAY_PANEL_IDS).some((id) => {
    const el = document.getElementById(id);
    return el && !el.hidden;
  });
  if (anyOverlayOpen) return;
  zenExitBtn.click();
});

// Drift detection: if a manual drag-reorder (#chat-position-toggle or the
// drag grips) moves the layout away from whatever preset was last applied,
// the 3-way toggle should stop claiming a mode that no longer matches --
// never leave it silently showing a stale "pressed" state. Scoped to
// reorder events only (no generic "resize finished" event exists in
// resizablePanels.js to also catch a pure manual resize with no reorder --
// a deliberate, documented scope boundary, not an oversight).
document.body.addEventListener('catalasepanelorderchange', () => {
  syncViewModeButtons(detectCurrentViewMode(panelEls, toolbarEl));
});

// Load + apply this workspace's saved view mode (or DEFAULT_VIEW_MODE for
// a workspace that's never set one, or no workspace open at all). Layered
// onto the SAME onRootChanged subscription above (one listener, several
// side effects) rather than a new one, matching how chatPanelHandle.
// syncChatContext() is already wired here.
window.catalase.workspace.onRootChanged(async ({ root }) => {
  const mode = root ? (await window.catalase.workspace.getViewMode()) || DEFAULT_VIEW_MODE : DEFAULT_VIEW_MODE;
  setViewMode(mode);
});
// NOTE: the synchronous "apply the default immediately" call that used to
// live here was moved below, after `panelEls`/`panelOrder` are actually
// declared (around where the old global-panel-order restore used to run) --
// calling setViewMode() from THIS point at module top-level threw "Cannot
// access 'panelEls' before initialization" (confirmed live, a real TDZ
// error: panelEls is a `const` declared ~260 lines further down, and this
// whole block runs synchronously during the same top-to-bottom module
// evaluation pass, not deferred). See that later call site for the full
// story on why the OLD global-preference restore was removed entirely
// rather than kept alongside it.

// Visual Context Memory (spec Section 8.1, Phase 3, shipped EXPERIMENTAL
// per Section 11 — see vcmClient.js). Restore banner is non-blocking,
// dismissible, and never auto-injects anything without the user clicking
// Resume (UX-08).
const vcmRestoreBanner = createVcmRestoreBanner(document.getElementById('vcm-restore-banner-host'), {
  onResume: (restoreData) => {
    // Injects the restore prompt as if the user had typed it — visible in
    // the chat, not silently prepended to their next real message, so
    // it's clear what context was added and when.
    chatPanelHandle.injectRestorePrompt(restoreData.text_fallback_prompt, restoreData.png_data_url);
  },
});

async function takeVcmSnapshotForCurrentWorkspace(reason) {
  const root = fileTree.getWorkspaceRoot();
  if (!root) return;
  const activity = startActivity({ kind: 'vcm-snapshot', label: `Snapshot (${reason})` });
  const result = await takeVcmSnapshot(root, reason);
  if (result.error) {
    console.warn(`[vcm] snapshot (${reason}) failed:`, result.error);
    activity.fail(result.error.message || 'failed');
  } else {
    console.log(`[vcm] snapshot taken (${reason}): ${result.file_count} files`);
    activity.complete(`${result.file_count} files`);
  }
}

// Snapshot triggers (spec: on IDE close, every 30 min during active
// session, on /remember). The close-time trigger is fire-and-forget since
// there's no reliable way to await an async IPC/fetch call inside
// beforeunload before the process actually exits.
const VCM_SNAPSHOT_INTERVAL_MS = 30 * 60 * 1000;
function scheduleNextPeriodicSnapshot() {
  scheduleActivity({ kind: 'vcm-snapshot', label: 'Periodic snapshot', dueAt: Date.now() + VCM_SNAPSHOT_INTERVAL_MS });
}
setInterval(() => {
  takeVcmSnapshotForCurrentWorkspace('periodic');
  scheduleNextPeriodicSnapshot();
}, VCM_SNAPSHOT_INTERVAL_MS);
scheduleNextPeriodicSnapshot();

// Refresh git panel state + build the repo map whenever a folder is opened.
// Build runs fire-and-forget (not awaited by the caller) since it can take
// a few seconds on a large project and shouldn't block the file tree from
// rendering — search/context-injection just won't have results until it
// finishes.
//
// Wired via setOnFolderOpened(), not by reassigning fileTree.openFolder:
// that used to be a plain property patch, which silently never ran on a
// real "Open Folder" click or a CLI-argument launch (fileTree.js's own
// button listener and onRootChanged handler call the `openFolder`
// identifier from their own closure, not whatever a caller later assigns
// to a same-named property on the returned object). That meant session
// restore, the git panel refresh, the VCM restore-prompt check and repo-map
// indexing all silently no-op'd on every folder open — found via a
// resume-session repro, 2026-09-10 (see FEATURE_COMPARISON.md).
fileTree.setOnFolderOpened(async (root) => {
  await gitPanelHandle.refresh();
  // Built-in preview server: (re)bind to this workspace so the Preview tab
  // can serve project HTML with working relative assets. Fire-and-forget --
  // a failed bind must never block folder-open; the Preview tab surfaces
  // the failure itself when opened (preview:info returns null).
  // Main serves its own open folder (it ignores any path from here). It
  // answers { ok, reason }: 'no-workspace' means main has not recorded the
  // folder yet, so ask again a few times; 'superseded' means a newer start
  // replaced this one; anything else is a real failure worth a log line.
  (async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await window.catalase.preview.start();
      if (result?.ok || result?.reason === 'superseded') return;
      if (result?.reason !== 'no-workspace') {
        console.warn('[preview] server not started:', result?.reason, result?.message || '');
        return;
      }
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
    console.warn('[preview] server not started: main never reported an open folder');
  })().catch((err) => {
    console.warn('[preview] server failed to start:', err);
  });
  // Opening a folder is an explicit project intent: if the 💬 Default-chat
  // toggle was left ON from a previous session, reset it here so the newly
  // opened folder's conversations are not silently swallowed by the global
  // context. (The user can toggle straight back — chatContext.js persists
  // the choice.) resetToProjectForFolderOpen fires the context-changed
  // listeners, which make chatPanel re-restore history; the explicit
  // restoreHistory(root) below then runs against the project root as before.
  resetToProjectForFolderOpen();
  // setOnFolderOpened covers the two real-folder-open paths (Open Folder
  // button, drag-drop) that DON'T round-trip through the
  // 'workspace:root-changed' push IPC event -- only CLI-arg launch and
  // Close Folder push that event (see main/main.js). The onRootChanged
  // subscription below is what catches the close-folder direction; this
  // call is what catches the open direction for clicks/drag-drop.
  chatPanelHandle.syncChatContext();

  // REAL BUG FOUND & FIXED (2026-10-16, found via a 3x-repeated live sweep
  // of Area I's rapid-workspace-switch scenario): view-mode restore lived
  // ONLY in the onRootChanged subscription below, which per the comment
  // above never fires for a real Open Folder click or drag-drop -- only for
  // CLI-argument launch and Close Folder. Switching workspaces via the
  // actual UI path (the only way most users ever do it) left the
  // editor-first/chat-first/zen toggle showing whatever mode was last
  // applied in the PREVIOUS workspace, not the newly-opened one's own saved
  // mode -- confirmed live via .catalase/view-mode.json on disk staying
  // correct (per-workspace persistence itself works) while the rendered
  // toggle buttons silently kept showing the stale prior workspace's state.
  // Worse, the next view-mode click from a user who didn't notice the stale
  // toggle would persist that wrong mode into the newly-opened workspace's
  // OWN view-mode.json, silently corrupting its saved preference. Mirrors
  // the exact restore logic the onRootChanged subscription already runs for
  // its own (CLI-arg/close-folder) direction, so both paths agree.
  (async () => {
    const mode = (await window.catalase.workspace.getViewMode()) || DEFAULT_VIEW_MODE;
    setViewMode(mode);
  })().catch((err) => console.warn('[folder-open] view-mode restore failed:', err));

  // ORDERING (changed 2026-10-12): repo-map indexing is started FIRST and is
  // never sequenced behind the chat/VCM restore pair. Those are independent
  // concerns, and the old order made them fatally coupled: restoreHistory()
  // was `await`ed here, and it used a bare fetch() that can hang forever
  // under startup concurrency (see main/httpRelay.js's RCA). When it hung,
  // this callback suspended permanently and indexing NEVER RAN -- which is
  // what made "switching folders doesn't work" and left "Indexing workspace"
  // showing failed/stuck. Both calls are now relay-backed (so they always
  // settle) AND de-sequenced (so neither can ever block the other again).
  //
  // runOnEveryBackendReady, not runWhenBackendReady: the backend holds the
  // repo map in memory, so a RESPAWNED backend has an empty index and must
  // reindex -- otherwise @-mentions and symbol search stay silently broken
  // until the user manually reopens the folder. The root is read lazily at
  // execution time rather than closed over, so a backend that becomes ready
  // after two folder switches indexes the folder that is ACTUALLY open.
  runOnEveryBackendReady('repo-map', () => startRepoMapIndexing(fileTree.getWorkspaceRoot()));

  // Only ever show ONE restore banner per folder-open: chat history restore
  // and the VCM snapshot restore used to fire unconditionally and
  // independently, so both could (and did) stack on screen at once for the
  // same "resume your previous state?" moment -- confusing UI, not two
  // distinct offers (user report, 2026-09-11, screenshot showed both at
  // once). Chat history is the real, non-experimental restore path; VCM's
  // own banner explicitly says "(experimental)", so it only appears when
  // there is no chat history to restore instead. Kept together in their own
  // non-awaited chain so the rule survives without blocking anything above.
  runWhenBackendReady('folder-restore', () => {
    const current = fileTree.getWorkspaceRoot(); // lazy: survives A -> B -> A switches
    if (!current) return;
    (async () => {
      const shownChatRestore = await chatPanelHandle.restoreHistory(current);
      if (!shownChatRestore) {
        vcmRestoreBanner.checkForRestorableSnapshot(current);
      }
    })().catch((err) => console.warn('[folder-open] restore chain failed:', err));
  });
});

// Repo-map indexing for a workspace root, as its own named function so the
// folder-open path and the backend-ready retry path (see runOnEveryBackendReady
// below) share one implementation instead of duplicating the activity-log
// bookkeeping.
function startRepoMapIndexing(root) {
  if (!root) return;
  const repoMapActivity = startActivity({ kind: 'repo-map', label: 'Indexing workspace' });
  buildRepoMap(root).then((result) => {
    if (result.error) {
      console.warn('[repo-map] build failed:', result.error);
      // repoMapClient returns `error` as a STRING ('ai-backend unreachable'),
      // so the old `result.error.message || 'failed'` always evaluated to the
      // bare literal 'failed' -- discarding the one genuinely diagnostic
      // detail we had and showing the user a dead-end "failed" in the
      // activity dashboard. Handle both shapes.
      const detail = typeof result.error === 'string'
        ? result.error
        : (result.error.message || 'failed');
      repoMapActivity.fail(detail);
    } else {
      console.log(`[repo-map] indexed ${result.files_indexed} files in ${result.elapsed_seconds}s`);
      repoMapActivity.complete(`${result.files_indexed} files in ${result.elapsed_seconds}s`);
    }
  });
}

// Shared by both the beforeunload fallback below and the real B2 fix (the
// 'vcm:take-snapshot-now' IPC listener) -- takes the on-close snapshot and
// always tells main.js when it's settled (success OR failure, either way
// there's nothing left to wait for), so before-quit's grace window (main.js)
// can stop early instead of always sitting out its full timeout.
//
// Found via retest (2026-09-28): on a normal app.close(), main.js's
// before-quit sends 'vcm:take-snapshot-now' AND this window's own
// 'beforeunload' still eventually fires before the process actually exits --
// so both call sites below fired for the SAME quit, sending two concurrent
// POST /vcm/snapshot requests for the same root/date. Two concurrent
// write_snapshot() calls race on the same on-disk png/json/txt paths
// (confirmed live via request/response tracing: 2 requests fired but only 1
// response reached the renderer before exit), intermittently losing or
// corrupting the snapshot depending on which write "wins" -- exactly the
// race the B2 fix was meant to eliminate, reintroduced between these two
// trigger paths instead of between the renderer and backend teardown. A
// single shared in-flight/settled promise makes both callers converge on
// ONE real snapshot call per quit.
let onCloseSnapshotPromise = null;
function takeOnCloseSnapshotAndSignalDone() {
  if (onCloseSnapshotPromise) return onCloseSnapshotPromise;
  onCloseSnapshotPromise = takeVcmSnapshotForCurrentWorkspace('on-close').finally(() => {
    window.catalase?.vcm?.snapshotDone();
  });
  return onCloseSnapshotPromise;
}

// B2 real fix (1.0.9): main.js's before-quit now actively pushes this
// request while the window is still fully alive, instead of passively
// waiting for beforeunload to fire -- confirmed via a real timing trace that
// beforeunload fires far too late in this app's quit sequence (~4.6s after
// app.close(), long after before-quit's grace window had already timed out)
// to ever be a usable trigger. This is now the real signal path.
window.catalase?.vcm?.onTakeSnapshotNow?.(() => {
  takeOnCloseSnapshotAndSignalDone();
});

window.addEventListener('beforeunload', (event) => {
  if (tabs.hasAnyDirty()) {
    event.preventDefault();
    event.returnValue = '';
    return;
  }
  // Defense-in-depth fallback for quit paths that don't go through main.js's
  // before-quit at all (e.g. closing the last window directly). This ALSO
  // fires on a normal before-quit-driven close (Electron still runs
  // beforeunload before the process exits) -- takeOnCloseSnapshotAndSignalDone
  // itself now dedupes concurrent calls, so this and the 'vcm:take-snapshot-now'
  // listener above safely converge on one real snapshot request either way.
  takeOnCloseSnapshotAndSignalDone();
});

async function openFolderViaDialog() {
  const result = await window.catalase.workspace.openFolder();
  if (!result) return;
  await fileTree.openFolder(result.root);
}

// New Project: two-step picker-then-prompt flow (pick a parent directory via
// the native dialog, then name the new folder via promptDialog.js's modal,
// same component fileTree.js's own New File/Folder actions already use) --
// not a native "Save As"-style single dialog, since Electron's dialog module
// has no first-class "create a new folder here" dialog on any platform
// (showSaveDialog is file-path-shaped, not folder-shaped).
async function newProjectViaDialog() {
  const picked = await window.catalase.workspace.pickParentDir();
  if (!picked) return;
  const name = await showPromptDialog('New project folder name', '');
  if (!name || !name.trim()) return;
  const result = await window.catalase.workspace.newProject(picked.parentDir, name.trim());
  if (result.error) {
    showErrorToast(result.error.message || 'Could not create the new project folder.');
    return;
  }
  await fileTree.openFolder(result.root);
}

// Close Folder: the single real risk here is silently discarding unsaved
// work in open tabs (a genuine adjacent scenario, not just the reported
// "no menu item" gap) -- tabs.hasAnyDirty() is the same check the
// beforeunload handler above already relies on for the identical purpose,
// reused here rather than a second dirty-tracking mechanism.
async function closeFolderViaDialog() {
  if (tabs.hasAnyDirty()) {
    const proceed = window.confirm('You have unsaved changes. Close the folder anyway? Unsaved changes will be lost.');
    if (!proceed) return;
  }
  await window.catalase.workspace.closeFolder();
  // fileTree.js's own onRootChanged listener handles the actual UI reset
  // (root === null case) once this fires the pushed 'workspace:root-changed'
  // event -- this call alone is enough to trigger it.
}

const leftSidebarEl = document.getElementById('left-sidebar');
const chatSidebarEl = document.getElementById('chat-sidebar');
const terminalPanelEl = document.getElementById('terminal-panel');
const mainColumnEl = document.getElementById('main-column');

// Panel ordering (Claude Code VS Code extension parity gap: "drag the
// Claude panel to reposition it" -- now a REAL drag-to-any-position
// feature, not just a binary swap). Previously this was a `data-chat-
// layout`/`data-chat-position` attribute pair driving ~6 combinatorial CSS
// `order` rules in index.html -- replaced with one generic JS-driven model
// (panelOrder.js) since attribute-combinatorics don't scale past 2 panels
// swapping. DEFAULT_PANEL_ORDER matches the prior chat-primary default:
// files small/left, chat dominant/center, editor secondary/right. Must run
// BEFORE the makeResizable calls below -- resizablePanels.js's handle-order
// sync (syncHandleOrderToPanel) reads each panel's CURRENT computed `order`
// at wiring time (deferred via microtask, then kept live via a
// 'catalasepanelorderchange' listener for later reorders).
const DEFAULT_PANEL_ORDER = ['left-sidebar', 'chat-sidebar', 'main-column'];
const panelEls = { 'left-sidebar': leftSidebarEl, 'chat-sidebar': chatSidebarEl, 'main-column': mainColumnEl };
// Synchronous localStorage-cached default applied immediately so the layout
// never flashes from one order to another on startup -- the durable,
// main-process-backed value (see panelOrder.js's B8 fix) is fetched async
// right after and only re-applied if it actually differs, matching the
// "instant default, async correction" shape already used below for
// editor.inlineCompletion.
let panelOrder = loadOrderSync(DEFAULT_PANEL_ORDER);
applyOrder(panelOrder, panelEls);
// The async global-preference restore that used to run here
// (loadOrderFromPreferences(...).then(...), reverting to whatever panel
// order was last saved GLOBALLY across all workspaces) was removed: it now
// actively conflicts with per-workspace view mode below. Confirmed live --
// with both in place, this promise would resolve after setViewMode(
// DEFAULT_VIEW_MODE) ran, see a stale/different global order, and silently
// revert the just-applied chat-first layout back to a leftover
// editor-first-shaped preference. View mode is now the sole authority over
// startup panel order; saveOrder() inside applyViewMode still keeps the
// global preference mirror reasonably in sync for #chat-position-toggle/
// drag-reorder's OWN in-session reads of the `panelOrder` variable, it's
// just no longer independently restored as a competing source of truth.
//
// This is also the correct, TDZ-safe place for view mode's own synchronous
// startup default -- panelEls/panelOrder/reclampAllHorizontalPanels are all
// genuinely available here, unlike the point in the file where this used to
// be attempted (see the NOTE left at that old call site).
setViewMode(DEFAULT_VIEW_MODE);

// Every major panel previously had a size fixed in index.html with no way
// for the user to adjust it. Each gets a real drag handle, persisted to
// localStorage so a resize survives a restart.
makeResizable(leftSidebarEl, {
  axis: 'horizontal', edge: 'end', min: 160, max: 600, initial: 240,
  storageKey: 'leftSidebar',
});
// Chat is now the dominant/primary panel by default (see body[data-chat-
// layout="primary"] in index.html) -- bigger bounds and a renamed storage
// key so existing users' stale 320px value doesn't just get clamped up to
// the new floor (worse than a clean default); loadSize() falls through to
// `initial` for everyone since the old 'chatSidebar' key no longer matches.
makeResizable(chatSidebarEl, {
  axis: 'horizontal', edge: 'start', min: 360, max: 900, initial: 560,
  storageKey: 'chatSidebarV2', invert: true,
});
makeResizable(terminalPanelEl, {
  axis: 'vertical', edge: 'start', min: 80, max: 700, initial: 220,
  storageKey: 'terminalPanel', invert: true,
  // 120px floor for the editor/preview area -- without this, a persisted
  // or max'd-out terminal height on a window shorter than the one it was
  // sized against could squeeze #editor/#preview-host to 0px (Monaco
  // itself, and any preview tab's interactive content, both unusable and,
  // for preview tabs, unclickable since the terminal's xterm-screen then
  // sits on top in hit-testing order). Found live, 2026-10-13, via the new
  // docx/xlsx/pptx viewers' own verification.
  siblingMinHeight: 120,
});
makeSplitResizable(
  document.getElementById('file-tree-sidebar'),
  document.getElementById('git-panel-sidebar'),
  { min: 60, storageKey: 'fileTreeHeight' }
);
// A third splitter: Source Control ↔ Agent Activity, in the same stacked
// column. This handle simply did not exist (found by the 780-scenario
// sweep, scenarios #257-262 — the checklist assumed a control the app
// never had). makeSplitResizable only overrides flex once a size has been
// persisted, so until the user's first drag the panels keep their
// stylesheet behavior exactly.
makeSplitResizable(
  document.getElementById('git-panel-sidebar'),
  document.getElementById('activity-dashboard-host'),
  // bottomMin protects the Activity Dashboard's own floor -- it has no CSS
  // min-height of its own (unlike git-panel-sidebar's 120px), so without an
  // explicit bottomMin, makeSplitResizable's ceiling math let dragging the
  // handle squeeze it all the way to 0px (bug found live: sweep-Layout-
  // splitters.js #257/#259).
  { min: 120, bottomMin: 80, storageKey: 'gitPanelHeight' }
);

// #main-column resize: unlike left-sidebar/chat-sidebar (always pinned to a
// window edge), main-column can now sit in ANY of the 3 slots under real
// drag-to-reorder, so it can't get a single hardcoded makeResizable() call
// the way the other two do. When it's in the MIDDLE slot (the default),
// both its neighbors already have their own handle on the shared edge --
// a third handle there would be redundant, fighting over the same visual
// boundary. Only when main-column has become an EDGE panel (one neighbor,
// not two) does it need its own dedicated handle, on whichever side is
// actually free. Re-evaluated on every reorder rather than wired once.
let mainColumnResizeHandle = null;
// Reads the order directly from the dispatched event's own detail rather
// than the outer `panelOrder` closure variable -- applyOrder() dispatches
// 'catalasepanelorderchange' synchronously, BEFORE makePanelReorderable's
// own onReorder callback (which is what updates the closure variable) ever
// runs, so a listener reading the closure here would see the stale
// pre-reorder value every time (found live: main-column's flex style never
// reset when dragged back to the middle, because this exact staleness made
// `isMiddle` evaluate one reorder behind reality).
function syncMainColumnResizeHandle(order = panelOrder) {
  if (mainColumnResizeHandle) {
    mainColumnResizeHandle.dispose();
    mainColumnResizeHandle = null;
  }
  const index = order.indexOf('main-column');
  const isMiddle = index > 0 && index < order.length - 1;
  if (isMiddle) {
    // Moving back to the middle slot must restore the "fill remaining
    // space" behavior -- makeResizable's dispose() only removes its own
    // handle/listeners, it doesn't undo the fixed-width inline style a
    // prior edge-slot resize left behind (that style would otherwise pin
    // main-column at a stale fixed width even after it's no longer an edge
    // panel with its own handle to justify one).
    mainColumnEl.style.flex = '';
    mainColumnEl.style.width = '';
    return; // both edges already have a neighbor's own handle
  }
  const edge = index === 0 ? 'end' : 'start';
  // A left-edge main-column needs dragging its RIGHT edge to feel natural
  // (grow toward its own bulk), matching left-sidebar's edge:'end' with no
  // invert; a right-edge main-column mirrors chat-sidebar's edge:'start'
  // with invert:true (handle sits on the side farther from the panel's own
  // bulk, so growth reads inverted relative to the raw pointer delta).
  mainColumnResizeHandle = makeResizable(mainColumnEl, {
    axis: 'horizontal', edge, min: 300, max: 1200, initial: 560,
    storageKey: 'mainColumn', invert: edge === 'start',
  });
}
syncMainColumnResizeHandle();
// All 3 horizontal panels (left-sidebar, chat-sidebar, main-column) are now
// registered -- re-check each one's persisted size against the real window
// width. Each panel's own makeResizable() call only ever saw the panels
// registered BEFORE it at its own setup time, so this is the first point any
// of them can see the full set; without it, two panels independently loaded
// near their own max (or persisted from a wider monitor) can still sum to
// more than the window, squeezing the flexible middle panel to nothing and
// pushing a resize handle off-screen (found live: a user's own right-edge
// handle rendered past the visible window edge, mechanically unclickable).
reclampAllHorizontalPanels();
document.body.addEventListener('catalasepanelorderchange', (event) => syncMainColumnResizeHandle(event.detail.order));

function toggleVisibility(el) {
  el.style.display = el.style.display === 'none' ? '' : 'none';
}

// Native menu bar (main/menu.js) sends these over IPC rather than duplicating
// command logic — one implementation per action, reachable by menu click or
// keybinding alike.
const MENU_COMMANDS = {
  'menu:newFile': newFile,
  'menu:openFile': openFileViaDialog,
  'menu:openFolder': openFolderViaDialog,
  'menu:newProject': newProjectViaDialog,
  'menu:closeFolder': closeFolderViaDialog,
  'menu:save': saveActiveFile,
  'menu:saveAs': saveActiveFileAs,
  'menu:closeTab': closeActiveTab,
  'menu:find': () => editor.getAction('actions.find')?.run(),
  'menu:replace': () => editor.getAction('editor.action.startFindReplaceAction')?.run(),
  // 'editor.action.selectAll' is a Monaco MultiCommand (registerCommand),
  // not an EditorAction -- editor.getAction() only looks up the Actions
  // registry, so it always returned null here and ?.run() silently no-op'd
  // on every Select All (menu click or Ctrl+A). editor.trigger() dispatches
  // through the Commands registry instead, which MultiCommands are part
  // of. Found via a real menu-accelerator sweep that clicked Select All
  // and checked the actual selection range (2026-09-11).
  'menu:selectAll': () => editor.trigger('menu', 'editor.action.selectAll', null),
  'menu:copyLineDown': () => editor.getAction('editor.action.copyLinesDownAction')?.run(),
  'menu:moveLineUp': () => editor.getAction('editor.action.moveLinesUpAction')?.run(),
  'menu:moveLineDown': () => editor.getAction('editor.action.moveLinesDownAction')?.run(),
  'menu:toggleExplorer': () => toggleVisibility(leftSidebarEl),
  'menu:toggleTerminal': () => toggleVisibility(terminalPanelEl),
  'menu:toggleChat': () => toggleVisibility(chatSidebarEl),
  'menu:nextTab': () => tabs.cycleTab(1),
  'menu:prevTab': () => tabs.cycleTab(-1),
  'menu:goToLine': () => editor.getAction('editor.action.gotoLine')?.run(),
  'menu:focusTerminal': () => terminalPanelEl.querySelector('.xterm textarea')?.focus(),
  'menu:toggleMarketplace': () => marketplacePanel.toggle(),
  // Preferences > Settings sent this channel from the start, but no handler
  // was ever registered here, so the menu item did nothing (only the
  // Ctrl+Shift+, keybinding worked).
  'menu:toggleSettings': () => toggleOverlayPanelExclusive('settings'),
  // Help > Check for Updates: show the result where it lives (Settings >
  // About) rather than in a modal.
  'menu:checkForUpdates': async () => {
    // Wait for the panel to finish opening: it builds the About row that
    // shows the check's progress, and the first status pushes would
    // otherwise arrive before there is anywhere to show them.
    const panel = document.getElementById(OVERLAY_PANEL_IDS.settings);
    if (!panel || panel.hidden) await toggleOverlayPanelExclusive('settings');
    settingsPanel.checkForUpdates();
  },
};

window.catalase.onMenuCommand((channel) => {
  const handler = MENU_COMMANDS[channel];
  if (handler) handler();
});

// Declared before the Settings panel is constructed: its
// onEditorPrefsChanged callback reads these, and a `let` declared further
// down would be in the temporal dead zone if that fired first.
let inlineCompletionEnabled = true;
let inlineCompletionModel = null;

const marketplacePanel = createMarketplacePanel(document.getElementById('marketplace-overlay'));
// Both overlay panels get the CONTEXT-AWARE root getter (not the raw file
// tree root): with the 💬 Default-chat toggle ON, the Conversations list
// must show the default context's sessions and Agent Office must key its
// characters to the same sessions chat is actually writing -- otherwise the
// three panels would disagree about which conversation family is active.
const chatPanelContextRoot = () => getEffectiveChatRoot(fileTree.getWorkspaceRoot());
const sessionHistoryPanel = createSessionHistoryPanel(document.getElementById('session-history-overlay'), {
  getWorkspaceRoot: chatPanelContextRoot,
  chatPanelHandle,
});
document.getElementById('session-history-toggle').addEventListener('click', () => toggleOverlayPanelExclusive('conversations'));

const agentOfficePanel = createAgentOfficePanel(document.getElementById('agent-office-overlay'), {
  getWorkspaceRoot: chatPanelContextRoot,
  chatPanelHandle,
});
document.getElementById('agent-office-toggle').addEventListener('click', () => toggleOverlayPanelExclusive('agentOffice'));

// The "Theme" dropdown used to only call monaco.editor.setTheme(), which
// recolors the code editor pane alone -- every surrounding panel (sidebar,
// chat, tabs, terminal, toasts, settings/marketplace overlays) was a single
// hardcoded dark stylesheet, so picking "Light" or "High Contrast" visibly
// changed nothing outside the editor. Reported live as "Theme changes are
// not reflecting". Fixed by also stamping body[data-theme] so the CSS
// variables in index.html's <style> block (now driving every panel's
// colors) switch in lockstep with Monaco's own theme.
function applyAppTheme(themeId) {
  // Normalize Monaco theme ids onto the CSS theme blocks: 'vs-dark' (the
  // Monaco default dark) is the :root default here, so it maps to '' rather
  // than an attribute no stylesheet matches.
  document.body.dataset.theme = themeId === 'vs-dark' ? '' : themeId;
}

const settingsPanel = createSettingsPanel(document.getElementById('settings-overlay'), {
  onEditorPrefsChanged: (editorPrefs) => {
    monaco.editor.setTheme(editorPrefs.theme);
    applyAppTheme(editorPrefs.theme);
    editor.updateOptions({ fontSize: editorPrefs.fontSize, tabSize: editorPrefs.tabSize });
    if (typeof editorPrefs.inlineCompletion === 'boolean') {
      inlineCompletionEnabled = editorPrefs.inlineCompletion;
    }
  },
  onPrivacyModeChanged: (enabled) => chatPanelHandle.setPrivacyMode(enabled),
  onDefaultBudgetChanged: (cap) => chatPanelHandle.setDefaultBudgetCap(cap),
  // Opens Marketplace from a link inside Settings -- must close Settings
  // itself too, or the two stack on top of each other exactly like the
  // toolbar-button overlap bug this whole coordinator fixes. Safe to
  // reference toggleOverlayPanelExclusive here even though it's declared
  // later in this file: this callback only runs on a later user click,
  // by which point every panel/const below has already been initialized.
  onOpenMarketplace: () => toggleOverlayPanelExclusive('marketplace'),
});

// Settings, Marketplace, Conversations, and Agent Office are four
// independent absolute-positioned overlays that ALL anchor to the same
// `top: 40px; right: 8px` (or `left: 50%`) corner of the window (see
// index.html's .settings-panel/.session-history-panel/.marketplace-panel/
// .agent-office-panel rules) -- each panel's own toggle() only knew about
// itself, so opening a second one while a first was still open stacked
// them directly on top of each other with no visual separation (real bug,
// user screenshot: Settings and Conversations both fully visible and
// overlapping at once). Every one of these panels now closes its three
// siblings before opening, so only ever one is visible at a time. Each
// panel's own DOM element is looked up by id (not stored at construction
// time) since main.js already has these ids available and it avoids
// threading an extra element reference through every panel's factory.
const OVERLAY_PANEL_IDS = { settings: 'settings-panel', marketplace: 'marketplace-panel', conversations: 'session-history-panel', agentOffice: 'agent-office-panel' };
const overlayPanels = { settings: settingsPanel, marketplace: marketplacePanel, conversations: sessionHistoryPanel, agentOffice: agentOfficePanel };
function closeOtherOverlayPanels(exceptKey) {
  for (const key of Object.keys(overlayPanels)) {
    if (key !== exceptKey) overlayPanels[key].close();
  }
}
function toggleOverlayPanelExclusive(key) {
  const el = document.getElementById(OVERLAY_PANEL_IDS[key]);
  const wasHidden = el ? el.hidden : true;
  closeOtherOverlayPanels(key);
  if (wasHidden) {
    return overlayPanels[key].open();
  }
  overlayPanels[key].close();
  return undefined;
}

// "Move chat" one-click shortcut removed in 0.0.5-alpha — drag-to-reorder
// (any panel's .panel-drag-grip) and the Editor/Chat/Zen view presets
// already cover the same layout moves without the extra button.
// Real drag-and-drop reordering: grab any of the 3 panels' drag-grip
// (.panel-drag-grip, in each panel's own header) and drop it in a
// different position. See panelOrder.js for the full rationale/mechanism.
makePanelReorderable(panelEls, panelOrder, {
  onReorder: (newOrder) => { panelOrder = newOrder; },
});

// Apply persisted preferences on startup, not just when the Settings panel
// is opened and a control is changed — otherwise a restart silently
// reverts to hardcoded defaults despite having saved values on disk.
//
// This block is written DEFENSIVELY on purpose. It originally chained
// everything off one .then with no .catch, and every step ran in sequence:
// a real user screenshot (and a repro probe) caught a cold boot where the
// chain died before applying anything, leaving Monaco on its default LIGHT
// theme while the CSS stayed on the :root DARK palette — a half-light,
// half-dark window ("UI issues", user report 2026-09-11, screenshot).
// Now: the cheap un-failable DOM write happens FIRST so chrome and editor
// can never disagree about which theme family is active, each fallible step
// is individually guarded, and any rejection retries once after a second
// (covering transient early-boot IPC/preload timing) before reporting to
// the error log instead of vanishing.
let startupPrefsRetried = false;
function applyStartupPrefs(prefs) {
  // 1. Chrome theme first — a plain DOM write, cannot throw.
  if (prefs && prefs.editor && prefs.editor.theme) applyAppTheme(prefs.editor.theme);
  // 2. Monaco theme — guarded separately: if it throws, the chrome still
  //    matches the saved theme and only the editor pane needs the retry.
  try {
    if (prefs && prefs.editor && prefs.editor.theme) monaco.editor.setTheme(prefs.editor.theme);
    if (prefs && prefs.editor) editor.updateOptions({ fontSize: prefs.editor.fontSize, tabSize: prefs.editor.tabSize });
  } catch (err) {
    window.catalase?.errorLog?.append({ kind: 'startup-theme', message: `monaco apply failed: ${err.message}` });
  }
  // 3. Panel state — individually guarded for the same reason.
  try {
    if (prefs && prefs.privacy) chatPanelHandle.setPrivacyMode(prefs.privacy.localOnlyMode);
    if (prefs && prefs.budget) chatPanelHandle.setDefaultBudgetCap(prefs.budget.defaultCapUsd);
  } catch (err) {
    window.catalase?.errorLog?.append({ kind: 'startup-prefs', message: `panel prefs apply failed: ${err.message}` });
  }
}
function requestStartupPrefs() {
  window.catalase.preferences.getAll().then((prefs) => {
    applyStartupPrefs(prefs);
    // Self-heal: re-apply once shortly after boot. If an early-boot race
    // (preload not ready, first-IPC hiccup) silently skewed an application,
    // this second pass converges to the persisted state; re-applying the
    // same values is idempotent for every consumer here.
    setTimeout(() => window.catalase.preferences.getAll().then(applyStartupPrefs).catch(() => {}), 1500);
  }).catch((err) => {
    if (!startupPrefsRetried) {
      startupPrefsRetried = true;
      setTimeout(requestStartupPrefs, 1000);
    } else {
      window.catalase?.errorLog?.append({ kind: 'startup-prefs', message: `preferences.getAll failed twice: ${err.message}` });
    }
  });
}
requestStartupPrefs();
document.getElementById('settings-toggle').addEventListener('click', () => toggleOverlayPanelExclusive('settings'));
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Comma, () => toggleOverlayPanelExclusive('settings'));
// The Monaco command above only fires with editor focus (Monaco owns
// keyboard capture while focused, so a plain window listener never sees
// the keystroke then) -- but the toolbar button's own title attribute and
// the Settings panel's keybindings-reference list both document
// Ctrl+Shift+, as a global shortcut, not an editor-only one. A window-level
// listener covers every other focus state (file tree, chat input, git
// panel). Found via an exhaustive keyboard-shortcut sweep that pressed it
// with the file tree focused and got nothing (2026-09-11).
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.shiftKey && event.key === ',') {
    event.preventDefault();
    toggleOverlayPanelExclusive('settings');
  }
});
document.getElementById('marketplace-toggle').addEventListener('click', () => toggleOverlayPanelExclusive('marketplace'));

// First-run onboarding. Shown once, only when nothing is configured yet —
// an editor that silently produces no suggestions looks broken rather than
// unconfigured, and a new user does not yet know Settings has these
// sections. Never blocks: Skip is always available and the editor is fully
// usable behind it.
const onboarding = createOnboarding(document.getElementById('onboarding-overlay-host'), {
  onOpenSettings: () => toggleOverlayPanelExclusive('settings'),
  onOpenMarketplace: () => toggleOverlayPanelExclusive('marketplace'),
});
// Deferred until the backend is up: the wizard's own checkOllama()/checkPlans()
// probes hit the backend, so running it during boot showed a brand-new user
// "not detected" for everything purely because of startup timing -- the worst
// possible first impression. The startup gate sits above the wizard in
// z-order, so this also means the wizard is revealed only once the gate clears.
runWhenBackendReady('onboarding', () => onboarding.showIfFirstRun());
// Persistent guidance after onboarding: if Ollama is missing, stopped or has
// no models (a fresh install that skipped the wizard, an uninstall, a daemon
// that stopped), say so and offer the fix. Re-checked on every backend-ready
// and on window focus -- starting Ollama in another window should clear it.
const ollamaBanner = createOllamaBanner(document.getElementById('ollama-banner-host'), {
  onOpenSettings: () => toggleOverlayPanelExclusive('settings'),
  onOpenMarketplace: () => toggleOverlayPanelExclusive('marketplace'),
});
runOnEveryBackendReady('ollama-banner', () => ollamaBanner.refresh({ keepProgress: true }));
window.addEventListener('focus', () => ollamaBanner.refresh({ keepProgress: true }));
// Test hook: lets the smoke test drive the real wizard instead of a stand-in.
window.__catalaseOnboarding = onboarding;

// Inline ghost-text completion. Enabled by default but gated on the same
// preference the Settings toggle writes, and on privacy mode being
// irrelevant here — /api/complete is local-only by construction (it never
// reaches litellm), so autocomplete cannot leak code to a cloud provider.
registerInlineCompletion(monaco, editor, {
  isEnabled: () => inlineCompletionEnabled,
  getModelId: () => inlineCompletionModel,
  onStatus: ({ elapsedMs, reason, empty }) => {
    // Logged rather than shown: a per-keystroke status line would be noise.
    // The Settings panel surfaces the hardware latency expectation instead.
    if (reason) console.warn(`[catalase] inline completion: ${reason} (${elapsedMs}ms)`);
    else if (!empty) console.debug(`[catalase] inline completion in ${elapsedMs}ms`);
  },
});
window.catalase.preferences.getAll().then((prefs) => {
  if (prefs.editor && typeof prefs.editor.inlineCompletion === 'boolean') {
    inlineCompletionEnabled = prefs.editor.inlineCompletion;
  }
  if (prefs.editor && prefs.editor.inlineCompletionModel) {
    inlineCompletionModel = prefs.editor.inlineCompletionModel;
  }
}).catch(() => {
  // A failed early-boot IPC call just means these prefs keep their
  // defaults -- requestStartupPrefs() below has its own retry for the
  // same race; this one-shot read doesn't need one, just to not throw
  // an unhandled rejection at true module-load time (found live,
  // 2026-10-14, alongside a related unguarded-null bug in modelSelector.js).
});

// Test hook: the smoke test drives the real provider rather than
// reimplementing debounce/cancellation logic in the test.
window.__catalaseSetInlineCompletion = (on) => { inlineCompletionEnabled = on; };
window.__catalaseChatPanel = chatPanelHandle;
// Test hook: lets the smoke test drive the real toast component rather
// than asserting against a reimplementation of it.
window.__catalaseShowToast = showToast;

// Test hooks: the headless smoke test drives real UI interactions (clicks,
// form submits) rather than reimplementing app logic, but still needs a way
// to open an arbitrary workspace root without a native OS directory picker
// and to read the live editor instance. Harmless in production — no
// privileged API surface beyond what preload.js already exposes.
window.__catalaseFileTree = fileTree;
window.__catalaseEditor = editor;
window.__catalaseGitPanel = gitPanelHandle;
window.__catalaseNewFile = newFile;
window.__catalaseOpenFileAtPath = openFileAtPath;
window.__catalaseMonaco = monaco;
window.__catalaseTakeVcmSnapshot = takeVcmSnapshot;

// Go to Symbol in Workspace (Ctrl+Shift+O) -- /repo-map/search was fully
// built server-side but had no UI entry point anywhere (see
// symbolSearch.js's header comment). Wired here, after fileTree and
// openFileAtPath both exist.
const symbolSearch = createSymbolSearch({
  getWorkspaceRoot: () => fileTree.getWorkspaceRoot(),
  openFileAtPath,
});
window.__catalaseSymbolSearch = symbolSearch;
