// Catalase — file tree sidebar. Lazy-loads directory children on expand
// (avoids a full recursive read for large projects), overlays git status
// markers (M/U/A) from `git status --porcelain`, refreshed on demand and
// after every save (see main.js wiring).
import { showPromptDialog } from './promptDialog.js';
import { icon, iconButtonHtml } from './icons.js';

const STATUS_LABEL = { modified: 'M', untracked: 'U', staged: 'A' };
const STATUS_CLASS = { modified: 'git-modified', untracked: 'git-untracked', staged: 'git-staged' };
// Screen reader support: the single-letter marker (M/U/A) is a real word
// to a sighted user via convention, but "M" alone means nothing read aloud
// -- aria-label carries the actual word without changing the compact
// visual marker sighted users already recognize.
const STATUS_ARIA_LABEL = { modified: 'modified', untracked: 'untracked', staged: 'staged' };

export function createFileTree(container, { onOpenFile, onFolderOpened: initialOnFolderOpened } = {}) {
  let onFolderOpened = initialOnFolderOpened;
  container.innerHTML = `
    <div class="file-tree">
      <div class="panel-title-row"><span class="panel-drag-grip" title="Drag to reorder panels">⠿</span><div class="panel-title">Explorer</div></div>
      <div class="file-tree-header">
        <span id="file-tree-root-label">No folder open</span>
        <div class="file-tree-header-actions">
          <button type="button" id="file-tree-new-file-btn" class="icon-btn" title="New File at workspace root">${iconButtonHtml('filePlus', 'New file')}</button>
          <button type="button" id="file-tree-new-folder-btn" class="icon-btn" title="New Folder at workspace root">${iconButtonHtml('folderPlus', 'New folder')}</button>
        </div>
        <button type="button" id="file-tree-open-btn" class="btn-primary">Open Folder</button>
      </div>
      <div class="file-tree-body" id="file-tree-body"></div>
    </div>
  `;

  const rootLabelEl = container.querySelector('#file-tree-root-label');
  const openBtn = container.querySelector('#file-tree-open-btn');
  const newFileBtn = container.querySelector('#file-tree-new-file-btn');
  const newFolderBtn = container.querySelector('#file-tree-new-folder-btn');
  const bodyEl = container.querySelector('#file-tree-body');

  let workspaceRoot = null;
  let gitStatuses = {};

  async function refreshGitStatus() {
    const result = await window.catalase.workspace.gitStatus();
    gitStatuses = result.available ? result.statuses : {};
    applyStatusMarkers();
  }

  function applyStatusMarkers() {
    bodyEl.querySelectorAll('.file-tree-entry').forEach((el) => {
      const entryPath = el.dataset.path;
      const marker = el.querySelector('.file-tree-status');
      const status = gitStatuses[entryPath];
      el.classList.remove('git-modified', 'git-untracked', 'git-staged');
      if (status) {
        el.classList.add(STATUS_CLASS[status]);
        marker.textContent = STATUS_LABEL[status];
        marker.setAttribute('aria-label', STATUS_ARIA_LABEL[status]);
      } else {
        marker.textContent = '';
        marker.removeAttribute('aria-label');
      }
    });
  }

  function showDirError(error) {
    const div = document.createElement('div');
    div.className = 'file-tree-error';
    div.textContent = `${error.message} ${error.hint || ''}`;
    bodyEl.appendChild(div);
  }

  // Reports a create/rename/delete failure the same visible way
  // showDirError already does for a bad directory read -- inline, not a
  // silent console-only failure, since these operations touch real files
  // and a permission-denied or name-collision needs to be seen.
  function showOpError(error) {
    if (!error) return;
    const div = document.createElement('div');
    div.className = 'file-tree-error';
    div.textContent = `${error.message} ${error.hint || ''}`;
    bodyEl.insertBefore(div, bodyEl.firstChild);
    setTimeout(() => div.remove(), 6000);
  }

  // Full re-render is the simplest reliable way to reflect a create/
  // rename/delete: openFolder() already does exactly that for the initial
  // load, and reusing it means every expand-state gets recomputed fresh
  // rather than trying to patch one <li> in place and risk drifting from
  // what's actually on disk.
  function refreshTree() {
    if (workspaceRoot) return openFolder(workspaceRoot);
  }

  // Lighter-weight than refreshTree()/openFolder(): re-reads and re-renders
  // the tree from disk without firing onFolderOpened (session restore, VCM
  // restore-prompt check, repo-map reindex) -- those are "a workspace just
  // became active" hooks, wrong to re-fire every time a file changes under
  // an already-open workspace. For external changes the tree has no other
  // way to learn about: files an AI agent creates/edits via its own tool
  // calls bypass every UI path (promptCreateFile etc.) that already calls
  // refreshTree() above, so the Explorer panel silently went stale after
  // any agent-driven file write until this existed (found via user report:
  // agent built a multi-file project, Explorer kept showing the pre-agent
  // listing even though the files were real on disk) -- see chatPanel.js's
  // onFilesChanged wiring.
  async function reloadTree() {
    if (!workspaceRoot) return;
    bodyEl.innerHTML = '';
    const rootUl = document.createElement('ul');
    rootUl.className = 'file-tree-list file-tree-root-list';
    bodyEl.appendChild(rootUl);
    await renderChildren(workspaceRoot, rootUl, 0);
    await refreshGitStatus();
  }

  async function promptCreateFile(dirPath) {
    const name = await showPromptDialog('New file name', '');
    if (!name || !name.trim()) return;
    const result = await window.catalase.workspace.createFile(dirPath, name.trim());
    if (result.error) { showOpError(result.error); return; }
    await refreshTree();
  }

  async function promptCreateFolder(dirPath) {
    const name = await showPromptDialog('New folder name', '');
    if (!name || !name.trim()) return;
    const result = await window.catalase.workspace.createFolder(dirPath, name.trim());
    if (result.error) { showOpError(result.error); return; }
    await refreshTree();
  }

  async function promptRename(entryPath, currentName) {
    const name = await showPromptDialog('Rename', currentName);
    if (!name || !name.trim() || name.trim() === currentName) return;
    const parentDir = entryPath.slice(0, entryPath.length - currentName.length).replace(/[\\/]$/, '');
    const newPath = `${parentDir}${entryPath.includes('\\') ? '\\' : '/'}${name.trim()}`;
    const result = await window.catalase.workspace.renameEntry(entryPath, newPath);
    if (result.error) { showOpError(result.error); return; }
    await refreshTree();
  }

  async function promptDelete(entryPath, name, isDirectory) {
    if (!window.confirm(`Delete ${isDirectory ? 'folder' : 'file'} "${name}"? This cannot be undone.`)) return;
    const result = await window.catalase.workspace.deleteEntry(entryPath, isDirectory);
    if (result.error) { showOpError(result.error); return; }
    await refreshTree();
  }

  // A single shared context-menu element (same pattern as
  // catalase-extras2.js's "+" menu) rather than one per entry -- built and
  // positioned fresh on each right-click, torn down on the next
  // outside-click or Escape.
  let ctxMenuEl = null;
  function closeContextMenu() {
    if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  }
  function openContextMenu(x, y, items) {
    closeContextMenu();
    const menu = document.createElement('div');
    menu.className = 'file-tree-context-menu';
    menu.setAttribute('role', 'menu');
    menu.style.cssText = `position:fixed;left:${x}px;top:${y}px;z-index:9999;background:var(--bg-raised);border:1px solid var(--border-strong);border-radius:var(--radius-sm);padding:4px 0;min-width:160px;box-shadow:0 4px 12px var(--shadow);font:12px var(--font-ui);`;
    for (const item of items) {
      const row = document.createElement('div');
      row.textContent = item.label;
      row.style.cssText = 'padding:6px 12px;color:var(--text);cursor:pointer;outline:none;';
      // Keyboard accessibility: these rows were plain <div>s -- not
      // focusable and with no Enter/Space handler -- so the entire tree
      // context menu (New File/Folder/Rename/Delete) was mouse-only; a
      // keyboard user could open the menu but never activate anything in
      // it (found by the file-tree regression sweep, 2026-09-11).
      row.setAttribute('role', 'menuitem');
      row.tabIndex = 0;
      row.addEventListener('mouseenter', () => { row.style.background = 'var(--bg-hover-strong)'; row.focus(); });
      row.addEventListener('mouseleave', () => { row.style.background = ''; });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeContextMenu(); item.action(); }
      });
      row.addEventListener('click', () => { closeContextMenu(); item.action(); });
      menu.appendChild(row);
    }
    document.body.appendChild(menu);
    ctxMenuEl = menu;
    setTimeout(() => {
      document.addEventListener('mousedown', function onOutside(e) {
        if (!menu.contains(e.target)) { closeContextMenu(); document.removeEventListener('mousedown', onOutside); }
      });
    }, 0);
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeContextMenu(); });

  async function renderChildren(dirPath, parentUl, depth) {
    const result = await window.catalase.workspace.readDir(dirPath);
    if (result.error) {
      showDirError(result.error);
      return;
    }
    for (const entry of result.entries) {
      const li = document.createElement('li');
      li.className = 'file-tree-entry';
      li.dataset.path = entry.path;
      li.style.paddingLeft = `${depth * 14}px`;
      li.innerHTML = `
        <span class="file-tree-icon">${entry.isDirectory ? '📁' : '📄'}</span>
        <span class="file-tree-name"></span>
        <span class="file-tree-status"></span>
      `;
      // textContent, never interpolated into the HTML above: file names
      // come from whatever repo is open, and on Linux/macOS a name like
      // `<img src=x onerror=...>` is legal -- interpolating it ran script
      // with access to window.catalase (terminal, file writes).
      li.querySelector('.file-tree-name').textContent = entry.name;
      parentUl.appendChild(li);

      if (entry.isDirectory) {
        let expanded = false;
        let childUl = null;
        li.addEventListener('click', async (event) => {
          event.stopPropagation();
          if (!expanded) {
            childUl = document.createElement('ul');
            childUl.className = 'file-tree-list';
            parentUl.insertBefore(childUl, li.nextSibling);
            await renderChildren(entry.path, childUl, depth + 1);
            expanded = true;
            li.classList.add('expanded');
          } else {
            childUl.remove();
            expanded = false;
            li.classList.remove('expanded');
          }
        });
        li.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openContextMenu(event.clientX, event.clientY, [
            { label: 'New File…', action: () => promptCreateFile(entry.path) },
            { label: 'New Folder…', action: () => promptCreateFolder(entry.path) },
            { label: 'Rename…', action: () => promptRename(entry.path, entry.name) },
            { label: 'Delete', action: () => promptDelete(entry.path, entry.name, true) },
          ]);
        });
      } else {
        li.addEventListener('click', (event) => {
          event.stopPropagation();
          onOpenFile && onOpenFile(entry.path);
        });
        li.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openContextMenu(event.clientX, event.clientY, [
            { label: 'Rename…', action: () => promptRename(entry.path, entry.name) },
            { label: 'Delete', action: () => promptDelete(entry.path, entry.name, false) },
          ]);
        });
      }
    }
    applyStatusMarkers();
  }

  // Close Folder (menu:closeFolder, via renderer/src/main.js's
  // closeFolderViaDialog) resets to literally the same state createFileTree's
  // initial render already produces -- not a separate empty-state design,
  // just "run the reset path". Routed through onRootChanged below with
  // root === null, same push channel CLI-argument root assignment already
  // uses, rather than a second IPC round-trip.
  function resetToNoFolderOpen() {
    workspaceRoot = null;
    rootLabelEl.textContent = 'No folder open';
    bodyEl.innerHTML = '';
    gitStatuses = {};
  }

  async function openFolder(root) {
    if (!root) { resetToNoFolderOpen(); return; }
    workspaceRoot = root;
    rootLabelEl.textContent = root;
    bodyEl.innerHTML = '';
    const rootUl = document.createElement('ul');
    rootUl.className = 'file-tree-list file-tree-root-list';
    bodyEl.appendChild(rootUl);
    await renderChildren(root, rootUl, 0);
    await refreshGitStatus();
    // Fires on every real folder-open (button click below AND any
    // programmatic call, e.g. CLI-argument launches), so callers that need
    // to react to "a workspace just became active" (session restore, VCM
    // restore-prompt check, repo-map indexing, git panel refresh) have one
    // reliable hook. main.js previously reassigned this module's exported
    // `openFolder` property after the fact expecting the button handler
    // below to pick up the replacement — it never did, because a closure
    // binds the function it was defined with, not whatever a caller later
    // assigns to a same-named property on the returned object. That silently
    // skipped session restore and repo-map indexing on every real "Open
    // Folder" click (found via a resume-session repro, 2026-09-10).
    onFolderOpened && onFolderOpened(root);
  }

  openBtn.addEventListener('click', async () => {
    const result = await window.catalase.workspace.openFolder();
    if (!result) return;
    await openFolder(result.root);
  });

  newFileBtn.addEventListener('click', () => { if (workspaceRoot) promptCreateFile(workspaceRoot); });
  newFolderBtn.addEventListener('click', () => { if (workspaceRoot) promptCreateFolder(workspaceRoot); });

  // Right-click on empty tree space (not on any entry -- those stop
  // propagation in their own contextmenu handlers above) offers the same
  // New File/Folder actions, scoped to the workspace root.
  bodyEl.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (!workspaceRoot) return;
    openContextMenu(event.clientX, event.clientY, [
      { label: 'New File…', action: () => promptCreateFile(workspaceRoot) },
      { label: 'New Folder…', action: () => promptCreateFolder(workspaceRoot) },
    ]);
  });

  // The app was launched with a workspace path as a CLI argument — the main
  // process already set the root and pushes it here once the tree exists.
  window.catalase.workspace.onRootChanged(async ({ root }) => {
    await openFolder(root);
  });

  return {
    openFolder,
    reloadTree,
    refreshGitStatus,
    getWorkspaceRoot: () => workspaceRoot,
    // Real replacement for main.js's old `fileTree.openFolder = async (root)
    // => {...}` monkeypatch: that assignment only ever changed the property
    // on this returned object, never the `openFolder` identifier the button
    // listener and onRootChanged above actually call (a closure binds to the
    // name in its own scope, not whatever a caller later does to a
    // same-named property elsewhere) — so every hook main.js chained onto it
    // (session restore, git refresh, VCM restore-prompt, repo-map indexing)
    // silently never ran, on a real folder-open OR a CLI-argument launch.
    // main.js now calls this once all of those dependents exist.
    setOnFolderOpened: (cb) => { onFolderOpened = cb; },
  };
}
