// Catalase — multi-tab/multi-buffer support on top of Monaco's model API.
// Each open file gets its own monaco.editor.ITextModel, kept alive while its
// tab exists; switching tabs just swaps editor.setModel(), so cursor
// position/undo-stack/scroll are preserved per file (Monaco's own behavior).

const LANGUAGE_BY_EXTENSION = {
  '.js': 'javascript',
  '.ts': 'typescript',
  '.jsx': 'javascript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.json': 'json',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
};

function detectLanguage(filePath) {
  const dot = filePath.lastIndexOf('.');
  const ext = dot >= 0 ? filePath.slice(dot) : '';
  return LANGUAGE_BY_EXTENSION[ext] || 'plaintext';
}


export function createTabManager({ monaco, editor, editorEl, previewHostEl, previewContentEl, tabBarEl, onActiveChange, confirmDiscard, onFileOpened, onFileContentChanged, onTabsChanged }) {
  // filePath -> { model, dirty }
  // Untitled buffers (New File, not yet saved to disk) use a synthetic key
  // so they can coexist with real paths in the same map without collisions.
  // DOM-backed preview tabs (browser/markdown/PDF/image viewers, 1.0.22) use
  // a `preview:` prefix and carry onShow/onClose callbacks instead of a
  // Monaco model -- setActive() swaps which container is visible instead of
  // swapping editor models.
  const openFiles = new Map();
  let activeFilePath = null;
  let untitledCounter = 0;

  function fileName(filePath) {
    if (filePath.startsWith('preview:')) return filePath.slice('preview:'.length);
    if (filePath.startsWith('untitled:')) return filePath.slice('untitled:'.length);
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1];
  }

  function isUntitled(filePath) {
    return filePath.startsWith('untitled:');
  }

  function isPreviewTab(filePath) {
    return filePath.startsWith('preview:');
  }

  // Doc-preview tab keys embed the real file path after a type prefix
  // (preview:md:/img:/pdf:/docx:/xlsx:/pptx:) -- strips it back to a real,
  // reopenable path. Returns null for the fixed preview:browser key (no
  // single file backs it -- it already has its own dedicated reopen
  // button, 🌐) and for untitled: buffers (never had a file to reopen).
  const REOPENABLE_PREFIXES = ['preview:md:', 'preview:img:', 'preview:pdf:', 'preview:docx:', 'preview:xlsx:', 'preview:pptx:'];
  function extractReopenablePath(filePath) {
    if (isUntitled(filePath) || filePath === 'preview:browser') return null;
    const prefix = REOPENABLE_PREFIXES.find((p) => filePath.startsWith(p));
    return prefix ? filePath.slice(prefix.length) : filePath; // no prefix match = already a real file path (regular tab)
  }

  // Last-closed-tab tracking (one slot, not a full history stack) -- powers
  // the "Reopen last closed tab" toolbar button. Docx/xlsx/pptx/pdf/image
  // preview tabs have NO toolbar button to reopen them at all unlike
  // Browser's dedicated 🌐 (user-reported gap) -- closing one by accident
  // meant hunting back through the Explorer tree for the source file,
  // doubly awkward now that chat-first (a narrower/less prominent
  // Explorer) is the default view. One shared mechanism covers every
  // file-backed tab kind instead of a doc-viewer-specific one-off button.
  let lastClosedFilePath = null;
  function getLastClosedFilePath() {
    return lastClosedFilePath;
  }

  function render() {
    tabBarEl.innerHTML = '';
    for (const [filePath, state] of openFiles) {
      const tab = document.createElement('div');
      tab.className = 'editor-tab' + (filePath === activeFilePath ? ' active' : '');
      tab.dataset.path = filePath;
      const icon = state.kind === 'preview' ? `${state.icon || '👁'} ` : '';
      tab.innerHTML = `
        <span class="editor-tab-name">${icon}${fileName(filePath)}${state.dirty ? ' •' : ''}</span>
        <span class="editor-tab-close">×</span>
      `;
      tab.querySelector('.editor-tab-name').addEventListener('click', () => setActive(filePath));
      tab.querySelector('.editor-tab-close').addEventListener('click', (event) => {
        event.stopPropagation();
        closeTab(filePath);
      });
      tabBarEl.appendChild(tab);
    }
    // Fires on every tab-list mutation (open/close/rekey/dirty-flag toggle)
    // -- the reopen-last-closed button's hidden/enabled state has no
    // narrower, more specific hook to update from than "the tab list just
    // changed," so this reuses render()'s existing call sites rather than
    // threading a sync call into each of closeTab/openOrFocus/openDomTab
    // individually.
    onTabsChanged && onTabsChanged();
  }

  function setActive(filePath) {
    const state = openFiles.get(filePath);
    if (!state) return;
    activeFilePath = filePath;
    // Whatever just became active is no longer "closed" -- clears the
    // reopen-button target once its own job is done, from the one
    // chokepoint every open path (openOrFocus, openDomTab) already runs
    // through, rather than threading a clear call into each of them.
    if (lastClosedFilePath && extractReopenablePath(filePath) === lastClosedFilePath) {
      lastClosedFilePath = null;
    }
    if (state.kind === 'preview') {
      // DOM-backed tab: the Monaco instance is emptied and hidden, the
      // preview host shown, and the tab's onShow re-renders fresh content
      // (an iframe reload for the browser kind, a re-render for docs).
      if (editor) editor.setModel(null);
      if (editorEl) editorEl.classList.add('editor-hidden');
      if (previewHostEl) previewHostEl.classList.remove('preview-hidden');
      state.onShow && state.onShow(previewContentEl);
    } else {
      if (previewHostEl) previewHostEl.classList.add('preview-hidden');
      if (editorEl) editorEl.classList.remove('editor-hidden');
      editor.setModel(state.model);
      editor.updateOptions({ readOnly: !!state.readOnly });
    }
    render();
    onActiveChange && onActiveChange(filePath);
  }

  function openOrFocus(filePath, content) {
    const existing = openFiles.get(filePath);
    if (existing) {
      setActive(filePath);
      return;
    }
    // A real file:// URI (not Monaco's default inmemory:// scheme) so LSP
    // diagnostics — which are addressed by file URI — can be matched back
    // to the right model (see renderer/src/lsp.js::applyDiagnostics).
    const model = monaco.editor.createModel(content, detectLanguage(filePath), monaco.Uri.file(filePath));
    const state = { model, dirty: false };
    openFiles.set(filePath, state);
    model.onDidChangeContent(() => {
      if (!state.dirty) {
        state.dirty = true;
        render();
        if (activeFilePath === filePath) onActiveChange && onActiveChange(filePath);
      }
      onFileContentChanged && onFileContentChanged(filePath, model.getValue());
    });
    onFileOpened && onFileOpened(filePath, content);
    setActive(filePath);
  }

  function openUntitled() {
    untitledCounter += 1;
    const key = `untitled:Untitled-${untitledCounter}`;
    const model = monaco.editor.createModel('', 'plaintext');
    const state = { model, dirty: false };
    openFiles.set(key, state);
    model.onDidChangeContent(() => {
      if (!state.dirty) {
        state.dirty = true;
        render();
        if (activeFilePath === key) onActiveChange && onActiveChange(key);
      }
    });
    setActive(key);
    return key;
  }

  // Plan mode (Agent Interaction Model): a read-only Markdown tab showing
  // the agent's proposed plan before any code changes happen. Reuses a
  // single synthetic key across calls (closing/reopening the plan tab
  // shouldn't accumulate "Plan", "Plan (2)", ... tabs) — content is just
  // replaced in place on repeat calls, matching how the chat panel itself
  // reuses one conversation rather than opening a new one per message.
  const PLAN_TAB_KEY = 'untitled:Plan';
  function showPlan(markdownText) {
    let state = openFiles.get(PLAN_TAB_KEY);
    if (state) {
      state.model.setValue(markdownText);
    } else {
      const model = monaco.editor.createModel(markdownText, 'markdown');
      state = { model, dirty: false, readOnly: true };
      openFiles.set(PLAN_TAB_KEY, state);
    }
    setActive(PLAN_TAB_KEY);
    return PLAN_TAB_KEY;
  }

  function isPlanTab(filePath) {
    return filePath === PLAN_TAB_KEY;
  }

  // Renames a tab's key after "Save As" gives an untitled buffer a real
  // path — reuses the same model/dirty-state rather than recreating it, so
  // undo history survives the save.
  function rekey(oldKey, newKey) {
    const state = openFiles.get(oldKey);
    if (!state) return;
    openFiles.delete(oldKey);
    openFiles.set(newKey, state);
    if (activeFilePath === oldKey) activeFilePath = newKey;
    render();
  }

  function markSaved(filePath) {
    const state = openFiles.get(filePath);
    if (!state) return;
    state.dirty = false;
    render();
  }

  async function closeTab(filePath) {
    const state = openFiles.get(filePath);
    if (!state) return true;
    if (state.dirty && confirmDiscard) {
      const shouldClose = await confirmDiscard(fileName(filePath));
      if (!shouldClose) return false;
    }
    // Preview tabs carry no Monaco model -- disposing `state.model` would
    // throw on undefined; their cleanup is the onClose hook instead.
    if (state.model) state.model.dispose();
    if (state.onClose) {
      try {
        state.onClose();
      } catch {
        // a preview's own teardown must not block tab close
      }
    }
    openFiles.delete(filePath);
    const reopenable = extractReopenablePath(filePath);
    if (reopenable) lastClosedFilePath = reopenable;
    if (activeFilePath === filePath) {
      const remaining = [...openFiles.keys()];
      if (remaining.length > 0) {
        setActive(remaining[remaining.length - 1]);
      } else {
        activeFilePath = null;
        editor.setModel(null);
        // Closing the LAST tab when it's a preview (Browser/Markdown/PDF/
        // image): setActive() is what normally hides previewHostEl and
        // shows editorEl again on every other close path (switching to a
        // remaining tab, below), but with zero tabs left there's nothing to
        // switch TO, so that toggle never ran -- the preview host (and
        // whatever live content it held, e.g. a running iframe) stayed
        // visible with no tab bar entry for it, which is exactly what "I
        // closed the browser tab and the content is still visible" was.
        if (previewHostEl) previewHostEl.classList.add('preview-hidden');
        if (editorEl) editorEl.classList.remove('editor-hidden');
        if (previewContentEl) previewContentEl.innerHTML = '';
        onActiveChange && onActiveChange(null);
        render();
      }
    } else {
      render();
    }
    return true;
  }

  function getActiveFilePath() {
    return activeFilePath;
  }

  function isDirty(filePath) {
    return openFiles.get(filePath)?.dirty ?? false;
  }

  // Lets a caller read a specific file tab's live Monaco model even while a
  // DIFFERENT tab (e.g. a preview tab) is active and editor.getModel() no
  // longer points at it -- used by the Markdown preview button, which needs
  // the source .md tab's current content while the preview tab is showing.
  function getModelForFile(filePath) {
    return openFiles.get(filePath)?.model ?? null;
  }

  function hasAnyDirty() {
    return [...openFiles.values()].some((s) => s.dirty);
  }

  function getOpenFilePaths() {
    return [...openFiles.keys()];
  }

  function cycleTab(direction) {
    const keys = [...openFiles.keys()];
    if (keys.length < 2) return;
    const currentIndex = keys.indexOf(activeFilePath);
    const nextIndex = (currentIndex + direction + keys.length) % keys.length;
    setActive(keys[nextIndex]);
  }

  // DOM-backed preview tab (1.0.22): a tab whose "content" is rendered into
  // the shared #preview-content host by the caller's onShow callback -- used
  // by previewPane.js for the built-in browser, markdown, PDF and image
  // viewers. `key` must be a `preview:`-prefixed synthetic key; re-opening
  // an existing key updates its callbacks and re-activates (onShow re-runs,
  // so content is always freshly built -- an iframe re-navigates, markdown
  // re-renders from current file state).
  function openDomTab({ key, title, icon, onShow, onClose }) {
    let state = openFiles.get(key);
    if (state && state.kind === 'preview') {
      state.title = title;
      state.icon = icon;
      state.onShow = onShow;
      state.onClose = onClose;
    } else {
      state = { kind: 'preview', title, icon, onShow, onClose, dirty: false };
      openFiles.set(key, state);
    }
    setActive(key);
    return key;
  }

  return {
    openOrFocus,
    openUntitled,
    openDomTab,
    rekey,
    closeTab,
    setActive,
    markSaved,
    getActiveFilePath,
    isDirty,
    getModelForFile,
    isUntitled,
    isPreviewTab,
    hasAnyDirty,
    getOpenFilePaths,
    cycleTab,
    showPlan,
    isPlanTab,
    getLastClosedFilePath,
  };
}
