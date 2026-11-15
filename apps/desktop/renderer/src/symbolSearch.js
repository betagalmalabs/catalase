// Catalase — Go to Symbol in Workspace (Ctrl+Shift+O, VSCode's standard
// binding for this). /repo-map/search (repoMapClient.js's searchRepoMap)
// and its backend implementation (repo_map.py's find_symbol) were both
// real and complete, but had ZERO caller anywhere in the renderer —
// confirmed via a project-wide grep — so the feature was entirely
// unreachable from the UI despite being fully built server-side. This
// wires a real entry point: type a symbol name substring, get ranked
// file:line results, click (or Enter) to jump straight to the definition.
import { searchRepoMap } from './repoMapClient.js';

const KIND_ICON = { function: '𝑓', class: '◇', method: '𝑓', variable: '=' };

export function createSymbolSearch({ getWorkspaceRoot, openFileAtPath }) {
  let overlay = null;
  let items = [];
  let activeIndex = 0;
  let docKeydownHandler = null;

  function close() {
    if (overlay) { overlay.remove(); overlay = null; }
    if (docKeydownHandler) { document.removeEventListener('keydown', docKeydownHandler, true); docKeydownHandler = null; }
  }

  function render(input, listEl, statusEl) {
    listEl.innerHTML = '';
    if (!items.length) {
      statusEl.textContent = input.value.trim() ? 'No matching symbols.' : 'Type a function/class/variable name…';
      return;
    }
    statusEl.textContent = '';
    items.forEach((item, i) => {
      const row = document.createElement('div');
      row.style.cssText = `padding:6px 10px;cursor:pointer;display:flex;gap:8px;align-items:center;${i === activeIndex ? 'background:var(--bg-hover-strong);' : ''}`;
      row.innerHTML = `
        <span style="opacity:.7;width:16px;text-align:center;">${KIND_ICON[item.kind] || '•'}</span>
        <span style="color:var(--text);">${item.name}</span>
        <span style="color:var(--text-dim);font-size:11px;margin-left:auto;">${item.file.split(/[\\/]/).pop()}:${item.line}</span>
      `;
      row.addEventListener('mouseenter', () => { activeIndex = i; render(input, listEl, statusEl); });
      row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(item); });
      listEl.appendChild(row);
    });
  }

  function pick(item) {
    close();
    openFileAtPath(item.file, item.line);
  }

  function open() {
    if (overlay) return;
    const root = getWorkspaceRoot && getWorkspaceRoot();
    overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;background:var(--overlay-scrim);display:flex;align-items:flex-start;justify-content:center;padding-top:12vh;';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--bg-raised);border:1px solid var(--border-strong);border-radius:var(--radius-lg);width:520px;max-width:90vw;box-shadow:0 8px 24px var(--shadow);font:13px var(--font-ui);overflow:hidden;';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'Go to Symbol in Workspace…';
    input.style.cssText = 'width:100%;box-sizing:border-box;padding:10px 12px;background:var(--bg-input);color:var(--text);border:none;border-bottom:1px solid var(--border-strong);font-size:14px;outline:none;';
    const listEl = document.createElement('div');
    listEl.style.cssText = 'max-height:320px;overflow-y:auto;';
    const statusEl = document.createElement('div');
    statusEl.style.cssText = 'padding:10px 12px;color:var(--text-dim);';
    box.appendChild(input);
    box.appendChild(statusEl);
    box.appendChild(listEl);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    input.focus();

    if (!root) {
      statusEl.textContent = 'Open a folder first to search its symbols.';
      input.disabled = true;
    }

    let debounceTimer = null;
    input.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      const q = input.value.trim();
      if (!q) { items = []; activeIndex = 0; render(input, listEl, statusEl); return; }
      debounceTimer = setTimeout(async () => {
        const result = await searchRepoMap(root, q);
        if (result.error) {
          items = [];
          statusEl.textContent = result.error.message || 'This workspace has not been indexed yet — open the folder again.';
          listEl.innerHTML = '';
          return;
        }
        items = result.results || [];
        activeIndex = 0;
        render(input, listEl, statusEl);
      }, 200);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIndex = Math.min(activeIndex + 1, items.length - 1); render(input, listEl, statusEl); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); activeIndex = Math.max(activeIndex - 1, 0); render(input, listEl, statusEl); return; }
      if (e.key === 'Enter' && items.length) { e.preventDefault(); pick(items[activeIndex]); return; }
    });

    // The input can be disabled (no workspace open case above), which
    // means it never receives focus or keydown events at all -- Escape
    // pressed anywhere in the document must still close this modal, the
    // same way it does for every other overlay in this app (promptDialog.js,
    // catalase-extras2.js's "+" menu). close() above already tears this
    // listener down, whichever path triggers it.
    docKeydownHandler = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', docKeydownHandler, true);

    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  }

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      open();
    }
  });

  return { open, close };
}
