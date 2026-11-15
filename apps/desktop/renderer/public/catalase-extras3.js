/* Catalase extras v3 — @mention file listing fallback.
 * The native mention popover lists only @terminal when the repo-map index is
 * missing (backend /repo-map/build currently 500s). Claude Code lists project
 * files on @, so this module provides them via window.catalase.workspace.readDir.
 */
(function () {
  'use strict';
  if (window.__catalaseExtrasV3) return;
  window.__catalaseExtrasV3 = true;

  const css = document.createElement('style');
  css.textContent = `
.xe-file-mention{position:absolute;z-index:9998;min-width:260px;max-width:380px;max-height:220px;overflow-y:auto;
  background:var(--bg-raised,#252526);border:1px solid var(--border-strong,#454545);border-radius:var(--radius-sm,6px);box-shadow:0 4px 14px var(--shadow,rgba(0,0,0,.45));
  font:12px/1.6 var(--font-ui,system-ui,sans-serif);color:var(--text,#ccc)}
.xe-file-mention .xe-f{padding:4px 10px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.xe-file-mention .xe-f.active{background:var(--bg-hover-strong,#04395e)}
.xe-file-mention .xe-f .d{color:var(--text-dim,#9d9d9d)}
`;
  document.head.appendChild(css);

  let files = null;        // cached workspace file list (relative paths)
  let filesAt = 0;         // cache timestamp — workspace root can change on relaunch
  let walking = false;
  const CACHE_TTL = 15000;
  let popup = null;        // { el, items, activeIndex, tokenStart }
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '__pycache__', '.venv', '.catalase', '.toolchain', 'playwright-report']);

  async function walk(dir, depth, acc) {
    if (depth > 3 || acc.length > 400) return;
    let res;
    try { res = await window.catalase.workspace.readDir(dir); } catch { return; }
    for (const e of (res.entries || [])) {
      if (acc.length > 400) return;
      if (e.isDirectory) { if (!SKIP.has(e.name)) await walk(e.path, depth + 1, acc); }
      else acc.push(e.path);
    }
  }

  function ensureFiles() {
    if (walking) return Promise.resolve();
    if (files && Date.now() - filesAt < CACHE_TTL) return Promise.resolve();
    walking = true;
    const acc = [];
    return walk('.', 0, acc).then(() => { files = acc.sort(); filesAt = Date.now(); walking = false; refresh(); })
      .catch(() => { walking = false; });
  }

  function score(path, q) {
    const p = path.toLowerCase();
    const idx = p.lastIndexOf(q);
    if (idx === -1) {
      // subsequence fallback
      let pi = 0;
      for (const ch of p) { if (ch === q[pi]) pi++; if (pi === q.length) return 500; }
      return -1;
    }
    const base = p.split('/').pop();
    if (base.startsWith(q)) return 1000 - p.length;
    return 2000 - idx - p.length * 0.1;
  }

  function matches(q) {
    if (!files) return [];
    if (!q) return files.slice(0, 12);
    const ql = q.toLowerCase();
    return files.map((f) => ({ f, s: score(f, ql) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => a.s - b.s)
      .slice(0, 12)
      .map((x) => x.f);
  }

  function close() {
    if (popup) {
      popup.el.remove();
      popup = null;
      restoreNative();
      document.removeEventListener('click', dismissOnOutsideClick, true);
    }
  }
  // Scoped to only-while-open (attached in open(), detached here) rather
  // than an always-on module-level listener -- reduces the window where a
  // null e.target (a click target detached from the DOM before dispatch)
  // could ever reach this handler at all.
  function dismissOnOutsideClick(e) {
    if (!popup) return;
    if (e.target && (popup.el.contains(e.target) || e.target.id === 'chat-input')) return;
    close();
  }
  let nativeDisplay = '';
  function restoreNative() {
    const v = document.getElementById('chat-mention-popover');
    if (v && nativeDisplay) { v.style.display = nativeDisplay; nativeDisplay = ''; }
  }

  function refresh() {
    const input = document.getElementById('chat-input');
    if (!input || !popup) return;
    const caret = input.selectionStart || input.value.length;
    const m = input.value.slice(0, caret).match(/@([\w./\\-]*)$/);
    const items = m ? matches(m[1]) : [];
    popup.items = items;
    popup.activeIndex = 0;
    if (!items.length) { close(); return; }
    // Escaped: file names come from the open repo and can contain markup.
    const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    popup.el.innerHTML = items.map((f, i) => {
      const parts = f.split('/');
      const name = parts.pop();
      const dir = parts.join('/');
      return `<div class="xe-f${i === 0 ? ' active' : ''}" data-i="${i}"><b>${esc(name)}</b> <span class="d">${dir ? '· ' + esc(dir) : ''}</span></div>`;
    }).join('');
  }

  function open() {
    if (popup) return;
    const el = document.createElement('div');
    el.className = 'xe-file-mention';
    el.addEventListener('mousedown', (e) => {
      if (!e.target) return;
      const it = e.target.closest('.xe-f');
      if (it) accept(parseInt(it.dataset.i, 10));
    });
    document.body.appendChild(el);
    popup = { el, items: [], activeIndex: 0 };
    const v = document.getElementById('chat-mention-popover');
    if (v && !nativeDisplay) { nativeDisplay = v.style.display || ''; v.style.display = 'none'; }
    document.addEventListener('click', dismissOnOutsideClick, true);
  }

  function position() {
    if (!popup) return;
    const input = document.getElementById('chat-input');
    const r = input.getBoundingClientRect();
    popup.el.style.left = Math.round(r.left) + 'px';
    popup.el.style.top = Math.round(r.top - popup.el.offsetHeight - 6) + 'px';
  }

  function accept(i) {
    const input = document.getElementById('chat-input');
    const path = popup && popup.items[i];
    close();
    if (!input || !path) return;
    const caret = input.selectionStart || input.value.length;
    const before = input.value.slice(0, caret).replace(/@([\w./\\-]*)$/, '@' + path + ' ');
    input.value = before + input.value.slice(caret);
    const pos = before.length;
    input.setSelectionRange(pos, pos);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }

  function maybeHandle() {
    const input = document.getElementById('chat-input');
    if (!input) return false;
    const caret = input.selectionStart || 0;
    const m = input.value.slice(0, caret).match(/@([\w./\\-]*)$/);
    if (!m) { close(); return false; }
    // if the native popover already lists real files, let it win
    const v = document.getElementById('chat-mention-popover');
    const nativeHasFiles = v && !v.hidden && !!v.querySelector('.chat-mention-item:not([title="@terminal"])');
    if (nativeHasFiles) { close(); return false; }
    ensureFiles();
    if (!files) return false; // still walking; stay quiet
    if (!popup) open();
    refresh();
    position();
    return true;
  }

  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'chat-input') setTimeout(maybeHandle, 30);
  }, true);

  document.addEventListener('keydown', (e) => {
    if (!popup) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      if (e.key === 'Escape') { close(); return; }
      e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation();
      if (e.key === 'ArrowDown') popup.activeIndex = Math.min(popup.activeIndex + 1, popup.items.length - 1);
      else if (e.key === 'ArrowUp') popup.activeIndex = Math.max(popup.activeIndex - 1, 0);
      else { accept(popup.activeIndex); suppressKeyUp(); return; }
      [...popup.el.children].forEach((c, i) => c.classList.toggle('active', i === popup.activeIndex));
    }
  }, true);

  let upSuppress = false;
  function suppressKeyUp() {
    upSuppress = true;
    setTimeout(() => (upSuppress = false), 150);
  }
  document.addEventListener('keyup', (e) => {
    if (upSuppress) { upSuppress = false; e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation(); }
  }, true);

  // Same repositioning gap as catalase-extras.js's slash popup, same fix:
  // position() already no-ops when closed (`if (!popup) return;`), so these
  // listeners only do real work while the mention popup is actually open.
  window.addEventListener('resize', position);
  document.body.addEventListener('catalasepanelorderchange', position);
  (function observeChatInputContainer() {
    const container = document.getElementById('chat-form');
    if (!container) { setTimeout(observeChatInputContainer, 500); return; }
    new ResizeObserver(position).observe(container);
  })();

  console.log('[catalase-extras3] mention file provider loaded');
})();
