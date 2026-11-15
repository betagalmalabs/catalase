/* Catalase extras — parity features added after the Claude Code (VSCode) audit:
 *   1. Slash-command popup  (type "/" at start of the chat input)
 *   2. (removed) Plan permission mode option — Plan is now its own top-level
 *      value on the unified #chat-mode select (chatPanel.js), not a sub-level
 *      of the Agent-mode permission dropdown this file used to inject it into
 *   3. Stop button          (interrupt a running agent turn; ESC when input empty)
 *   4. (removed) Message queueing — chatPanel.js owns Enter/Send while a turn
 *      is running (it injects the text as context into that turn). This file
 *      used to intercept the same keystroke in the capture phase and cancel
 *      it, which silently disabled the panel's handler.
 * Self-contained: injects its own CSS, tolerates the chat panel being re-rendered.
 */
(function () {
  'use strict';
  if (window.__catalaseExtrasLoaded) return;
  window.__catalaseExtrasLoaded = true;

  // ---------------------------------------------------------------- CSS
  const style = document.createElement('style');
  style.textContent = `
.xe-slash-popup{position:absolute;z-index:9999;min-width:280px;max-width:360px;max-height:240px;overflow-y:auto;
  background:var(--bg-raised,#252526);border:1px solid var(--border-strong,#454545);border-radius:var(--radius-sm,6px);
  box-shadow:0 4px 14px var(--shadow,rgba(0,0,0,.45));font:12px/1.5 var(--font-ui,inherit);color:var(--text,#ccc)}
.xe-slash-item{display:flex;justify-content:space-between;gap:12px;padding:5px 10px;cursor:pointer;white-space:nowrap}
.xe-slash-item .xe-cmd{font-weight:600;color:var(--accent-soft,#4fc1ff)}
.xe-slash-item .xe-desc{color:var(--text-dim,#9d9d9d);overflow:hidden;text-overflow:ellipsis}
.xe-slash-item.active{background:var(--bg-hover-strong,#04395e)}
.xe-stop-btn{background:var(--danger-bg,#5a1d1d);color:var(--danger-text,#f48771);border:1px solid var(--danger-border,#803939);border-radius:var(--radius-sm,4px);padding:4px 10px;
  cursor:pointer;font:12px var(--font-ui,inherit);margin-right:4px}
.xe-stop-btn:hover{filter:brightness(1.15)}
.xe-stop-btn[disabled]{background:var(--disabled-bg,#3d3d3d);color:var(--disabled-text,#9a9a9a);border-color:var(--border-strong,#3c3c40);cursor:default}
.xe-stop-btn[disabled]:hover{filter:none}
.xe-status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px;background:var(--success,#3fb950)}
.xe-status-dot.busy{background:var(--warning,#d29922);animation:xe-pulse 1s infinite alternate}
@keyframes xe-pulse{from{opacity:1}to{opacity:.4}}
`;
  document.head.appendChild(style);

  // ------------------------------------------------------------ helpers
  const $ = (sel) => document.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const SLASH_COMMANDS = [
    { cmd: '/explain',   desc: 'Explain the selected or referenced code' },
    { cmd: '/fix',       desc: 'Find and fix a bug you describe' },
    { cmd: '/test',      desc: 'Generate tests for the referenced code' },
    { cmd: '/document',  desc: 'Write docstrings / comments for referenced code' },
    { cmd: '/review',    desc: 'Review recent changes for problems' },
    { cmd: '/refactor',  desc: 'Refactor referenced code (describe goal)' },
    { cmd: '/debug',     desc: 'Diagnose an error you paste or reference' },
    { cmd: '/deep-research', desc: 'Research a topic thoroughly before answering' },
    { cmd: '/init',      desc: 'Onboard: generate agent instructions for this repo' },
    { cmd: '/clear',     desc: 'Start a fresh conversation (keeps project memory)' },
    { cmd: '/model',     desc: 'Switch the chat model' },
    { cmd: '/effort',    desc: 'Change reasoning effort' },
    { cmd: '/remember',  desc: 'Store a fact as a memory for this project' },
    { cmd: '/btw',       desc: 'Ask a side question without adding it to the conversation' },
    { cmd: '/usage',     desc: "Show this session's cost breakdown by model" },
    { cmd: '/mcp',       desc: 'Show configured MCP servers and connection status' },
    { cmd: '/resume',    desc: 'Open the Conversations panel to pick a session' },
    { cmd: '/fork',      desc: 'Branch the latest message into a new conversation' },
    { cmd: '/rewind',    desc: 'Revert files + conversation to the latest message' },
    { cmd: '/config',    desc: 'Open Settings' },
    { cmd: '/diff',      desc: 'Open the Source Control diff view' },
    { cmd: '/help',      desc: 'Show available commands' },
  ];

  const TEMPLATES = {
    '/explain':  'Explain how this works, step by step: ',
    '/fix':      'Fix this bug: ',
    '/test':     'Write thorough unit tests for the code I referenced. Cover edge cases.',
    '/document': 'Add clear docstrings/comments to the code I referenced. Do not change behavior.',
    '/review':   'Review my recent changes. List bugs, risks and simplifications with file:line references.',
    '/refactor': 'Refactor the code I referenced. Goal: ',
    '/debug':    'Diagnose this error and propose the fix: ',
    '/deep-research': 'Research this thoroughly — list options, trade-offs and a recommendation: ',
    '/init':     'Explore this repository and generate a concise AGENTS.md describing structure, conventions and how to build/test it.',
    '/remember': '/remember ',
  };

  // non-template commands handled specially on accept.
  // /clear, /model, and /effort used to live here as "highlight/click the
  // relevant control" shortcuts -- but that's a SEPARATE, weaker action
  // than what those commands actually do when typed directly and sent
  // (chatPanel.js's own real dispatch handlers: /clear genuinely starts a
  // fresh session, /model genuinely switches the model, /effort genuinely
  // sets the level). Two different behaviors for "pick from the dropdown"
  // vs "type it and press Enter" is exactly the divergence bug found live
  // (2026-10-01/02: /clear picked from the dropdown here just clicked a
  // toggle button and left the actual clearing to a manual follow-up click;
  // typed-and-Enter fell through this file's own popup-only interception
  // entirely and was sent to the model as literal text). Removed so
  // acceptSlash's default behavior (insert the command text into the input)
  // is the ONLY path for these three -- the user still presses Enter
  // afterward, which now reaches chatPanel.js's real handler either way.
  const SPECIAL = {};

  // ------------------------------------------------------------ state
  let stopping = false;
  let suppressNextKeyUp = false;

  // Whitelist the real busy-narration prefixes (chatPanel.js's
  // startNarration phrases + 'rewinding…') instead of blacklisting known
  // idle strings. The blacklist version treated 'done — model=...
  // cost=$...' (the actual post-turn idle status) as busy, since it starts
  // with none of 'connected'/'disconnected'/'offline' — every message
  // after the first turn silently queued instead of sending. Found via a
  // model-switch repro where turn 2 never even reached the WebSocket
  // (2026-09-10).
  const BUSY_PREFIXES = ['analyzing your request', 'gathering context', 'thinking', 'still working', 'agent working', 'rewinding'];
  const busyTexts = () => {
    // Prefer the panel's own per-session activity state. The prefix list
    // below is a last-resort fallback for a renderer build that predates
    // __catalaseIsBusy: matching narration copy is inherently fragile and
    // has rotted twice (2026-09 queueing bug, then the re-themed poses --
    // 'Chef is cooking…', "Detective's on the case…", 'Digging up clues…'
    // etc. match none of these prefixes, which made Stop a silent no-op).
    const authoritative = window.__catalaseIsBusy;
    if (typeof authoritative === 'function') {
      try { return !!authoritative(); } catch { /* fall through to the text probe */ }
    }
    const s = $('#chat-status');
    if (!s) return false;
    const t = (s.textContent || '').trim().toLowerCase();
    if (!t) return false;
    return BUSY_PREFIXES.some((p) => t.startsWith(p));
  };

  const getWS = () => window.__catalaseWS;

  async function stopRun() {
    stopping = true;
    syncStopButton();
    const ws = getWS();
    const open = ws && ws.readyState === 1;
    // The backend now cancels one session's turn in place (cancel_turn ->
    // turn_cancelled). The old interrupt was closing the whole WebSocket,
    // which tore down every other session on the connection and forced a
    // reconnect just to stop one run. Socket close is kept only as the
    // fallback for a backend too old to know cancel_turn.
    if (open) {
      // Plain string, kept in sync by chatPanel.js on every session change.
      ws.send(JSON.stringify({ type: 'cancel_turn', session_id: window.__catalaseSessionId || null }));
    }
    setStatusFlash('interrupted — stopping current run');
    // Deliberately does NOT wait for the turn_cancelled ack. That ack has to
    // take send_lock, which the streaming turn itself holds, so it can land
    // seconds later -- an earlier version raced it on a 1.5s timer, decided
    // the cancel had failed, and closed the socket anyway, which is the very
    // thing cancel_turn exists to avoid. What matters is whether the turn
    // actually stopped, so check that instead and keep the socket drop as a
    // genuine last resort.
    setTimeout(() => {
      if (busyTexts() && ws && ws.readyState === 1) {
        try { ws.close(); } catch {}
      }
      stopping = false;
      syncStopButton();
    }, 4000);
    syncStopButton();
  }

  function setStatusFlash(msg) {
    const s = $('#chat-status');
    if (!s) return;
    const old = s.textContent;
    s.textContent = msg;
    setTimeout(() => { if (s.textContent === msg) s.textContent = old; }, 2500);
  }

  // The queue render/drain that lived here is gone with the interception
  // that fed it (see the keydown and click handlers below). Keep the timer:
  // the Stop button's enabled state still has to track the running turn.
  // 200ms, not the old 700ms: this is now the timer's only job and it is
  // three property writes, while at 700ms a Stop pressed just after a turn
  // started hit a still-disabled button and did nothing -- indistinguishable
  // to the user from the broken Stop this release fixes.
  setInterval(syncStopButton, 200);

  // ------------------------------------------------------- stop button
  function syncStopButton() {
    const btn = document.getElementById('xe-stop-btn');
    if (!btn) return;
    const busy = busyTexts();
    btn.disabled = !busy;
    btn.textContent = stopping ? 'Stopping…' : '⏹ Stop';
    btn.title = busy ? 'Interrupt the running agent turn' : 'No run in progress';
  }

  function ensureChatWidgets() {
    const form = $('#chat-form');
    if (!form) return;

    // 2. Plan permission mode option -- REMOVED. "Plan" moved from
    // chat-agent-permission-mode to being its own top-level value on the
    // unified #chat-mode select (see chatPanel.js), alongside Chat/Agent, so
    // it's no longer a sub-level of Agent mode's permission dropdown. This
    // used to re-inject a 'plan' <option> here because that was once the
    // only place Plan mode lived; re-adding it now would resurrect a
    // redundant, no-longer-wired second "Plan" entry.

    // 3. Stop button next to Send
    if (!document.getElementById('xe-stop-btn')) {
      const send = [...form.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Send');
      if (send) {
        const btn = document.createElement('button');
        btn.id = 'xe-stop-btn';
        btn.className = 'xe-stop-btn';
        btn.type = 'button';
        btn.onclick = stopRun;
        send.parentNode.insertBefore(btn, send);
      }
    }
    syncStopButton();
  }

  // -------------------------------------------------- slash popup
  let slashState = null; // { items, activeIndex, el }

  function closeSlash() {
    if (slashState && slashState.el) slashState.el.remove();
    slashState = null;
  }

  // Custom project commands (.catalase/commands/*.md) are real and fully
  // functional server-side (main.py's /commands + $ARGUMENTS expansion,
  // verified live) but were entirely invisible in this popup -- it only
  // ever filtered the hardcoded built-in SLASH_COMMANDS list, so a user
  // could not discover a custom command without already knowing its exact
  // name. Found via a real end-to-end custom-command test (2026-09-11).
  let customCmdCache = null;
  let customCmdCacheAt = 0;
  const CUSTOM_CMD_CACHE_TTL = 15000;
  async function loadCustomCommands() {
    const root = window.__catalaseFileTree && window.__catalaseFileTree.getWorkspaceRoot && window.__catalaseFileTree.getWorkspaceRoot();
    // REAL BUG FOUND & FIXED (2026-09-18): with no workspace folder open,
    // this branch set customCmdCache to [] but never updated
    // customCmdCacheAt, leaving it stuck at 0. renderSlash()'s own cache
    // check ("Date.now() - customCmdCacheAt >= CUSTOM_CMD_CACHE_TTL") was
    // therefore permanently true, so EVERY call to renderSlash() (i.e.
    // every keystroke while typing a matching slash command, like "/model"
    // or "/remember") re-triggered this function, which resolved near-
    // instantly and called renderSlash() again in its own .then() --
    // a genuine infinite microtask loop that pegged the renderer's main
    // thread and froze the whole app. Confirmed live via a getBoundingClientRect
    // call trace: thousands of calls per second, never terminating, with no
    // folder open. Fixing the cache timestamp here (so the TTL check
    // actually holds) closes the loop at its source.
    if (!root) { customCmdCache = []; customCmdCacheAt = Date.now(); return; }
    if (customCmdCache && Date.now() - customCmdCacheAt < CUSTOM_CMD_CACHE_TTL) return;
    try {
      const res = await fetch(`http://127.0.0.1:7432/commands?root=${encodeURIComponent(root)}`);
      const data = await res.json();
      customCmdCache = (data.commands || []).map((c) => ({ cmd: '/' + c.name, desc: c.description || '(custom command)' }));
      customCmdCacheAt = Date.now();
    } catch { customCmdCache = customCmdCache || []; }
  }

  function renderSlash(filter) {
    const input = $('#chat-input');
    if (!input) return;
    if (customCmdCache === null || Date.now() - customCmdCacheAt >= CUSTOM_CMD_CACHE_TTL) {
      // First call (or stale cache): kick off the fetch and re-render once
      // it lands, using whatever the input's CURRENT value is at that
      // point (not the filter captured in this closure, which may be
      // stale by the time the fetch resolves) -- but still render
      // synchronously below with built-ins only so typing never blocks on
      // a network round trip.
      loadCustomCommands().then(() => {
        if (!slashState) return; // popup was closed before the fetch landed
        renderSlash(input.value);
      });
    }
    const allCommands = SLASH_COMMANDS.concat(customCmdCache || []);
    const items = allCommands.filter((c) => c.cmd.startsWith(filter));
    if (!filter || !items.length) { closeSlash(); return; }
    let el = slashState && slashState.el;
    if (!el) {
      el = document.createElement('div');
      el.className = 'xe-slash-popup';
      el.addEventListener('mousedown', (e) => {
        if (!e.target) return;
        const it = e.target.closest('.xe-slash-item');
        if (it) acceptSlash(items[parseInt(it.dataset.i, 10)].cmd);
      });
      document.body.appendChild(el);
      slashState = { el, activeIndex: 0 };
    }
    slashState.items = items;
    slashState.activeIndex = Math.min(slashState.activeIndex || 0, items.length - 1);
    // Escaped: custom command names/descriptions can come from the open
    // repo's own command files.
    const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    el.innerHTML = items.map((c, i) =>
      `<div class="xe-slash-item${i === slashState.activeIndex ? ' active' : ''}" data-i="${i}">` +
      `<span class="xe-cmd">${esc(c.cmd)}</span><span class="xe-desc">${esc(c.desc)}</span></div>`).join('');
    repositionSlashPopup();
  }

  // Extracted so it can be called independently of renderSlash()'s
  // render-and-filter logic, from window resize / container resize / panel-
  // reorder listeners below -- previously position was computed once, here,
  // and never recomputed if the layout changed afterward without the user
  // typing another keystroke. Live-confirmed via Playwright: resizing the
  // real app's window while this popup was open left it frozen at its old
  // coordinates while the input moved, opening a ~375px gap.
  function repositionSlashPopup() {
    if (!slashState || !slashState.el) return; // only reposition while actually open
    const input = $('#chat-input');
    if (!input) return;
    const r = input.getBoundingClientRect();
    slashState.el.style.left = Math.round(r.left) + 'px';
    slashState.el.style.top = Math.round(r.top - slashState.el.offsetHeight - 6) + 'px';
  }

  function acceptSlash(cmd) {
    const input = $('#chat-input');
    closeSlash();
    if (!input) return;
    if (SPECIAL[cmd]) { SPECIAL[cmd](); return; }
    // /help used to be special-cased to insert a hardcoded command list
    // directly into the input box WITHOUT sending it -- a second, stale
    // copy of the command list that could drift from (and did drift from)
    // chatPanel.js's own real /help handler, and never actually submitted
    // anything even after the user pressed Enter again. Removed: /help now
    // falls through to the same default-insertion path every other bare
    // command uses ("/help "), so pressing Enter sends it to the one real
    // handler that generates its list from what's actually implemented.
    input.value = (TEMPLATES[cmd] || cmd + ' ') ;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    const L = input.value.length;
    input.setSelectionRange && input.setSelectionRange(L, L);
  }

  // -------------------------------------------------- global listeners
  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'chat-input') {
      const v = e.target.value;
      if (v.startsWith('/') && !v.includes(' ')) renderSlash(v);
      else closeSlash();
    }
  }, true);

  document.addEventListener('keyup', (e) => {
    if (suppressNextKeyUp) { suppressNextKeyUp = false; e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation(); }
  }, true);

  document.addEventListener('keydown', (e) => {
    const input = document.activeElement;
    const isInput = input && input.id === 'chat-input';

    // slash popup keyboard nav
    if (slashState && isInput) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = slashState.items.length;
        slashState.activeIndex = (slashState.activeIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        renderSlash($('#chat-input').value);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        acceptSlash(slashState.items[slashState.activeIndex].cmd);
        suppressNextKeyUp = true;
        return;
      }
      if (e.key === 'Enter') {
        // If what's typed is already an EXACT, complete command (optionally
        // with trailing args after a space), Enter means "run it now," not
        // "autocomplete it" -- the popup staying open just because the
        // typed text still happens to be a startsWith() prefix of itself
        // must not swallow Enter forever. Found live (2026-10-01/02): this
        // branch unconditionally intercepted Enter whenever the popup was
        // open at all, including after the user had already finished
        // typing a full valid command like "/clear" -- acceptSlash() for an
        // already-exact command just re-inserts the same text into the
        // input (a no-op), so Enter visibly did nothing and the real
        // dispatch handlers in chatPanel.js (the ACTUAL /clear, /resume,
        // /config, etc. implementations) never ran at all. Only intercept
        // Enter here when the typed text is a prefix that still needs
        // completing -- otherwise let it fall through to the real submit.
        const typed = input.value;
        const exactMatch = slashState.items.some((it) => typed === it.cmd || typed.startsWith(it.cmd + ' '));
        if (!exactMatch) {
          e.preventDefault();
          e.stopImmediatePropagation();
          e.stopPropagation();
          acceptSlash(slashState.items[slashState.activeIndex].cmd);
          suppressNextKeyUp = true;
        } else {
          closeSlash();
        }
        return;
      }
      if (e.key === 'Escape') { closeSlash(); return; }
    }

    // ESC interrupts a running turn (Claude Code parity)
    if (e.key === 'Escape' && isInput && !$('#chat-input').value && busyTexts()) {
      e.preventDefault();
      stopRun();
      return;
    }

    // Enter-while-busy is chatPanel.js's to handle (it injects the text as
    // context into the running turn). This bundle used to intercept it in
    // the CAPTURE phase with preventDefault + stopPropagation and push onto
    // a second, parallel queue -- so the panel's own handler never ran. It
    // went unnoticed only because busyTexts() was broken and never returned
    // true; fixing that detection would have silently resurrected the
    // interception and killed context injection outright. One owner for one
    // keystroke.
  }, true);

  document.addEventListener('click', (e) => {
    if (!e.target) return; // target can be null if it was detached from the
                            // DOM between event capture and dispatch (an
                            // async re-render mid-click) -- this listener is
                            // always-on for the whole app's lifetime, so it
                            // is the most exposed of this app's click
                            // listeners to that race; guard before any
                            // property access on e.target.
    // Send-while-busy: same reasoning as the Enter handler above -- the
    // panel's form submit owns it, this bundle must not cancel it.
  }, true);

  // Reposition the slash popup on every layout-changing trigger this app
  // has -- each covers a distinct case the others miss: window resize
  // (including a DPI/monitor-scaling change, which also fires a real
  // 'resize' event), a splitter drag resizing the chat panel's container
  // (no window resize event at all), and a panel drag-reorder moving the
  // whole chat panel elsewhere in the layout (panelOrder.js's own
  // catalasepanelorderchange event, already a live, working hook other code
  // in this app already listens to). repositionSlashPopup() itself no-ops
  // instantly when the popup isn't open, so these listeners do negligible
  // work the rest of the time.
  window.addEventListener('resize', repositionSlashPopup);
  document.body.addEventListener('catalasepanelorderchange', repositionSlashPopup);
  (function observeChatInputContainer() {
    const container = document.getElementById('chat-form');
    if (!container) { setTimeout(observeChatInputContainer, 500); return; } // chat panel not mounted yet
    new ResizeObserver(repositionSlashPopup).observe(container);
  })();

  // -------------------------------------------------- boot
  setInterval(ensureChatWidgets, 1000);
  ensureChatWidgets();
  console.log('[catalase-extras] loaded: slash commands, plan mode, stop');
})();
