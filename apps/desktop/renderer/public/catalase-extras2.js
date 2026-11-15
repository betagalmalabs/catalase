/* Catalase extras v2 — unified "+" context menu (Claude Code parity):
 * Context: Attach file… / Mention file from this project… / Clear conversation / Rewind
 * Model:   Switch model… / Effort (dots) / Thinking (toggle)
 */
(function () {
  'use strict';
  if (window.__catalaseExtrasV2) return;
  window.__catalaseExtrasV2 = true;

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];

  // Routed through the app's theme CSS variables (index.html's :root /
  // [data-theme] blocks) instead of hardcoded hex -- this menu used to be a
  // fully isolated dark-only stylesheet that stayed dark under the Light
  // and High Contrast themes (the exact class of bug the app-wide theming
  // fix elsewhere addressed, but this module was added afterward and
  // missed): confirmed via a pixel-level contrast sweep that the "+" button
  // was unreadable (ratio 2.58:1) against the light theme's background.
  const css = document.createElement('style');
  css.textContent = `
.xe-plus-menu{position:fixed;z-index:100000;width:340px;max-height:420px;overflow-y:auto;background:var(--bg-raised, #1f1f22);
  border:1px solid var(--border-strong, #3c3c40);border-radius:var(--radius-lg, 8px);box-shadow:0 8px 24px var(--shadow, rgba(0,0,0,.5));color:var(--text, #d4d4d4);
  font:13px/1.6 var(--font-ui, system-ui,sans-serif);padding-bottom:4px}
.xe-plus-menu .xe-filter{width:100%;box-sizing:border-box;padding:7px 10px;background:var(--bg-input, #141416);border:none;
  border-bottom:1px solid var(--border-strong, #3c3c40);color:var(--text, #d4d4d4);outline:none;border-radius:var(--radius-lg, 8px) var(--radius-lg, 8px) 0 0;font-size:13px}
.xe-plus-menu .xe-sec{padding:6px 12px 2px;color:var(--text-dim, #8b8b90);font-size:11px}
.xe-plus-menu .xe-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:5px 12px;cursor:pointer}
.xe-plus-menu .xe-row:hover,.xe-plus-menu .xe-row.sel{background:var(--bg-hover-strong, #2c2c31)}
.xe-plus-menu .xe-note{color:var(--text-dim, #8b8b90);font-size:12px}
.xe-plus-menu .xe-models{display:none;padding:2px 0 6px}
.xe-plus-menu .xe-model{padding:4px 26px;cursor:pointer}
.xe-plus-menu .xe-model:hover,.xe-plus-menu .xe-model.cur{background:var(--bg-hover-strong, #2c2c31)}
.xe-plus-menu .xe-model.cur{color:var(--accent-soft, #4fc1ff)}
.xe-dots{display:flex;gap:5px;align-items:center}
.xe-dot{width:9px;height:9px;border-radius:50%;background:var(--border-strong, #4b4b52);cursor:pointer}
.xe-dot.on{background:var(--accent, #a371f7)}
.xe-switch{width:30px;height:17px;border-radius:9px;background:var(--border-strong, #4b4b52);position:relative;cursor:pointer;flex:none}
.xe-switch.on{background:var(--success, #238636)}
.xe-switch::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;transition:left .12s}
.xe-switch.on::after{left:15px}
.xe-plus-btn{background:none;border:none;color:var(--text-muted, #9d9d9d);font-size:16px;cursor:pointer;padding:0 8px}
.xe-plus-btn:hover{color:var(--text-bright, #fff)}
`;
  document.head.appendChild(css);

  let menu = null, filterStr = '';

  // Real explanation text for the Effort dots -- previously each dot had no
  // title/tooltip at all, so a user had no way to learn what low/medium/high
  // actually means beyond a generic "Reasoning effort" note on the underlying
  // (hidden, +menu-controlled) <select> the user never sees directly.
  const EFFORT_TOOLTIPS = {
    low: 'Low — fastest, least reasoning',
    medium: 'Medium — balanced',
    high: 'High — slowest, most thorough reasoning',
  };

  const ROWS = [
    { sec: 'Context' },
    { id: 'attach', group: 'Context',  label: 'Attach file…', note: 'any text file' },
    { id: 'mention', group: 'Context', label: 'Mention file from this project…', note: '@' },
    { id: 'clear', group: 'Context',   label: 'Clear conversation', note: 'starts a new chat' },
    { id: 'rewind', group: 'Context',  label: 'Rewind', note: 'undo last turn + files' },
    { id: 'fork', group: 'Context',    label: 'Fork', note: 'branch from last turn' },
    { sec: 'Model' },
    { id: 'switch', group: 'Model',  label: 'Switch model…' },
    { id: 'effort', group: 'Model',  label: 'Effort', dots: true },
    { id: 'think', group: 'Model',   label: 'Thinking', toggle: true, visible: () => { const el = $('#chat-thinking-enabled'); return !!el && !el.hidden; } },
    { id: 'flagfall', group: 'Model', label: 'Switch models when a message is flagged', toggle2: true },
    { sec: 'Customize' },
    { id: 'style', group: 'Customize', label: 'Output style', note: 'support mode' },
    { id: 'memory', group: 'Customize', label: 'Memory', note: '/remember' },
    { id: 'perms', group: 'Customize', label: 'Permissions' },
    { id: 'market', group: 'Customize', label: 'Marketplace (models & plugins)' },
    { id: 'watch', group: 'Customize', label: 'Watch your agent' },
    { sec: 'Settings' },
    { id: 'apikeys', group: 'Settings', label: 'Account & API keys…' },
    { id: 'convs', group: 'Settings', label: 'Conversations…' },
  ];

  function openMenu(anchor) {
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'xe-plus-menu';
    const f = document.createElement('input');
    f.className = 'xe-filter';
    f.placeholder = 'Filter actions…';
    f.oninput = () => { filterStr = f.value.toLowerCase(); render(); f.focus(); };
    menu.appendChild(f);
    menu._body = document.createElement('div');
    menu.appendChild(menu._body);
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 360)) + 'px';
    menu.style.top = Math.max(230, r.top - 6) + 'px';
    menu.style.transform = 'translateY(-100%)';
    render();
    f.focus();
    setTimeout(() => {
      // e.target can be null if the clicked node was detached from the DOM
      // between event capture and dispatch (e.g. an async re-render mid-
      // click, as happened live when clicking "Pull" in Settings) --
      // .contains() itself is null-safe (spec-defined to return false), but
      // the original condition also read e.target.closest/.id directly,
      // which threw TypeError: Cannot read properties of null. Guard once,
      // up front, rather than null-checking each property access.
      const dismiss = (e) => {
        if (!menu) return;
        if (e.target && (menu.contains(e.target) || e.target === anchor)) return; // inside menu or on the anchor -- not a dismiss
        closeMenu();
        document.removeEventListener('mousedown', dismiss, true);
        document.removeEventListener('keydown', onEscape, true);
      };
      // Every other overlay in this app (Settings, Marketplace, Session
      // History) closes on Escape; this menu previously only closed via an
      // outside click or the "+" button's own toggle, which was
      // inconsistent and meant Escape silently did nothing here — found via
      // an exhaustive keyboard sweep where a stale Escape assumption then
      // made the NEXT test step's "+" click close the menu instead of
      // opening a fresh one (2026-09-11).
      const onEscape = (e) => {
        if (e.key === 'Escape' && menu) { closeMenu(); document.removeEventListener('mousedown', dismiss, true); document.removeEventListener('keydown', onEscape, true); }
      };
      document.addEventListener('mousedown', dismiss, true);
      document.addEventListener('keydown', onEscape, true);
    }, 0);
  }
  function closeMenu() { if (menu) { menu.remove(); menu = null; } filterStr = ''; }

  function render() {
    if (!menu) return;
    const b = menu._body;
    b.innerHTML = '';
    let shown = 0;
    ROWS.forEach((row) => {
      if (row.sec) {
        const matches = ROWS.some((r) => !r.sec && r.group === row.sec && (!filterStr || r.label.toLowerCase().includes(filterStr)));
        if (matches || !filterStr) {
          const s = document.createElement('div');
          s.className = 'xe-sec';
          s.textContent = row.sec;
          b.appendChild(s);
        }
        return;
      }
      if (filterStr && !row.label.toLowerCase().includes(filterStr)) return;
      // Generic model-dependent visibility -- a row can declare visible():
      // () => boolean and be skipped entirely when the currently-selected
      // model doesn't support it (today: only Thinking uses this, but any
      // future model-dependent row can reuse the same mechanism rather than
      // a one-off special case).
      if (row.visible && !row.visible()) return;
      shown++;
      const el = document.createElement('div');
      el.className = 'xe-row';
      const right = document.createElement('span');
      right.style.display = 'flex';
      right.style.alignItems = 'center';
      right.style.gap = '10px';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = row.label;
      el.appendChild(labelSpan);
      if (row.dots) {
        const sel = $('#chat-effort-level');
        const opts = sel ? [...sel.options] : [];
        const cur = sel ? sel.selectedIndex : 0;
        // Always-visible, not just on hover: hover-only tooltips are easy to
        // miss (a quick click never triggers them), so the label itself
        // names the current level too -- "Effort" alone told the user
        // nothing without hovering a dot first.
        if (opts[cur]) labelSpan.textContent = `${row.label} (${opts[cur].textContent})`;
        const dots = document.createElement('span');
        dots.className = 'xe-dots';
        opts.forEach((o, i) => {
          const d = document.createElement('span');
          d.className = 'xe-dot' + (i <= cur ? ' on' : '');
          const tip = EFFORT_TOOLTIPS[o.value] || o.textContent;
          d.title = tip; // native title= -- this app has no custom tooltip component
          d.setAttribute('aria-label', tip); // same text, free a11y benefit alongside title=
          d.onclick = (e) => { e.stopPropagation(); if (sel) { sel.selectedIndex = i; sel.dispatchEvent(new Event('change', { bubbles: true })); } render(); };
          dots.appendChild(d);
        });
        right.appendChild(dots);
      } else if (row.toggle) {
        // Real Thinking state lives on #chat-thinking-enabled (a hidden
        // checkbox chatPanel.js owns and includes in the outgoing WS
        // payload) -- previously this hijacked the EFFORT select's
        // selectedIndex instead, conflating two different Anthropic API
        // concepts and doing nothing real. This row is already skipped
        // entirely by render()'s visible() check when the current model
        // doesn't support thinking, so thinkingEl is guaranteed present and
        // visible whenever this branch runs.
        const thinkingEl = $('#chat-thinking-enabled');
        const sw = document.createElement('span');
        sw.className = 'xe-switch' + (thinkingEl && thinkingEl.checked ? ' on' : '');
        sw.onclick = (e) => {
          e.stopPropagation();
          if (!thinkingEl) return;
          thinkingEl.checked = !thinkingEl.checked;
          thinkingEl.dispatchEvent(new Event('change', { bubbles: true }));
          render();
        };
        right.appendChild(sw);
      } else if (row.toggle2) {
        const sw = document.createElement('span');
        sw.className = 'xe-switch' + (window.__xeFlagFallback ? ' on' : '');
        sw.onclick = (e) => {
          e.stopPropagation();
          window.__xeFlagFallback = !window.__xeFlagFallback;
          try { localStorage.setItem('xeFlagFallback', window.__xeFlagFallback ? '1' : '0'); } catch {}
          render();
        };
        right.appendChild(sw);
      } else if (row.note) {
        const n = document.createElement('span');
        n.className = 'xe-note';
        n.textContent = row.note;
        right.appendChild(n);
      }
      el.appendChild(right);
      el.onclick = () => act(row.id);
      b.appendChild(el);
      if (row.id === 'switch') {
        const sel = $('#model-selector');
        if (sel) {
          const wrap = document.createElement('div');
          wrap.className = 'xe-models';
          [...sel.options].forEach((o) => {
            const m = document.createElement('div');
            m.className = 'xe-model' + (sel.value === o.value ? ' cur' : '');
            m.textContent = o.textContent;
            m.onclick = (e) => { e.stopPropagation(); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); closeMenu(); };
            wrap.appendChild(m);
          });
          b.appendChild(wrap);
          el.addEventListener('mouseenter', () => { wrap.style.display = 'block'; });
          el.addEventListener('mouseleave', () => { wrap.style.display = 'none'; });
        }
      }
    });
    if (!shown) {
      const n = document.createElement('div');
      n.className = 'xe-row xe-note';
      n.textContent = 'No matching actions';
      b.appendChild(n);
    }
  }

  function act(id) {
    closeMenu();
    if (id === 'attach') {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      inp.onchange = async () => {
        const input = $('#chat-input');
        if (!input || !inp.files.length) return;
        let extra = '';
        for (const file of [...inp.files].slice(0, 4)) {
          let text = '';
          try { text = await file.text(); } catch { text = '[binary file — not readable as text]'; }
          if (text.length > 20000) text = text.slice(0, 20000) + '\n…(truncated)';
          extra += '\n\n[Attached file: ' + file.name + ']\n```\n' + text + '\n```';
        }
        input.value = (input.value || '') + extra;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      };
      inp.click();
    } else if (id === 'mention') {
      const input = $('#chat-input');
      if (!input) return;
      input.focus();
      input.value = (input.value || '') + '@';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (id === 'clear') {
      const t = $('#session-history-toggle');
      if (t) t.click();
      setTimeout(() => {
        const overlay = $('#session-history-overlay');
        const btn = overlay && [...overlay.querySelectorAll('button')].find((x) => /new conversation|new chat|new session/i.test(x.textContent || ''));
        if (btn) btn.click();
        else window.location.reload();
      }, 400);
    } else if (id === 'rewind') {
      const bubbles = $$('#chat-messages .chat-bubble[data-turn-id]');
      const last = bubbles[bubbles.length - 1];
      // A real, explained gap, not a silent no-op: agent-mode turns and
      // side questions never get a data-turn-id (rewindable turns are
      // plain-chat only — chatPanel.js's PMP-backed session history is
      // what rewind/fork target), and a plain-chat turn only gets one once
      // the server's 'done' event confirms its persisted turn id — so a
      // turn still in flight, or a conversation with none yet, has nothing
      // to target. Telling the user why beats a button that does nothing.
      if (!last) {
        window.__catalaseShowToast?.({ message: 'Nothing to rewind yet.', hint: 'Send a message first, or wait for the current one to finish — a turn only becomes rewindable once the server confirms it.', level: 'info' });
        return;
      }
      last.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      setTimeout(() => {
        const rw = last.querySelector('[data-action="rewind"]');
        if (rw) rw.click();
        else window.__catalaseShowToast?.({ message: 'Rewind is not available for this turn.', hint: 'Agent-mode turns and side questions cannot be rewound — only plain-chat turns.', level: 'info' });
      }, 150);
    } else if (id === 'fork') {
      // Same target rule as rewind above — same reason (see that branch's
      // comment): only a plain-chat turn with a confirmed persisted id can
      // be forked from. Previously only reachable by hovering a message
      // bubble directly (chatPanel.js's data-action="fork"), with no entry
      // here — an exhaustive feature sweep found it undiscoverable from the
      // "+" menu even though Rewind, its sibling action, was already listed
      // (2026-09-11).
      const bubbles = $$('#chat-messages .chat-bubble[data-turn-id]');
      const last = bubbles[bubbles.length - 1];
      if (!last) {
        window.__catalaseShowToast?.({ message: 'Nothing to fork yet.', hint: 'Send a message first, or wait for the current one to finish.', level: 'info' });
        return;
      }
      last.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      setTimeout(() => {
        const fk = last.querySelector('[data-action="fork"]');
        if (fk) fk.click();
        else window.__catalaseShowToast?.({ message: 'Fork is not available for this turn.', hint: 'Agent-mode turns and side questions cannot be forked — only plain-chat turns.', level: 'info' });
      }, 150);
    } else if (id === 'style') {
      const sel = $('#chat-support-mode');
      if (sel) { sel.style.outline = '2px solid var(--accent-soft, #4fc1ff)'; sel.focus(); setTimeout(() => (sel.style.outline = ''), 1500); }
    } else if (id === 'memory') {
      const input = $('#chat-input');
      if (input) { input.value = '/remember '; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); }
    } else if (id === 'perms') {
      // chat-agent-permission-mode is now hidden outside Agent mode (see
      // chatPanel.js's syncPermissionVisibility) -- highlighting a hidden
      // element is a no-op the user can't see, so fall back to the primary
      // mode select, which is always visible and is where Plan mode now lives.
      const perm = $('#chat-agent-permission-mode');
      const sel = perm && !perm.hidden ? perm : $('#chat-mode');
      if (sel) { sel.style.outline = '2px solid var(--accent-soft, #4fc1ff)'; sel.focus(); setTimeout(() => (sel.style.outline = ''), 1500); }
    } else if (id === 'market') {
      const t = $('#marketplace-toggle'); if (t) t.click();
    } else if (id === 'watch') {
      const t = $('#agent-office-toggle'); if (t) t.click();
    } else if (id === 'apikeys') {
      const t = $('#settings-toggle'); if (t) t.click();
    } else if (id === 'convs') {
      const t = $('#session-history-toggle'); if (t) t.click();
    }
  }

  function ensurePlus() {
    const attach = $('#chat-attach-btn');
    if (!attach || document.getElementById('xe-plus-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'xe-plus-btn';
    btn.className = 'xe-plus-btn';
    btn.type = 'button';
    btn.textContent = '+';
    btn.title = 'Context & model actions';
    btn.onclick = (e) => { e.stopPropagation(); if (menu) closeMenu(); else openMenu(btn); };
    attach.parentNode.insertBefore(btn, attach);
  }

  // -------- flagged-message model fallback: on agent error, retry with next model
  function hookWS() {
    const ws = window.__catalaseWS;
    if (!ws || ws.__xeHooked) { return; }
    ws.__xeHooked = true;
    ws.addEventListener('message', (ev) => {
      if (!window.__xeFlagFallback) return;
      let m = null;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m && m.type === 'error' && /error|failed|bad_request|unauthorized|rate/i.test(m.message || '')) {
        const sel = $('#model-selector');
        if (sel && sel.options.length > 1 && !window.__xeFallingBack) {
          window.__xeFallingBack = true;
          const next = sel.options[(sel.selectedIndex + 1) % sel.options.length];
          sel.value = next.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          // retry with the last user message
          const bubbles = $$('#chat-messages .chat-bubble.chat-bubble-user');
          const lastUser = bubbles[bubbles.length - 1];
          const text = lastUser ? lastUser.textContent.trim() : '';
          if (text) {
            setTimeout(() => {
              const input = $('#chat-input');
              if (input) {
                input.value = text;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                const form = $('#chat-form');
                const send = form && [...form.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Send');
                if (send) send.click();
              }
              window.__xeFallingBack = false;
            }, 800);
          } else { window.__xeFallingBack = false; }
        }
      }
    });
  }
  setInterval(() => { ensurePlus(); hookWS(); }, 1000);
  try { window.__xeFlagFallback = localStorage.getItem('xeFlagFallback') === '1'; } catch {}

  ensurePlus();
  hookWS();
  console.log('[catalase-extras2] + context menu loaded');
})();
