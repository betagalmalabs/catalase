// Catalase — AI Chat Panel (Phase 1).
// Connects to the ai-backend WebSocket (ws://127.0.0.1:7432), streams
// responses token-by-token, and renders them in a simple sidebar.
// file:line references (e.g. "see cost_tracker.py:24") are rendered as
// clickable links that open the file at that line — unblocked now that
// the repo map exists (packages/ai-backend/repo_map.py's symbol index
// gives real file:line locations for anything the model names).
import { createModelSelector, isCliSubscriptionModelId, findModelOptions } from './modelSelector.js';
import { createCostMeter } from './costMeter.js';
import { startActivity } from './activityLog.js';
import { fuzzyFindFiles } from './repoMapClient.js';
import {
  GLOBAL_WORKSPACE_ROOT,
  getEffectiveChatRoot,
  getChatContextMode,
  isInGlobalChatContext,
  setChatContextMode,
  onChatContextChanged,
} from './chatContext.js';

// 127.0.0.1, NOT localhost. The backend binds IPv4 only (uvicorn --host
// 127.0.0.1), but "localhost" resolves to the IPv6 ::1 first on many Windows
// setups -- so the socket connects to a port nothing is listening on. The
// failure is nasty precisely because it is silent: readyState still reports
// OPEN long enough for send() to succeed, the frame goes nowhere, no error
// event fires, and the UI sits on "connected" forever while every chat and
// agent turn is dropped. Every fetch() in this file already uses 127.0.0.1;
// this URL was the lone exception.
const WS_URL = 'ws://127.0.0.1:7432/';

// IPC-relayed WebSocket shim (1.0.22 workaround): on a machine where
// Chromium's own WebSocket implementation hangs forever at CONNECTING
// (confirmed environment bug -- reproduces against ANY local WS target,
// survives a full OS reboot, a fresh Electron profile, and a freshly
// reinstalled Electron binary; see main/wsRelay.js's header comment for
// the complete RCA), the real connection has to live in the main process
// (a real Node process, where a plain `ws` client connects instantly) and
// get relayed to the renderer over IPC instead. This class presents the
// same surface connect()'s event-handling code below already expects --
// addEventListener('open'|'close'|'error'|'message', fn), .send(string),
// .close(), .readyState, matching WebSocket's own constants -- so nothing
// below this point needs to know it isn't talking to a real browser
// WebSocket. Only chatPanel.js uses this; every other fetch()-based caller
// in the app is unaffected (fetch() was never broken, only WebSocket was).
// Shared dispatcher for relay events: exactly ONE ipcRenderer subscription
// lives for the whole window lifetime, fanning out only to LIVE shim
// instances. Found live (2026-10-11, via the TEST_TRACKER sweep batch): the
// first version of this class had every shim instance call bridge.onEvent()
// -- a fresh, never-removed ipcRenderer.on listener PER INSTANCE. With the
// backend down, chatPanel's 2s retry loop minted a new shim each attempt, so
// after a few minutes every relay broadcast fanned out to dozens of dead
// shims whose handlers shared chatPanel's closures -- the status pose was
// set many times per event in nondeterministic order, the chat input
// jittered frame-to-frame (Playwright: "element never stable"), and every
// incoming message was processed N times. A real production bug for anyone
// whose backend drops mid-session, caught by the busy-queue sweep timing
// out -- exactly the class of regression the tracker's sweeps exist to catch.
const __relayDispatcher = (() => {
  if (!window.catalase || !window.catalase.wsRelay) return null;
  const live = new Set();
  window.catalase.wsRelay.onEvent((payload) => {
    for (const shim of [...live]) shim._handleRelayEvent(payload);
  });
  return {
    add: (shim) => live.add(shim),
    remove: (shim) => live.delete(shim),
  };
})();

class IpcRelayWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(bridge) {
    this._bridge = bridge;
    this.readyState = IpcRelayWebSocket.CONNECTING;
    this._listeners = { open: [], close: [], error: [], message: [] };
    this._closed = false;
    if (__relayDispatcher) __relayDispatcher.add(this);
    bridge.connect().catch((err) => this._handleRelayEvent({ type: 'error', message: err.message }));
  }

  _handleRelayEvent(payload) {
    if (this._closed) return; // stale shim -- dispatcher no longer delivers, belt-and-braces
    if (payload.type === 'open') this.readyState = IpcRelayWebSocket.OPEN;
    else if (payload.type === 'close') this.readyState = IpcRelayWebSocket.CLOSED;
    const fns = this._listeners[payload.type];
    if (!fns) return;
    const evt = payload.type === 'message' ? { data: payload.data } : payload;
    for (const fn of fns) fn(evt);
  }

  addEventListener(type, fn) {
    if (this._listeners[type]) this._listeners[type].push(fn);
  }

  send(data) {
    this._bridge.send(data).catch((err) => this._handleRelayEvent({ type: 'error', message: err.message }));
  }

  close() {
    this.readyState = IpcRelayWebSocket.CLOSING;
    this._closed = true;
    if (__relayDispatcher) __relayDispatcher.remove(this);
    this._bridge.close().catch(() => {});
  }
}

// Agent-mode wire-protocol event types worth re-broadcasting to external
// subscribers (see AGENT_EVENT_TYPES usage in the message handler below) --
// exactly the set main.py's _handle_agent_chat docstring enumerates as its
// event stream, plus 'error' since an agent turn can fail mid-flight and a
// subscriber (e.g. an "agent is working" visualization) needs to know that
// too, not just the happy path.
const AGENT_EVENT_TYPES = new Set([
  'agent_text',
  'tool_call_proposed',
  'tool_call_result',
  'plan_proposed',
  'agent_done',
  'error',
  'round_limit_reached',
]);

// Matches "somefile.ext:123" — deliberately conservative (word-boundary
// filename + extension + colon + digits) to avoid false-positives on things
// like URLs (http://...) or ratios (16:9) in ordinary chat text.
const FILE_LINE_PATTERN = /\b([\w./-]+\.\w+):(\d+)\b/g;

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function renderWithFileLineLinks(text) {
  return escapeHtml(text).replace(FILE_LINE_PATTERN, (match, filePart, lineNum) => {
    return `<a href="#" class="chat-file-link" data-file="${filePart}" data-line="${lineNum}">${match}</a>`;
  });
}

// Session id, persisted per-workspace in localStorage (spec E2E-05:
// restore across a real app close/reopen, not just within one launch). A
// fresh crypto.randomUUID() every launch — the earlier approach here —
// meant /session/history was always queried with a session_id the server
// had never seen, so restore silently never found anything; this was a
// real bug, not just a documented scope cut. Keyed by workspace root so
// two different projects don't share (or clobber) one session's history.
function getOrCreateSessionId(workspaceRoot) {
  if (!workspaceRoot) return crypto.randomUUID(); // no workspace open — ephemeral, nothing to persist against
  const storageKey = `catalase.sessionId.${workspaceRoot}`;
  let id = localStorage.getItem(storageKey);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(storageKey, id);
  }
  return id;
}

export function createChatPanel(container, { monaco, onOpenFileLine, getWorkspaceRoot: getRealWorkspaceRoot, onRemembered, onShowPlan, getTerminalOutput, onOpenSettings, onOpenDiff, onOpenConversations, onFilesChanged } = {}) {
  // Debounced: a single agent turn can fire many tool_call_result events in
  // quick succession (multi-file project scaffolding, etc.) -- reloading the
  // Explorer tree on every single one is wasteful. 400ms coalesces a burst
  // into one reload; agent_done below also fires it unconditionally so the
  // tree is guaranteed correct by the time the turn finishes even if the
  // debounce window swallowed the last call.
  let filesChangedTimer = null;
  function scheduleFilesChanged() {
    if (!onFilesChanged) return;
    clearTimeout(filesChangedTimer);
    filesChangedTimer = setTimeout(onFilesChanged, 400);
  }
  // Chat, /remember, /clear, Resume, etc. all used to require a real folder
  // to be open -- every one of the ~12 call sites below read
  // getWorkspaceRoot() and, on null, either silently dropped the message
  // (plain chat: _handle_chat's `pmp = _get_pmp_store(root) if root else
  // None` on the backend) or showed "Open a folder first." (/remember,
  // /clear, and friends). The fallback now lives in the SHARED chat context
  // module (chatContext.js) so the Conversations panel and Agent Office
  // resolve the SAME effective root -- and so the 💬 Default-chat toggle
  // (user request: switch chat to a default/global context without closing
  // the open project) routes all three panels together, not just chat.
  const getWorkspaceRoot = () => getEffectiveChatRoot(getRealWorkspaceRoot && getRealWorkspaceRoot());
  container.innerHTML = `
    <div class="chat-panel">
      <div class="panel-title-row"><span class="panel-drag-grip" title="Drag to reorder panels">⠿</span><div class="panel-title">Chat</div></div>
      <div class="chat-toolbar" id="chat-toolbar"></div>
      <div class="chat-agent-toggle" id="chat-agent-toggle">
        <select id="chat-mode" class="chat-mode-select" title="What should Catalase do with your messages?">
          <option value="chat">💬 Chat — just answers, never touches your files</option>
          <option value="agent" selected>🛠️ Agent — can edit files and run commands</option>
          <option value="plan">📝 Plan — writes a plan first, asks before doing anything</option>
        </select>
        <select id="chat-agent-permission-mode" class="chat-agent-permission-select" title="How much should Catalase do without asking first?" hidden>
          <option value="manual">Ask before every change</option>
          <option value="auto">Ask only for risky changes</option>
          <option value="edit_automatically">Don't ask — make changes right away</option>
        </select>
        <button type="button" id="chat-mode-help-btn" class="chat-mode-help-btn" title="What do these modes mean?" aria-label="What do these modes mean?">?</button>
        <select id="chat-support-mode" title="What kind of help do you want?">
          <option value="">Ask anything</option>
          <option value="explain">Explain</option>
          <option value="refactor">Refactor</option>
          <option value="debug">Debug</option>
          <option value="tests">Generate tests</option>
          <option value="document">Document</option>
        </select>
        <select id="chat-effort-level" title="Reasoning effort (only shown for models that support it)" hidden>
          <option value="">Effort: default</option>
          <option value="low">Effort: low</option>
          <option value="medium">Effort: medium</option>
          <option value="high">Effort: high</option>
        </select>
        <label id="chat-thinking-label" class="chat-thinking-label" hidden><input type="checkbox" id="chat-thinking-enabled" /> Think</label>
        <button type="button" id="chat-focus-btn" class="chat-focus-btn" title="Focus view — hide tool-call cards" aria-pressed="false">⊙ Focus</button>
      </div>
      <div id="chat-cost-meter"></div>
      <div class="chat-session-restore-banner" id="chat-session-restore-banner" hidden>
        <span id="chat-session-restore-text"></span>
        <button type="button" id="chat-session-restore-resume-btn">Resume session</button>
        <button type="button" id="chat-session-restore-dismiss-btn">Dismiss</button>
      </div>
      <div class="chat-messages" id="chat-messages"></div>
      <div class="chat-mention-popover" id="chat-mention-popover" hidden></div>
      <div class="chat-attachments" id="chat-attachments" hidden></div>
      <form class="chat-input-form" id="chat-form">
        <div class="chat-input-grip chat-input-grip-top" id="chat-input-grip" role="separator" aria-orientation="horizontal" aria-label="Resize message box (drag, or use Up/Down arrow keys; double-click to reset)" tabindex="0" title="Drag to resize. Double-click to reset."></div>
        <div class="chat-input-grip chat-input-grip-corner chat-input-grip-corner-left" data-chat-input-grip aria-hidden="true"></div>
        <div class="chat-input-grip chat-input-grip-corner chat-input-grip-corner-right" data-chat-input-grip aria-hidden="true"></div>
        <input type="file" id="chat-image-input" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden />
        <button type="button" id="chat-attach-btn" title="Attach image" aria-label="Attach image"><span class="btn-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg></span></button>
        <textarea id="chat-input" placeholder="Ask Catalase… (Shift+Enter for a new line, @ to reference a file)" rows="1"></textarea>
        <button type="submit" class="btn-primary" id="chat-send-btn">Send</button>
      </form>
      <div class="chat-status" id="chat-status"><span class="chat-status-icon" id="chat-status-icon" aria-hidden="true">🔌</span><span class="chat-status-text" id="chat-status-text">Plugging in…</span><span class="chat-token-usage" id="chat-token-usage" hidden></span></div>
    </div>
  `;

  const toolbarEl = container.querySelector('#chat-toolbar');
  const chatModeEl = container.querySelector('#chat-mode');
  const agentPermissionModeEl = container.querySelector('#chat-agent-permission-mode');
  const chatModeHelpBtn = container.querySelector('#chat-mode-help-btn');
  const supportModeEl = container.querySelector('#chat-support-mode');
  const effortLevelEl = container.querySelector('#chat-effort-level');
  const thinkingEnabledEl = container.querySelector('#chat-thinking-enabled');
  const costMeterEl = container.querySelector('#chat-cost-meter');
  const messagesEl = container.querySelector('#chat-messages');
  const statusIconEl = container.querySelector('#chat-status-icon');
  const statusTextEl = container.querySelector('#chat-status-text');
  const formEl = container.querySelector('#chat-form');
  const inputEl = container.querySelector('#chat-input');
  const mentionPopoverEl = container.querySelector('#chat-mention-popover');
  const attachmentsEl = container.querySelector('#chat-attachments');
  const imageInputEl = container.querySelector('#chat-image-input');
  const attachBtnEl = container.querySelector('#chat-attach-btn');
  const tokenUsageEl = container.querySelector('#chat-token-usage');
  const thinkingLabelEl = container.querySelector('#chat-thinking-label');
  const focusBtnEl = container.querySelector('#chat-focus-btn');
  const sessionRestoreBannerEl = container.querySelector('#chat-session-restore-banner');
  const sessionRestoreTextEl = container.querySelector('#chat-session-restore-text');
  const sessionRestoreResumeBtn = container.querySelector('#chat-session-restore-resume-btn');
  const sessionRestoreDismissBtn = container.querySelector('#chat-session-restore-dismiss-btn');

  // Unified Chat/Agent/Plan mode select (replaces a separate "Agent mode"
  // checkbox + a 4-option permission dropdown that bundled "ask before every
  // action" and "propose then execute" into one list). Found via UX research
  // across Claude Code, Cursor, and GitHub Copilot: all three converged on a
  // single Ask/Agent/Plan-style selector rather than two orthogonal
  // controls -- splitting "can it act" from "how much does it ask first"
  // into two separate widgets is itself what a non-technical user reported
  // finding confusing, not just missing tooltips on the old layout.
  // chat-agent-permission-mode's "plan" option was removed from this select
  // (that choice is now the primary dropdown's own "plan" value) -- its two
  // remaining values (manual/auto) plus a new third value
  // (edit_automatically) now live in a secondary select that only appears
  // once "agent" is chosen, so a Chat-only user never even sees it.
  function syncPermissionVisibility() {
    agentPermissionModeEl.hidden = chatModeEl.value !== 'agent';
  }
  // Live permission switching (2026-10-29, user-reported: flipping any of
  // these dropdowns mid-task was purely cosmetic until the next message --
  // an in-flight agent task kept executing under the OLD mode, so "Ask
  // only for risky changes" -> "Don't ask" didn't stop the per-call
  // prompts, and neither direction of the switch reached the backend at
  // all). Pushed to the backend the moment the selection changes; its
  // agent loop re-reads the override before EVERY tool call, so the next
  // call of a running task already honors it. Deliberately fire-and-forget:
  // the dropdown itself is the confirmation, and an unreachable socket
  // just means the next turn-start permission_mode carries the same value
  // anyway. Plan is not pushed -- it's a per-message choice, not a gating
  // mode an in-flight task can be switched into (backend rejects it).
  function pushLivePermissionMode() {
    const mode = resolvePermissionMode();
    if (mode === 'plan') return;
    if (!ws || ws.readyState !== IpcRelayWebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'set_permission_mode', session_id: currentSessionId, mode }));
  }
  // Disable the image-attach button in Agent / Plan mode: the agent path
  // has no multimodal wire support yet, so accepting an image only to drop
  // it silently at submit time is worse UX than refusing it upfront.
  function syncAttachButton() {
    const blocked = isAgentModeSelected();
    attachBtnEl.disabled = blocked;
    attachBtnEl.title = blocked
      ? 'Image attachments are not supported in Agent or Plan mode — switch to Chat mode to send images'
      : 'Attach image';
  }

  chatModeEl.addEventListener('change', () => {
    syncPermissionVisibility();
    syncAttachButton();
    maybeShowModeExplainer(chatModeEl.value);
    pushLivePermissionMode();
  });
  agentPermissionModeEl.addEventListener('change', pushLivePermissionMode);
  syncPermissionVisibility();
  syncAttachButton();

  // F4: Focus view — hide tool-call cards so the transcript reads as clean
  // prose (same as Claude Code VS Code's Ctrl+Option+F "Focus view").
  const FOCUS_STORAGE_KEY = 'catalase-chat-focus-mode';
  function syncFocusState() {
    const active = sessionStorage.getItem(FOCUS_STORAGE_KEY) === '1';
    messagesEl.classList.toggle('chat-focus-mode', active);
    focusBtnEl.setAttribute('aria-pressed', String(active));
    focusBtnEl.classList.toggle('chat-focus-btn-active', active);
  }
  focusBtnEl.addEventListener('click', () => {
    const current = sessionStorage.getItem(FOCUS_STORAGE_KEY) === '1';
    sessionStorage.setItem(FOCUS_STORAGE_KEY, current ? '0' : '1');
    syncFocusState();
  });
  syncFocusState();

  // Derives the wire-protocol values the rest of this file already expects
  // (isAgentModeSelected() replaces the old agentCheckboxEl.checked read;
  // resolvePermissionMode() replaces the old agentPermissionModeEl.value
  // read) from the new unified control, so every downstream call site keeps
  // working against the same two concepts without needing to know the UI
  // merged them into one dropdown.
  function isAgentModeSelected() {
    return chatModeEl.value === 'agent' || chatModeEl.value === 'plan';
  }
  function resolvePermissionMode() {
    return chatModeEl.value === 'plan' ? 'plan' : agentPermissionModeEl.value;
  }

  // One-time explainer: the first time a user picks "agent" or "plan" (the
  // moment the concept first becomes relevant -- not at launch, before they
  // have any context to care), show a short dismissible callout rather than
  // a blocking modal. Same localStorage-gated, dismissible-banner pattern
  // already used by the session-restore banner above, so this reuses a
  // proven low-risk UI pattern instead of inventing a new one.
  const MODE_EXPLAINER_SEEN_KEY = 'catalase.chatModeExplainerSeen';
  function maybeShowModeExplainer(mode) {
    if (mode === 'chat') return; // the concept that needs explaining is "it can act," not "it answers"
    if (localStorage.getItem(MODE_EXPLAINER_SEEN_KEY)) return;
    localStorage.setItem(MODE_EXPLAINER_SEEN_KEY, '1');
    showModeExplainerBanner(
      mode === 'plan'
        ? "Plan mode: Catalase will read your code and write up a plan first — it won't change anything until you approve it."
        : "Agent mode: Catalase can edit files and run terminal commands for you. The second dropdown controls how often it asks before doing something."
    );
  }
  function showModeExplainerBanner(message) {
    const banner = document.createElement('div');
    banner.className = 'chat-mode-explainer-banner';
    banner.innerHTML = `<span></span><button type="button" aria-label="Dismiss">Got it</button>`;
    banner.querySelector('span').textContent = message;
    banner.querySelector('button').addEventListener('click', () => banner.remove());
    container.querySelector('.chat-panel').insertBefore(banner, container.querySelector('.chat-agent-toggle').nextSibling);
  }

  // Persistent "?" glossary -- for a user who dismissed the one-time
  // explainer above and wants the plain-language definitions back later.
  // Three short definitions, no jargon, matching the research finding that
  // non-technical users conflate "Agent"/"AI"/"chatbot" when tools lean on
  // the term alone without ever defining it in context.
  chatModeHelpBtn.addEventListener('click', () => {
    const existing = container.querySelector('.chat-mode-glossary-popover');
    if (existing) { existing.remove(); return; }
    const popover = document.createElement('div');
    popover.className = 'chat-mode-glossary-popover';
    popover.innerHTML = `
      <div class="chat-mode-glossary-row"><strong>💬 Chat</strong> — Ask questions, get answers. Nothing on your computer changes.</div>
      <div class="chat-mode-glossary-row"><strong>🛠️ Agent</strong> — Catalase can make changes for you: edit files, run commands. The second dropdown controls how much it does without asking first.</div>
      <div class="chat-mode-glossary-row"><strong>📝 Plan</strong> — Catalase writes up what it would do first. Nothing happens until you review and approve the plan.</div>
    `;
    chatModeHelpBtn.parentElement.appendChild(popover);
    const closeOnOutsideClick = (e) => {
      if (!popover.contains(e.target) && e.target !== chatModeHelpBtn) {
        popover.remove();
        document.removeEventListener('click', closeOnOutsideClick);
      }
    };
    setTimeout(() => document.addEventListener('click', closeOnOutsideClick), 0);
  });

  // Chat image attachment (parity with the Claude Code VS Code extension,
  // which has always had this — Catalase never did). Held as data: URLs in
  // renderer memory only until Send; nothing touches disk or IPC beyond the
  // one outgoing WebSocket message.
  const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024; // 8MB/image — generous for a screenshot, cheap enough to base64-inline into one WS frame
  const MAX_ATTACHMENTS = 4;
  let pendingAttachments = []; // [{ name, dataUrl }]

  function renderAttachments() {
    if (!pendingAttachments.length) {
      attachmentsEl.hidden = true;
      attachmentsEl.innerHTML = '';
      return;
    }
    attachmentsEl.hidden = false;
    attachmentsEl.innerHTML = pendingAttachments
      .map(
        (att, i) => `
        <span class="chat-attachment-chip" data-index="${i}">
          <img class="chat-attachment-thumb" src="${att.dataUrl}" alt="${escapeHtml(att.name)}" />
          <span class="chat-attachment-name">${escapeHtml(att.name)}</span>
          <button type="button" class="chat-attachment-remove" data-index="${i}" title="Remove">×</button>
        </span>`
      )
      .join('');
  }

  attachmentsEl.addEventListener('click', (event) => {
    const btn = event.target.closest('.chat-attachment-remove');
    if (!btn) return;
    const index = Number(btn.dataset.index);
    pendingAttachments.splice(index, 1);
    renderAttachments();
  });

  attachBtnEl.addEventListener('click', () => imageInputEl.click());

  async function addAttachmentFiles(files) {
    // Agent / Plan mode has no multimodal path — block at the point of adding
    // so the user gets immediate feedback rather than a post-submit error after
    // their attachment chip has already shown.
    if (isAgentModeSelected()) {
      appendAssistantDelta('\n[attach] Image attachments are not supported in Agent or Plan mode. Switch to Chat mode to send images.');
      return;
    }
    for (const file of files) {
      if (!file.type || !file.type.startsWith('image/')) continue; // drag-and-drop can carry non-image files; only images are a supported attachment
      if (pendingAttachments.length >= MAX_ATTACHMENTS) {
        appendAssistantDelta(`\n[attach] Up to ${MAX_ATTACHMENTS} images per message — "${file.name}" was skipped.`);
        break;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        appendAssistantDelta(`\n[attach] "${file.name}" is over ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB and was skipped.`);
        continue;
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      pendingAttachments.push({ name: file.name, dataUrl });
    }
    renderAttachments();
  }

  // Drag-and-drop attachment (Claude Code VS Code extension parity gap:
  // "hold Shift while dragging files into the prompt box"). Scoped to the
  // input form rather than the whole chat panel, so dragging a file over
  // the message transcript (which has its own click handling for file:line
  // links) doesn't get mistaken for a drop target.
  formEl.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    formEl.classList.add('chat-input-form-dragover');
  });
  formEl.addEventListener('dragleave', () => {
    formEl.classList.remove('chat-input-form-dragover');
  });
  formEl.addEventListener('drop', async (event) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    formEl.classList.remove('chat-input-form-dragover');
    await addAttachmentFiles(Array.from(event.dataTransfer.files));
  });

  imageInputEl.addEventListener('change', async () => {
    const files = Array.from(imageInputEl.files || []);
    imageInputEl.value = ''; // allow re-selecting the same file later
    await addAttachmentFiles(files);
  });

  // Paste-to-attach (Claude Code VS Code extension parity gap: pasting a
  // screenshot straight from the clipboard, e.g. after a Snipping Tool /
  // Win+Shift+S capture, the same way Claude Code's own chat input does —
  // no Save-as-file detour through Explorer first). Scoped to the chat
  // input specifically: a paste anywhere else in the app (the Monaco
  // editor, a text field in Settings) must keep pasting plain text, not
  // have images silently intercepted here. clipboardData.files covers a
  // real OS-clipboard image (what a screenshot tool puts there); pasted
  // rich HTML containing an <img> src has no File object at all and is
  // deliberately not handled — same one-thing-at-a-time scope as the drop
  // handler above, which only looks at File objects too.
  inputEl.addEventListener('paste', async (event) => {
    const files = Array.from(event.clipboardData?.files || []).filter((f) => f.type.startsWith('image/'));
    if (!files.length) return; // no image on the clipboard -- let the browser's default text paste proceed
    event.preventDefault();
    await addAttachmentFiles(files);
  });

  // Effort-level picker (Claude Code VS Code extension parity gap): only a
  // few models understand a reasoning-effort knob at all, so the row stays
  // hidden until a capable model is actually selected, rather than showing
  // a control that would silently do nothing for most models. Fetched once
  // from the backend (litellm_adapter.py's own capability list) instead of
  // duplicating that list here, so the two can't drift apart.
  let effortCapablePrefixes = [];
  // Claude extended thinking: same "hide the control entirely rather than
  // let a click silently no-op or 400" reasoning as effort above. Kept in
  // the same /effort-levels response (not a second endpoint) to avoid a
  // second round-trip for a second small capability list.
  let thinkingCapablePrefixes = [];
  fetch('http://127.0.0.1:7432/effort-levels')
    .then((r) => r.json())
    .then((d) => {
      effortCapablePrefixes = d.capable_model_prefixes || [];
      thinkingCapablePrefixes = d.thinking_capable_prefixes || [];
      updateEffortPickerVisibility();
      updateThinkingToggleVisibility();
    })
    .catch(() => {});

  function updateEffortPickerVisibility() {
    const capable = effortCapablePrefixes.some((prefix) => selectedModel.id.startsWith(prefix));
    effortLevelEl.hidden = !capable;
    if (!capable) effortLevelEl.value = '';
  }

  function updateThinkingToggleVisibility() {
    const capable = thinkingCapablePrefixes.some((prefix) => selectedModel.id.startsWith(prefix));
    thinkingLabelEl.hidden = !capable;
    if (!capable) thinkingEnabledEl.checked = false;
  }

  let selectedModel = { id: 'qwen2.5-coder:1.5b', provider: null };
  const modelSelector = createModelSelector(toolbarEl, {
    onChange: (model) => {
      selectedModel = model;
      updateEffortPickerVisibility();
      updateThinkingToggleVisibility();
    },
  });

  // ---- 💬 Default-chat context toggle (user request, 1.0.22) --------------
  // A pill in the toolbar showing which context chat is talking in. With a
  // project open it toggles chat between the project's own conversations
  // and the app-wide default context (Explorer/git panels are untouched).
  // With no folder open, "Default" is the only context, so the pill renders
  // muted and inert rather than offering a toggle that does nothing.
  const contextBtn = document.createElement('button');
  contextBtn.type = 'button';
  contextBtn.className = 'chat-context-toggle';
  contextBtn.title = 'Switch chat between your open project and the default (app-wide) conversation';
  toolbarEl.appendChild(contextBtn);

  function syncContextButton() {
    const hasProject = Boolean(getRealWorkspaceRoot && getRealWorkspaceRoot());
    // The DISPLAYED state must reflect the EFFECTIVE root, not the raw
    // stored mode -- with no folder open, getEffectiveChatRoot() always
    // resolves to the global sentinel regardless of what mode was last
    // persisted (a user can toggle to 'project' with no folder open; it's
    // a no-op root-wise, since there's no project to route to). Showing
    // "Project chat" in that state would be a lie the button tells about
    // where messages are actually going.
    const globalInEffect = !hasProject || isInGlobalChatContext();
    if (globalInEffect) {
      contextBtn.textContent = '💬 Default chat';
      contextBtn.classList.add('chat-context-global');
      contextBtn.disabled = !hasProject; // nothing to toggle TO without a project open
      contextBtn.title = hasProject
        ? 'Chat is in the default context (your open folder is untouched). Click to switch back to this project\'s conversations.'
        : 'Chat is in the default context (no folder is open)';
      if (!hasProject) contextBtn.classList.add('chat-context-forced');
      else contextBtn.classList.remove('chat-context-forced');
    } else {
      contextBtn.textContent = '📁 Project chat';
      contextBtn.classList.remove('chat-context-global');
      contextBtn.classList.remove('chat-context-forced');
      contextBtn.disabled = false;
      contextBtn.title = 'Chat is using this project\'s conversations. Click to switch to the default (app-wide) chat.';
    }
  }

  // Switching context = switching which conversation store chat reads and
  // writes. applyChatContext() re-derives the effective root, re-keys the
  // active session id, and restores that context's latest conversation.
  async function applyChatContext() {
    syncContextButton();
    const effRoot = getWorkspaceRoot();
    currentSessionId = getOrCreateSessionId(effRoot);
    window.__catalaseSessionId = currentSessionId;
    messagesEl.innerHTML = '';
    currentAssistantBubble = null;
    sessionRestoreBannerEl.hidden = true;
    await restoreHistory(null); // null = resolve root via the shared context (getWorkspaceRoot)
  }

  contextBtn.addEventListener('click', () => {
    if (!contextBtn.disabled) {
      setChatContextMode(isInGlobalChatContext() ? 'project' : 'global');
      // mode change is applied by the onChatContextChanged subscription below
    }
  });

  onChatContextChanged(() => { applyChatContext(); });
  syncContextButton();

  selectedModel = modelSelector.getSelected();

  const costMeter = createCostMeter(costMeterEl);

  // Resolved to a real per-workspace id once a folder is opened (see
  // restoreHistory below); ephemeral until then, matching every other
  // workspace-scoped feature's no-folder-open posture.
  let currentSessionId = getOrCreateSessionId(null);
  window.__catalaseSessionId = currentSessionId; // test hook — kept in sync below whenever the real id changes
  // Bumped on every switchToSession call so a history fetch that resolves
  // after a later switch (rapid A->B->A clicking, network jitter) can tell
  // it's stale and skip painting -- otherwise the awaited fetch has no
  // staleness guard and a late-arriving response for an old session can
  // overwrite messagesEl after currentSessionId has already moved on.
  let sessionSwitchGeneration = 0;

  // Privacy: local-only mode (Settings > Privacy) forces every outgoing
  // request to a local Ollama model regardless of the dropdown selection —
  // enforced here at send-time (not just a UI suggestion), since the whole
  // point is "no request ever leaves this machine" while it's on.
  let localOnlyMode = false;
  const LOCAL_ONLY_FALLBACK_MODEL = 'qwen2.5-coder:1.5b';

  let ws = null;
  let reconnectAttempts = 0;
  // Mirrors main's backend readiness so the reconnect loop can tell "still
  // booting" (don't alarm the user) from "genuinely gone" (do). Starts true
  // because at renderer load the backend is, by definition, not ready yet --
  // assuming the pessimistic case here would re-introduce the very bug this
  // fixes during the first IPC round trip.
  let backendIsStarting = true;
  // The message box stays disabled until the backend is genuinely ready AND
  // this panel's socket to it is open: typing into a box whose Send can only
  // silently do nothing (submitCurrentInput returns when the socket is not
  // open) is worse than a clearly disabled one. Starts false for the same
  // reason backendIsStarting starts true.
  let backendIsReady = false;
  const COMPOSER_PLACEHOLDER = inputEl.placeholder;
  function refreshComposerEnabled() {
    const enabled = backendIsReady && !!ws && ws.readyState === IpcRelayWebSocket.OPEN;
    // `inert` blocks focus and clicks for every control in the form,
    // including ones other modules add to it later (Stop, the + menu).
    formEl.inert = !enabled;
    formEl.classList.toggle('chat-input-form-disabled', !enabled);
    formEl.setAttribute('aria-disabled', String(!enabled));
    inputEl.placeholder = enabled ? COMPOSER_PLACEHOLDER : 'Waiting for the AI backend…';
  }
  function applyBackendState({ state }) {
    backendIsStarting = state === 'starting';
    backendIsReady = state === 'ready';
    refreshComposerEnabled();
  }
  window.catalase.backend.onStateChanged(applyBackendState);
  window.catalase.backend.getState()
    .then(applyBackendState)
    .catch(() => { backendIsStarting = false; backendIsReady = true; refreshComposerEnabled(); }); // no readiness info: do not lock the user out
  refreshComposerEnabled();
  let currentAssistantBubble = null;
  let currentAssistantText = '';
  // The user bubble for whichever plain-chat turn is currently in flight —
  // it has no data-turn-id yet (the server doesn't know the turn id until
  // this request is persisted), so Rewind/Fork can't target it. The 'done'
  // handler below retroactively assigns it once the server's user_turn_id
  // arrives, instead of leaving hover actions silently unavailable until a
  // full page reload re-fetches /session/history.
  let pendingLiveTurnBubble = null;
  // Real concurrent multi-agent execution (backend Phase 1 already ships
  // session_id on every event): `currentActivity` used to be one module-
  // level global, mutated from every ws.onmessage branch regardless of
  // which session an incoming event actually belonged to. With the backend
  // now able to run several sessions' turns at once, that was a real bug
  // waiting to happen — a background session's events would silently
  // stomp whatever activity state belonged to the session currently on
  // screen. Replaced with a Map keyed by session_id; getActivity/
  // setActivity below are the only things touching it, so every one of the
  // ~15 previous `currentActivity = ...` call sites becomes a one-line
  // swap instead of a structural rewrite.
  const activityBySession = new Map(); // sessionId -> activityLog.js handle, or null
  function getActivity(sessionId) {
    return activityBySession.get(sessionId ?? '__no_session__') ?? null;
  }
  function setActivity(sessionId, activity) {
    // A null/undefined sessionId (a request sent with no session_id, e.g.
    // no workspace open) still needs a slot -- keyed under the literal
    // string so it doesn't collide with "no entry at all" (Map.get on an
    // absent key also returns undefined, which would look identical).
    activityBySession.set(sessionId ?? '__no_session__', activity);
    // Inject/Queue buttons appear only while the CURRENT session is busy.
    if ((sessionId ?? '__no_session__') === (currentSessionId ?? '__no_session__')) {
    }
  }

  // Real bug found live (user screenshot: Agent Activity sidebar showed "4
  // active" running chats in ONE session, all with the same text, while
  // Agent Office showed "no active task" despite a turn genuinely still
  // streaming): nothing previously stopped the user from submitting a new
  // message while the current session already had one in flight. Each
  // Enter press fired immediately, so activityBySession's one slot per
  // session_id (and startNarration's one shared timer, see stopNarration)
  // got silently overwritten/cleared by whichever overlapping send finished
  // first -- the backend was correctly serializing them behind its own
  // per-session_id lock the whole time (real concurrency is only ever
  // across DIFFERENT sessions), but the UI had no visible queueing to match
  // and looked like 4 simultaneously "running" turns instead of 1 running +
  // 3 waiting. Researched the pattern used by Cursor/Windsurf/Roo Code/
  // Claude Code CLI (the closest comparable products -- IDE-integrated
  // agent chat panels): the de facto standard is a non-blocking input where
  // Enter queues a message visibly and it auto-fires the moment the current
  // turn ends, with a separate hard-interrupt (this app's existing Stop
  // button, from the catalase-extras.js parity layer) for anyone who wants
  // to cut the current turn short instead of waiting. Implemented as a
  // strict FIFO per session_id -- one queued message at a time is drained,
  // never several dispatched at once, so this can never recreate the exact
  // bug it fixes.
  function isSessionBusy(sessionId) {
    return getActivity(sessionId) != null;
  }

  function injectContext(text) {
    if (!ws || ws.readyState !== IpcRelayWebSocket.OPEN) return;
    if (!currentSessionId || !text.trim()) return;
    const injectSessionId = currentSessionId;
    ws.send(JSON.stringify({ type: 'inject_context', session_id: injectSessionId, text: text.trim() }));
    // Insert a pending chip immediately; it becomes "delivered" on injection_received.
    const chip = document.createElement('div');
    chip.className = 'chat-inject-chip chat-inject-chip-pending';
    chip.dataset.injectText = text.trim();
    // The session this injection was SENT for. currentSessionId can drift
    // before the ack lands (the Project-chat toggle reassigns it via
    // applyChatContext, and getOrCreateSessionId(null) mints a fresh UUID
    // on every call when no workspace resolves), so the ack must be matched
    // against the chip's own session, never against whatever is on screen
    // when it arrives -- that mismatch left chips stuck on "sending…".
    chip.dataset.injectSession = injectSessionId || '';
    chip.innerHTML = `<span class="chat-inject-chip-icon">📌</span> <span class="chat-inject-chip-label">Context injected: <em>${escapeHtml(text.trim().slice(0, 80))}</em></span> <span class="chat-inject-chip-status">sending…</span>`;
    messagesEl.appendChild(chip);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  let lastAgentMessage = null; // { text, model, apiKeys } — needed to re-send when Plan mode's Execute is clicked

  // Agent-mode event subscribers external to this panel (agentOfficePanel.js
  // and, in future, anything else wanting a live view of agent activity
  // without its own WebSocket connection). See onAgentEvent in the returned
  // handle and the AGENT_EVENT_TYPES broadcast in the message listener.
  const agentEventListeners = new Set();

  // Separate from agentEventListeners above: onAgentEvent only fires for
  // Agent-mode turns (tool calls, plans, etc.), but the status pose
  // (setStatusPose below) changes for EVERY chat turn, agent-mode or not --
  // including plain-chat narration poses like 'narr-still' ("Still on the
  // case..."). Real bug found via user screenshot: Agent Office showed
  // Julia idle in a relax room while the main chat status line clearly
  // showed a long-running turn in progress, because Agent Office only
  // listened to agentEventListeners and a plain (non-agent-mode) chat turn
  // never emits any of those event types. statusPoseListeners fixes that by
  // giving Agent Office visibility into the pose that's actually always
  // correct, regardless of which kind of turn is running.
  const statusPoseListeners = new Set();

  // Sessions/checkpoints (multi-session browser, rewind/fork) need simple
  // one-shot request/response round trips over the same WS connection the
  // streaming chat protocol already uses, rather than opening a second
  // connection just for this. The streaming protocol has no correlation id
  // of its own (a "done" always means "the most recent chat/agent_chat
  // finished"), but these new message types are each a single
  // request-then-one-response pair, so correlating purely by expected
  // response `type` is sufficient — nothing else produces these types.
  const pendingWsRequests = new Map(); // responseType -> {resolve, reject}

  function sendWsRequest(requestPayload, responseType) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== IpcRelayWebSocket.OPEN) {
        reject(new Error('Not connected to the ai-backend.'));
        return;
      }
      pendingWsRequests.set(responseType, { resolve, reject });
      ws.send(JSON.stringify(requestPayload));
    });
  }

  // Support modes (spec Phase 1, "AI Chat Panel"): canned framing so a user
  // doesn't have to re-type "explain this like I'm reviewing it" every time.
  // Applied as a prefix to the user's own text rather than replacing it —
  // the mode shapes the request, it does not become the request, so an
  // empty box with a mode selected is still a no-op.
  const SUPPORT_MODE_TEMPLATES = {
    explain: 'Explain the following code: what it does, why it is written this way, and anything surprising about it. Reference specific lines as filename.ext:NNN.',
    refactor: 'Suggest a refactor of the following code. Preserve behaviour exactly, explain what each change buys, and call out anything you are unsure is safe to change.',
    debug: 'Help me debug the following. Identify the most likely cause first, say what evidence points to it, and give the smallest change that would confirm or rule it out.',
    tests: 'Write tests for the following code. Cover the realistic failure cases, not just the happy path, and name each test after the behaviour it pins down.',
    document: 'Write documentation for the following code. Explain what it is for and why it exists, not a line-by-line restatement of what the code already says.',
  };

  function applySupportMode(text) {
    const mode = supportModeEl?.value;
    if (!mode || !SUPPORT_MODE_TEMPLATES[mode]) return text;
    return `${SUPPORT_MODE_TEMPLATES[mode]}

${text}`;
  }

  // Retro-character status icons (2026-09-18, real user request: replace
  // plain status text with small themed animations so the app feels more
  // interactive). One source-of-truth table: every distinct app state gets
  // an {emoji, label, anim} pose, reusing the exact emoji-glyph +
  // CSS-class-swap technique agentOfficePanel.js already established for
  // its own animated character (no image/gif assets anywhere in this app).
  // extraText carries every piece of REAL information that used to be
  // baked into the old plain-text status strings (elapsed seconds, the
  // done cost/model summary, the tool name being approved) -- only the
  // fixed label wording became theme-driven, no information was dropped.
  const STATUS_POSES = {
    connecting: { emoji: '🔌', label: 'Plugging in…', anim: 'flicker' },
    connected: { emoji: '✅', label: 'Connected', anim: 'none' },
    disconnected: { emoji: '🔌⚡', label: 'Connection dropped — retrying…', anim: 'flicker' },
    stalled: { emoji: '🪫', label: "Backend's gone quiet — try restarting Catalase", anim: 'shake' },
    // Shown instead of 'stalled' while the main process reports the backend
    // is still legitimately starting -- see the reconnect handler below.
    'backend-starting': { emoji: '⏳', label: 'Starting the AI backend…', anim: 'flicker' },
    'conn-error': { emoji: '⚠️🔌', label: 'Connection trouble', anim: 'shake' },
    done: { emoji: '🏁', label: 'Done', anim: 'none' },
    plan: { emoji: '📋', label: "Plan's on the board — review and click Execute plan", anim: 'none' },
    rewinding: { emoji: '⏪', label: 'Rewinding…', anim: 'pulse' },
    forking: { emoji: '🍴', label: 'Forking…', anim: 'pulse' },
    'agent-working': { emoji: '👨‍🍳', label: 'Chef is cooking…', anim: 'pulse' },
    'side-question': { emoji: '🕵️‍♂️', label: "Detective's fielding a side question…", anim: 'pulse' },
    'narr-analyze': { emoji: '🕵️', label: "Detective's on the case…", anim: 'pulse' },
    'narr-gather': { emoji: '🔍', label: 'Digging up clues…', anim: 'pulse' },
    'narr-think': { emoji: '🤔', label: 'Piecing it together…', anim: 'pulse' },
    'narr-compose': { emoji: '📝', label: 'Writing up the report…', anim: 'pulse' },
    'narr-still': { emoji: '⏳', label: 'Still on the case…', anim: 'pulse' },
    'waiting-write': { emoji: '✋📝', label: 'Need your OK — writing', anim: 'bounce' },
    'waiting-read': { emoji: '✋📖', label: 'Need your OK — reading', anim: 'bounce' },
    'waiting-terminal': { emoji: '✋💻', label: 'Need your OK — running a command', anim: 'bounce' },
    'waiting-generic': { emoji: '✋', label: 'Need your OK', anim: 'bounce' },
  };

  // The 5-beat narration cycle (was NARRATION_PHRASES) -- same detective
  // theme as 'narr-analyze' etc. above, one distinct icon per beat instead
  // of repeating a single "thinking" glyph for the whole cycle.
  const NARRATION_POSES = ['narr-analyze', 'narr-gather', 'narr-think', 'narr-compose', 'narr-still'];

  // Mirrors agentOfficePanel.js's own poseForTool() so the same tool-name
  // heuristic picks the same "kind of action" icon in both places.
  function waitPoseForTool(toolName) {
    if (toolName === 'write_file' || toolName.startsWith('mcp__')) return 'waiting-write';
    if (toolName === 'read_file' || toolName === 'list_directory') return 'waiting-read';
    if (toolName === 'run_shell_command') return 'waiting-terminal';
    return 'waiting-generic';
  }

  // Real concurrent multi-agent execution: `sessionId` is a new optional
  // third param (Phase 2.3) so subscribers (agentOfficePanel.js, in
  // Phase 3) can tell which session a pose change belongs to instead of
  // assuming a singleton. Defaults to `currentSessionId` -- every existing
  // call site (~20 of them) already only ever fires for whichever session
  // is on screen right now (guarded by `isCurrentlyDisplayed` in
  // ws.onmessage above), so they don't need updating individually; only a
  // future call site driving a background session's pose would need to
  // pass an explicit sessionId.
  function setStatusPose(poseKey, extraText = '', sessionId = currentSessionId) {
    const pose = STATUS_POSES[poseKey] || STATUS_POSES.connected;
    statusIconEl.textContent = pose.emoji;
    statusIconEl.className = `chat-status-icon chat-status-anim-${pose.anim}`;
    statusTextEl.textContent = extraText ? `${pose.label} — ${extraText}` : pose.label;
    for (const fn of statusPoseListeners) fn(poseKey, sessionId);
  }

  // Test-only hook: several poses (connection failures, plan-ready, rewind,
  // fork) are slow or flaky to reach through a real end-to-end flow in a
  // Playwright sweep. Exposes the exact setStatusPose() the app itself
  // calls, not a mock, so sweeps can deterministically verify all 9 sprite
  // characters render without needing to fabricate each backend condition.
  window.__catalaseSetStatusPoseForTest = setStatusPose;

  // Screen reader support (Claude Code VS Code extension parity gap):
  // announces a real state change (reply complete, permission request,
  // error) via the visually-hidden #sr-status-announcer live region in
  // index.html. Deliberately NOT wired into setStatusPose() itself --
  // that's called on every 2s narration tick while a request is in flight,
  // and a live region re-announcing "Detective's on the case… 4s",
  // "…6s", ... would be exactly the noisy-progress-spinner-as-text failure
  // mode screen reader users already avoid narration for. Only called at
  // discrete completion/error/request points below, matching what Claude
  // Code's own screen-reader mode actually announces. The visible status
  // icon itself is aria-hidden -- every pose's label text stands alone
  // with full meaning for anyone who can't see it (e.g. "Need your OK —
  // writing", never relying on the emoji alone).
  const srAnnouncerEl = document.getElementById('sr-status-announcer');
  function announceForScreenReader(text) {
    if (!srAnnouncerEl) return;
    srAnnouncerEl.textContent = text;
  }

  // Rotating progress narration. A single frozen "waiting for response…"
  // leaves the user unable to tell a slow local model from a hung request —
  // especially on CPU-only machines where a first token can take seconds
  // (see the hardware-latency caveat: 500ms–3s CPU, up to minutes for
  // AirLLM). Cycling poses plus an elapsed counter makes "still working"
  // legible without inventing fake progress percentages we can't measure.
  let narrationTimer = null;
  let narrationStartedAt = 0;

  function startNarration(poseOverride = null) {
    stopNarration();
    narrationStartedAt = Date.now();
    let tick = 0;
    const render = () => {
      const elapsed = Math.round((Date.now() - narrationStartedAt) / 1000);
      // Hold on the last beat rather than looping back to "Analyzing" —
      // re-claiming an early stage after 30s reads as a stalled retry.
      const pose = poseOverride || NARRATION_POSES[Math.min(tick, NARRATION_POSES.length - 1)];
      setStatusPose(pose, `${elapsed}s elapsed`);
      tick += 1;
    };
    render();
    narrationTimer = setInterval(render, 2000);
  }

  function stopNarration() {
    if (narrationTimer) {
      clearInterval(narrationTimer);
      narrationTimer = null;
    }
  }

  function appendUserMessage(text, { sideQuestion = false, images = [], turnId = null } = {}) {
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble chat-bubble-user${sideQuestion ? ' chat-bubble-side-question' : ''}`;
    // Checkpoints/rewind: a user-turn bubble is the unit a hover action
    // targets ("rewind/fork from here"). turnId is null for a bubble
    // rendered from the live streaming protocol before the server has
    // confirmed a turn id back (nothing to target yet, same as Claude
    // Code's own restriction to already-completed turns); populated once
    // history is (re)loaded from /session/history, which always carries it.
    if (turnId != null) {
      bubble.dataset.turnId = String(turnId);
      attachCheckpointHoverActions(bubble);
    }
    if (images.length) {
      const thumbs = document.createElement('div');
      thumbs.className = 'chat-bubble-attachments';
      for (const dataUrl of images) {
        const img = document.createElement('img');
        img.className = 'chat-bubble-attachment-thumb';
        img.src = dataUrl;
        thumbs.appendChild(img);
      }
      bubble.appendChild(thumbs);
    }
    const textEl = document.createElement('div');
    textEl.textContent = text;
    bubble.appendChild(textEl);
    messagesEl.appendChild(bubble);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return bubble;
  }

  function startAssistantBubble() {
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble chat-bubble-assistant${pendingSideQuestion ? ' chat-bubble-side-question' : ''}`;
    messagesEl.appendChild(bubble);
    currentAssistantBubble = bubble;
    currentAssistantText = '';
    return bubble;
  }

  // F3: lightweight LaTeX → HTML renderer (no external library).
  // Runs once on a completed bubble, not on every delta (avoids mid-token artefacts).
  const _TEX_SYMBOLS = {
    '\\alpha':'α','\\beta':'β','\\gamma':'γ','\\delta':'δ','\\epsilon':'ε','\\zeta':'ζ',
    '\\eta':'η','\\theta':'θ','\\iota':'ι','\\kappa':'κ','\\lambda':'λ','\\mu':'μ',
    '\\nu':'ν','\\xi':'ξ','\\pi':'π','\\rho':'ρ','\\sigma':'σ','\\tau':'τ',
    '\\upsilon':'υ','\\phi':'φ','\\chi':'χ','\\psi':'ψ','\\omega':'ω',
    '\\Gamma':'Γ','\\Delta':'Δ','\\Theta':'Θ','\\Lambda':'Λ','\\Xi':'Ξ',
    '\\Pi':'Π','\\Sigma':'Σ','\\Upsilon':'Υ','\\Phi':'Φ','\\Psi':'Ψ','\\Omega':'Ω',
    '\\infty':'∞','\\sum':'∑','\\prod':'∏','\\int':'∫','\\partial':'∂',
    '\\nabla':'∇','\\pm':'±','\\times':'×','\\div':'÷','\\cdot':'·',
    '\\neq':'≠','\\leq':'≤','\\geq':'≥','\\approx':'≈','\\equiv':'≡',
    '\\in':'∈','\\notin':'∉','\\subset':'⊂','\\supset':'⊃',
    '\\cup':'∪','\\cap':'∩','\\emptyset':'∅',
    '\\forall':'∀','\\exists':'∃','\\neg':'¬','\\wedge':'∧','\\vee':'∨',
    '\\to':'→','\\gets':'←','\\leftrightarrow':'↔','\\Rightarrow':'⇒','\\Leftarrow':'⇐',
    '\\ldots':'…','\\cdots':'⋯','\\langle':'⟨','\\rangle':'⟩',
    '\\mathbb{R}':'ℝ','\\mathbb{Z}':'ℤ','\\mathbb{N}':'ℕ','\\mathbb{Q}':'ℚ','\\mathbb{C}':'ℂ',
  };
  function _texToHtml(expr) {
    let h = expr.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    for (const [cmd, sym] of Object.entries(_TEX_SYMBOLS)) h = h.split(cmd).join(sym);
    h = h.replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g,'<sup>$1</sup>⁄<sub>$2</sub>');
    h = h.replace(/\\sqrt\{([^}]*)\}/g,'√$1');
    h = h.replace(/\\text\{([^}]*)\}/g,'$1');
    h = h.replace(/\^\{([^}]*)\}/g,'<sup>$1</sup>');
    h = h.replace(/\^([A-Za-z0-9])/g,'<sup>$1</sup>');
    h = h.replace(/_\{([^}]*)\}/g,'<sub>$1</sub>');
    h = h.replace(/_([A-Za-z0-9])/g,'<sub>$1</sub>');
    h = h.replace(/[{}]/g,'');
    return h;
  }
  function renderMathInBubble(el) {
    const raw = el.innerHTML;
    if (!raw.includes('$')) return;
    el.innerHTML = raw
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, e) => `<span class="math-block">${_texToHtml(e.trim())}</span>`)
      .replace(/\$([^$\n<]{1,300}?)\$/g, (_, e) => `<span class="math-inline">${_texToHtml(e.trim())}</span>`);
  }

  function appendAssistantDelta(delta) {
    if (!currentAssistantBubble) {
      startAssistantBubble();
    }
    currentAssistantText += delta;
    // Re-render the whole bubble as HTML on every delta rather than
    // appending plain text — re-linkifying incrementally (tracking partial
    // matches split across chunk boundaries) isn't worth the complexity for
    // a sidebar-sized message; re-running one regex over the accumulated
    // text per delta is cheap at this text volume.
    currentAssistantBubble.innerHTML = renderWithFileLineLinks(currentAssistantText);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  messagesEl.addEventListener('click', (event) => {
    const link = event.target.closest('.chat-file-link');
    if (link) {
      event.preventDefault();
      onOpenFileLine && onOpenFileLine(link.dataset.file, parseInt(link.dataset.line, 10));
      return;
    }
    const decisionBtn = event.target.closest('.tool-call-decision-btn');
    if (decisionBtn) {
      const card = decisionBtn.closest('.tool-call-card');
      const approved = decisionBtn.dataset.decision === 'approve';
      sendToolCallDecision(card.dataset.callId, approved);
      return;
    }
    const executeBtn = event.target.closest('.plan-execute-btn');
    if (executeBtn) {
      // Reflect the outcome on the button itself. Without this the button
      // looked identical before and after a click, the in-flight guard
      // silently swallowed the second click, and users reasonably concluded
      // "Execute plan did nothing" while the turn was already running.
      const outcome = executeApprovedPlan(executeBtn.closest('.plan-card').dataset.plan);
      if (outcome === 'started') {
        clearTimeout(executeBtn._rearmTimer);
        executeBtn.disabled = true;
        executeBtn.dataset.execSession = currentSessionId ?? '__no_session__';
        executeBtn.textContent = 'Executing plan…';
      } else if (outcome === 'already-running') {
        clearTimeout(executeBtn._rearmTimer);
        executeBtn.disabled = true;
        executeBtn.dataset.execSession = currentSessionId ?? '__no_session__';
        executeBtn.textContent = 'Executing plan…';
      } else {
        // Every remaining outcome means no turn was dispatched. Say so on the
        // button rather than leaving it looking clickable and idle.
        const why = {
          disconnected: "Can't execute — backend disconnected",
          'no-source-message': "Can't execute — reopen the plan in a new message",
          'no-workspace': "Can't execute — open a folder first",
        }[outcome] || "Can't execute plan";
        executeBtn.textContent = why;
        // Re-arm so a user who fixes the cause (reconnects, opens a folder)
        // can retry without having to regenerate the plan.
        clearTimeout(executeBtn._rearmTimer);
        executeBtn._rearmTimer = setTimeout(() => {
          if (!executeBtn.dataset.execSession) executeBtn.textContent = 'Execute plan';
        }, 4000);
      }
    }
  });

  // Restore every plan button belonging to a finished session. Called from
  // the agent_done / error paths that clear the in-flight flag, so a plan
  // whose turn ended (successfully or not) stops claiming to be running.
  function markPlanButtonsFinished(sessionId, label) {
    const key = sessionId ?? '__no_session__';
    for (const btn of messagesEl.querySelectorAll('.plan-execute-btn[data-exec-session]')) {
      if (btn.dataset.execSession !== key) continue;
      btn.disabled = true;
      btn.textContent = label;
      // One-shot: a later unrelated done/error must not relabel this button.
      delete btn.dataset.execSession;
    }
  }

  // Plan mode (spec Agent Interaction Model): the first round returns a
  // plan as plain text with zero tool calls possible (see main.py's
  // permission_mode == "plan" branch) — rendered as its own read-only
  // Monaco tab (onShowPlan) AND as a card in the chat with an Execute
  // button, so the user doesn't have to alt-tab between panels to approve.
  function renderPlanCard(planText) {
    const card = document.createElement('div');
    card.className = 'plan-card';
    card.dataset.plan = planText;
    card.innerHTML = `
      <div class="plan-card-header">📋 Proposed plan (opened in a read-only tab)</div>
      <pre class="plan-card-text">${escapeHtml(planText)}</pre>
      <button type="button" class="plan-execute-btn">Execute plan</button>
    `;
    messagesEl.appendChild(card);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    onShowPlan && onShowPlan(planText);
  }

  // Per-session (not a single global): two DIFFERENT sessions each
  // executing their own approved plan must not block each other, only a
  // double-click within the SAME session's plan should be guarded against
  // (the original bug this flag fixed, 780-sweep Agent-mode #387/#388).
  const planExecutionInFlightBySession = new Set();
  function isPlanInFlight(sessionId) {
    return planExecutionInFlightBySession.has(sessionId ?? '__no_session__');
  }
  function setPlanInFlight(sessionId, inFlight) {
    const key = sessionId ?? '__no_session__';
    if (inFlight) planExecutionInFlightBySession.add(key);
    else planExecutionInFlightBySession.delete(key);
  }
  // Returns 'started', or a reason code naming why nothing was dispatched, so
  // the caller can tell the user instead of leaving a live-looking button that
  // silently does nothing (user-reported 2026-11-13: clicking Execute appeared
  // to do nothing at all, with no message anywhere explaining why).
  function executeApprovedPlan(planText) {
    if (!ws || ws.readyState !== IpcRelayWebSocket.OPEN) return 'disconnected';
    // Rebuilt-from-history plan cards have no lastAgentMessage: switchToSession
    // and restoreHistory re-render the transcript but never repopulate it, so
    // the prompt the plan was drafted from is gone and cannot be re-sent.
    if (!lastAgentMessage) return 'no-source-message';
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot) return 'no-workspace';
    // In-flight guard: a double-click on Execute sent two CONCURRENT
    // execute_plan agent turns (duplicate writes, interleaved approvals)
    // (780-sweep Agent-mode #387/#388).
    if (isPlanInFlight(currentSessionId)) return 'already-running';
    // Auto-switch from Plan → Agent so the outgoing permission_mode isn't
    // 'plan' and the backend's execution branch fires correctly. Only convert
    // plan → agent; if the user explicitly switched to chat before clicking
    // Execute, honour that choice.
    if (chatModeEl.value === 'plan') {
      chatModeEl.value = 'agent';
      chatModeEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setPlanInFlight(currentSessionId, true);
    setActivity(currentSessionId, startActivity({ kind: 'agent-chat', label: 'Executing approved plan' }));
    ws.send(
      JSON.stringify({
        type: 'agent_chat',
        message: lastAgentMessage.text,
        model: lastAgentMessage.model,
        api_keys: lastAgentMessage.apiKeys,
        root: workspaceRoot,
        session_id: currentSessionId,
        // RCA (2026-10-29, user-reported): this was hardcoded to 'plan'
        // unconditionally, so execution ALWAYS hit main.py's `permission_mode
        // == "plan" and executing_plan` branch, which forces manual gating
        // on every tool call -- no matter what the user had selected in the
        // Agent permission dropdown (Auto, or even "Don't ask — make changes
        // right away"). A user who approved a plan, then switched to Agent
        // mode with edit_automatically specifically to skip per-call
        // approval, still got prompted for every single tool call, including
        // run_shell_command -- their selection was silently discarded.
        // Fixed by reading the live dropdown state at click time, exactly
        // like `thinking` just below already (correctly) does. If the
        // primary mode select is still on "Plan" (user never switched away),
        // this still resolves to 'plan' and the backend's existing
        // manual-gating default for that case is unchanged -- only the case
        // where the user explicitly chose a different mode is fixed.
        permission_mode: resolvePermissionMode(),
        execute_plan: true,
        plan: planText,
        // Read the checkbox live rather than lastAgentMessage.thinking (the
        // value captured when the plan was drafted): the user can toggle
        // Thinking after the plan_proposed card renders and before clicking
        // Execute, and Execute should honor what's on screen at click time.
        thinking: thinkingLabelEl.hidden ? false : thinkingEnabledEl.checked,
      })
    );
    return 'started';
  }

  // Manual mode (spec Phase 4: Agent Interaction Model / Permission Modes,
  // first mode built): renders each proposed tool call as its own card with
  // Accept/Reject buttons, blocking (from the backend's perspective, which
  // is literally awaiting the decision message on the same WebSocket) until
  // the user responds — see main.py's _handle_agent_chat.
  // Matches the Claude Code VS Code extension's core review loop (plan ->
  // diff appears -> you approve): a write_file proposal renders as a real
  // Monaco inline diff of current-vs-proposed content, not a JSON args dump
  // the user has to mentally translate into "what will actually change".
  // Accept/Reject apply to the whole write, same as that extension's
  // "Accept All" / "Reject All" — a Monaco diff editor's changed regions
  // are not independently stageable the way a git-style patch's hunks are,
  // so there is deliberately no "Accept Hunk" here; splitting one
  // synthetic write_file call into partial per-hunk approval would need a
  // different tool contract (apply a unified diff, not "write this whole
  // file"), which is a larger change than this pass makes.
  function renderToolCallCard(proposal) {
    const card = document.createElement('div');
    card.className = `tool-call-card tool-call-risk-${proposal.risk}`;
    card.dataset.callId = proposal.id;
    const riskBadge = proposal.risk === 'high' ? '<span class="tool-call-risk-badge">⚠ high risk</span>' : '';
    // Auto mode auto-approves low-risk calls backend-side with no decision
    // round trip; edit_automatically ("Don't ask — make changes right
    // away") auto-approves EVERY call regardless of risk — the card is
    // shown for visibility only, with no Accept/Reject controls (there is
    // nothing left to decide). The label used to always say "(low risk)"
    // even for a high-risk call auto-approved under edit_automatically,
    // which was simply false in that case -- fixed to describe the real
    // reason per state.
    const autoApprovedLabel = proposal.risk === 'low' ? '(low risk)' : '(edit automatically)';
    const actions = proposal.auto_approved
      ? `<div class="tool-call-card-actions tool-call-auto-approved">✓ auto-approved ${autoApprovedLabel}</div>`
      : `<div class="tool-call-card-actions">
          <button type="button" class="tool-call-decision-btn" data-decision="approve">Accept</button>
          <button type="button" class="tool-call-decision-btn" data-decision="reject">Reject</button>
        </div>`;

    const preview = proposal.diff_preview;
    const hasDiff = monaco && preview && typeof preview.before === 'string' && typeof preview.after === 'string';

    card.innerHTML = `
      <div class="tool-call-card-header">
        <strong>${escapeHtml(proposal.name)}</strong>${riskBadge}
        ${preview ? `<span class="tool-call-card-path" title="${escapeHtml(preview.path)}">${escapeHtml(preview.path)}</span>` : ''}
      </div>
      ${hasDiff
        ? `<div class="tool-call-diff-editor" data-call-id="${proposal.id}"></div>${preview.truncated ? '<div class="tool-call-diff-truncated">Diff truncated — file is large.</div>' : ''}`
        : `<pre class="tool-call-card-args">${escapeHtml(JSON.stringify(proposal.arguments, null, 2))}</pre>`}
      ${actions}
      <div class="tool-call-card-result" hidden></div>
    `;
    messagesEl.appendChild(card);

    if (hasDiff) {
      const diffContainer = card.querySelector('.tool-call-diff-editor');
      // Fixed height rather than automaticLayout filling the chat column:
      // a diff editor with no bounded height collapses to 0px inside a
      // flex/scroll container, which is exactly what plain automaticLayout
      // does here since nothing above constrains it.
      diffContainer.style.height = `${Math.min(320, Math.max(120, (preview.after.split('\n').length + 2) * 19))}px`;
      const diffEditor = monaco.editor.createDiffEditor(diffContainer, {
        readOnly: true,
        theme: 'vs-dark',
        automaticLayout: true,
        renderSideBySide: false,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        folding: false,
      });
      const language = detectLanguageFromPath(preview.path);
      diffEditor.setModel({
        original: monaco.editor.createModel(preview.before, language),
        modified: monaco.editor.createModel(preview.after, language),
      });
      // Diff editors and their models are real resources — leaking one per
      // tool-call card over a long agent session would grow unbounded.
      // Disposed once the card's decision resolves (see sendToolCallDecision).
      card._diffEditor = diffEditor;
    }

    messagesEl.scrollTop = messagesEl.scrollHeight;
    return card;
  }

  // Minimal extension-to-language mapping for diff syntax highlighting —
  // not exhaustive, Monaco's own language detection from a full file open
  // already covers far more; this only needs to look reasonable inside a
  // small review card, and falls back to plaintext rather than guessing.
  function detectLanguageFromPath(filePath) {
    const ext = (filePath || '').split('.').pop().toLowerCase();
    const map = {
      js: 'javascript', jsx: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript',
      py: 'python', json: 'json', html: 'html', css: 'css', md: 'markdown', yml: 'yaml', yaml: 'yaml',
      sh: 'shell', bash: 'shell', go: 'go', rs: 'rust', java: 'java', c: 'c', cpp: 'cpp', h: 'c',
      rb: 'ruby', php: 'php', sql: 'sql', xml: 'xml',
    };
    return map[ext] || 'plaintext';
  }

  function sendToolCallDecision(callId, approved) {
    const card = messagesEl.querySelector(`.tool-call-card[data-call-id="${CSS.escape(callId)}"]`);
    if (card) {
      card.querySelectorAll('.tool-call-decision-btn').forEach((btn) => { btn.disabled = true; });
    }
    // readyState guard (same as sendUndoToolCall below): clicking Approve/
    // Reject while the backend socket is down threw an uncaught
    // "WebSocket is already in CLOSING or CLOSED state" pageerror
    // (780-sweep Agent-mode #361/#367/#385).
    if (!ws || ws.readyState !== IpcRelayWebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'tool_call_decision', id: callId, approved }));
  }

  function renderToolCallResult(id, ok, text, undo) {
    const card = messagesEl.querySelector(`.tool-call-card[data-call-id="${CSS.escape(id)}"]`);
    if (!card) return;
    // The diff editor's job ends once the decision resolves (approved+
    // executed, or rejected) — disposing it here, not on card removal,
    // is what actually matters: a diff editor + two text models is a real
    // resource, and leaking one per tool call over a long agent session
    // would grow without bound.
    if (card._diffEditor) {
      card._diffEditor.dispose();
      card._diffEditor = null;
    }
    const resultEl = card.querySelector('.tool-call-card-result');
    resultEl.hidden = false;
    resultEl.className = `tool-call-card-result ${ok ? 'tool-call-result-ok' : 'tool-call-result-error'}`;
    resultEl.textContent = text;
    // Grouped undo (spec UX-06): a successful write_file's result carries
    // an `undo` payload — offer a one-click Undo button rather than
    // requiring the user to manually revert the file. Not offered for
    // run_shell_command (no undo payload comes back for it — see
    // agent_tools.py's undo_tool_call docstring on why that's not
    // generically reversible) or for a failed/rejected call (nothing
    // happened to undo).
    if (ok && undo) {
      card.dataset.undo = JSON.stringify(undo);
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'tool-call-undo-btn';
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', () => sendUndoToolCall(id, undo));
      resultEl.after(undoBtn);
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function sendUndoToolCall(callId, undo) {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot || !ws || ws.readyState !== IpcRelayWebSocket.OPEN) return;
    const card = messagesEl.querySelector(`.tool-call-card[data-call-id="${CSS.escape(callId)}"]`);
    const undoBtn = card && card.querySelector('.tool-call-undo-btn');
    if (undoBtn) undoBtn.disabled = true;
    ws.send(JSON.stringify({ type: 'undo_tool_call', id: callId, undo, root: workspaceRoot }));
  }

  function renderUndoResult(callId, ok, text) {
    const card = messagesEl.querySelector(`.tool-call-card[data-call-id="${CSS.escape(callId)}"]`);
    if (!card) return;
    const undoBtn = card.querySelector('.tool-call-undo-btn');
    if (undoBtn) {
      undoBtn.textContent = ok ? 'Undone ✓' : 'Undo failed';
      undoBtn.disabled = true;
      undoBtn.className = `tool-call-undo-btn ${ok ? 'tool-call-undo-ok' : 'tool-call-undo-error'}`;
      if (!ok) undoBtn.title = text;
    }
  }

  function connect() {
    // Close the outgoing shim before minting a new one -- without this, every
    // 2s reconnect attempt (the loop below) orphaned the previous
    // IpcRelayWebSocket in __relayDispatcher's `live` Set forever (it only
    // self-removes via close()), so a backend that stays down for minutes
    // accumulated hundreds of dead shims, each still fed every relay event,
    // until the renderer OOM-crashed. Confirmed via a passive 2-minute repro
    // with zero scripted interaction (Electron's own "Renderer process oom").
    if (ws) ws.close();
    ws = new IpcRelayWebSocket(window.catalase.wsRelay);
    refreshComposerEnabled(); // a fresh socket is still connecting
    // Automation hook (same pattern as window.__catalaseSessionId): expose
    // the live chat socket so external harnesses — and the parity extras
    // bundle (catalase-extras.js: Stop button, flagged-model fallback) —
    // can observe or interrupt a run without reaching into this closure.
    // Reassigned on every reconnect so the hook never goes stale.
    window.__catalaseWS = ws;
    // Authoritative busy signal for the extras bundle's Stop button.
    // catalase-extras.js used to decide "is a turn running?" by matching
    // #chat-status's text against a hardcoded list of narration phrases.
    // That list silently rots every time the narration copy changes -- it
    // broke once in 2026-09 (message queueing) and again when the poses
    // were re-themed ('Chef is cooking…', "Detective's on the case…" and
    // the rest match none of its prefixes), which left Stop a no-op for
    // every real turn. Reading the same per-session activity state the
    // panel itself uses cannot drift from the copy.
    window.__catalaseIsBusy = () => isSessionBusy(currentSessionId);
    // NB: the session a cancel_turn must target is already published as the
    // plain-string window.__catalaseSessionId, reassigned right after every
    // currentSessionId change (applyChatContext, switchToSession,
    // restoreHistory). Do not redefine it here as a function -- those
    // assignments run after connect() and would overwrite it back to a
    // string, which is exactly what silently pushed the Stop button onto
    // its close-the-whole-socket fallback.

    ws.addEventListener('open', () => {
      reconnectAttempts = 0;
      setStatusPose('connected');
      refreshComposerEnabled();
    });

    ws.addEventListener('close', () => {
      refreshComposerEnabled();
      stopNarration();
      // A turn was mid-flight when the socket died: the backend has no
      // resume, so that turn can never complete — say so ON THE TURN
      // ITSELF, not just in the status bar. The status line alone was
      // insufficient (found twice by the 780-sweep, Budget #545 and
      // Chat-images #500): the built-in 2s auto-reconnect flips it back to
      // "connected" within moments, leaving the half-answered turn looking
      // permanently in-progress with no sign its reply was cut off.
      // The whole socket died -- every session's turn is equally cut off,
      // not just whatever's currently displayed, so this resets ALL
      // sessions' activity/plan-in-flight state, not one.
      const anyActivityInFlight = [...activityBySession.values()].some(Boolean);
      if (currentAssistantBubble || anyActivityInFlight) {
        appendAssistantDelta('\n[connection lost mid-turn — response cut off]');
        currentAssistantBubble = null;
        for (const [sid, activity] of activityBySession) {
          activity?.fail('connection lost mid-turn');
          setActivity(sid, null);
        }
        planExecutionInFlightBySession.clear();
        // A queued message can't safely auto-fire into a dead connection --
        // drop it rather than silently losing it into the void the moment
        // reconnect() happens to succeed later (the user still has whatever
        // they typed in the input box itself if it was still pending there;
        // only an ALREADY-queued send, one that already left the input box
        // and moved into the queue slot, is discarded here).
        pendingSideQuestion = false;
        pendingLiveTurnBubble = null;
        announceForScreenReader('Connection lost mid-turn. The response was cut off.');
      }
      // One-shot request/response calls (rename, checkpoint restore…) would
      // otherwise hang forever awaiting a reply that can no longer arrive.
      for (const { reject } of pendingWsRequests.values()) {
        reject(new Error('Connection to the ai-backend was lost.'));
      }
      pendingWsRequests.clear();
      reconnectAttempts += 1;
      // After several straight failures, "retrying in 2s..." stops being an
      // honest description (it implies "any second now") and starts being
      // misleading if the backend has genuinely stopped responding rather
      // than just briefly restarting — still keep retrying, just say so.
      //
      // ...but ONLY if the backend isn't simply still starting. The old
      // unconditional escalation hit at ~8s (5 attempts x 2s) while a normal
      // cold start legitimately takes ~37s, so the single most common
      // outcome of a SUCCESSFUL launch was a message telling the user to
      // restart the app that was about to work. Main now reports real
      // readiness; defer to it rather than guessing from attempt count.
      if (backendIsStarting) setStatusPose('backend-starting');
      else setStatusPose(reconnectAttempts >= 5 ? 'stalled' : 'disconnected');
      setTimeout(connect, 2000);
    });

    ws.addEventListener('error', () => {
      stopNarration();
      setStatusPose('conn-error');
    });

    ws.addEventListener('message', (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (e) {
        // A malformed/truncated frame must not crash the renderer -- drop
        // this one frame and keep the connection/UI alive for the next one.
        console.error('[chatPanel] discarding malformed WS frame:', e);
        return;
      }
      // One-shot session/checkpoint request resolution, checked before the
      // main streaming-protocol dispatch below: these responses (and the
      // "error" they can produce, e.g. a bad rename) are otherwise
      // indistinguishable from any other error the streaming chat protocol
      // might be mid-emitting. Resolving/rejecting an awaited promise here,
      // then falling through to "continue handling normally" for
      // non-matching types, keeps both protocols coexisting on one socket.
      if (pendingWsRequests.has(data.type)) {
        const { resolve } = pendingWsRequests.get(data.type);
        pendingWsRequests.delete(data.type);
        resolve(data);
        return;
      }
      if (data.type === 'error' && pendingWsRequests.size > 0) {
        // A request-shaped error (BAD_REQUEST from list/create/rename/
        // archive/rewind/fork) has no distinct response `type` of its own
        // to correlate on -- reject whichever request is still outstanding.
        // Safe because these handlers are always awaited one at a time from
        // the UI (a session action disables its own control while pending),
        // so at most one of this family is ever in flight together with
        // the streaming chat protocol's own unrelated errors.
        const sessionRequestTypes = ['sessions_list', 'session_created', 'session_renamed', 'session_archived', 'rewind_result', 'fork_created'];
        const pendingType = sessionRequestTypes.find((t) => pendingWsRequests.has(t));
        if (pendingType) {
          const { reject } = pendingWsRequests.get(pendingType);
          pendingWsRequests.delete(pendingType);
          reject(new Error(data.message || 'Request failed'));
          return;
        }
      }
      // Re-emits every agent-mode-relevant event to external subscribers
      // (agentOfficePanel.js's "watch your agent like an employee" view) so
      // that panel never needs its own WebSocket connection or its own
      // parsing of this protocol -- it's a pure lens onto the exact same
      // events the chat transcript/tool-call cards below render from. Fired
      // for the raw event types only; the correlator/pending-request
      // branches above (list_sessions, rewind_result, etc.) are a separate,
      // unrelated request/response protocol layered on the same socket and
      // deliberately not broadcast here.
      if (AGENT_EVENT_TYPES.has(data.type)) {
        for (const listener of agentEventListeners) listener(data);
      }
      // Real concurrent multi-agent execution: the backend now tags every
      // event with session_id (Phase 1), so this can finally tell whether
      // an incoming event belongs to the session currently on screen or to
      // a different one running in the background. DOM mutations
      // (appendAssistantDelta, renderPlanCard, tool-call cards, status
      // pose) only ever apply when `isCurrentlyDisplayed` — otherwise a
      // background session's tokens would paint into whatever conversation
      // the user has switched to. Per-session bookkeeping (activity
      // tracking, plan-in-flight, cost) always still happens regardless,
      // via data.session_id, so switching back later reflects accurate
      // state instead of "frozen at whatever it was when you left."
      const eventSessionId = data.session_id;
      const isCurrentlyDisplayed = eventSessionId === currentSessionId;

      if (data.type === 'token') {
        // First token means the model is actually streaming — narration has
        // served its purpose, and the visibly growing bubble is now the
        // progress indicator.
        if (isCurrentlyDisplayed) {
          stopNarration();
          appendAssistantDelta(data.delta);
          costMeter.updateFromCumulativeCost(data.cumulative_cost);
        }
        getActivity(eventSessionId)?.update(`$${data.cumulative_cost.toFixed(4)} so far`);
      } else if (data.type === 'budget_alert') {
        if (isCurrentlyDisplayed) costMeter.handleBudgetAlert(data);
      } else if (data.type === 'fallback') {
        // Spec: "user notified" on a fallback-chain switch (UT-05/IT-02) —
        // shown inline in the response bubble rather than a separate
        // toast/modal, matching this app's current error-surface maturity
        // (see the same tradeoff noted in costMeter.js).
        if (isCurrentlyDisplayed) appendAssistantDelta(`[fallback] ${data.message}\n`);
        getActivity(eventSessionId)?.update(`switched to ${data.to_model}`);
      } else if (data.type === 'round_limit_reached') {
        // Companion to the checkpoint-summary agent_text main.py sends right
        // before this (see _handle_agent_chat's TOO_MANY_TOOL_ROUNDS branch)
        // -- distinguishes "a normal finished reply" from "the model ran out
        // of tool-call budget and this is a checkpoint, not completion" so
        // the user isn't left guessing why the agent stopped mid-task.
        // Same inline-marker shape as [fallback] above.
        if (isCurrentlyDisplayed) appendAssistantDelta(`\n[${data.message}]\n`);
        getActivity(eventSessionId)?.update('used full tool-call budget — say "continue"');
      } else if (data.type === 'done') {
        if (isCurrentlyDisplayed) {
          stopNarration();
          setStatusPose('done', `model=${data.model || '?'} tier=${data.tier || '?'} cost=$${(data.total_cost ?? 0).toFixed(4)}`);
          costMeter.updateFromCumulativeCost(data.total_cost ?? 0);
          costMeter.updateContextUsage(data.context_usage);
          // F3: render math in the completed bubble before nulling it out
          if (currentAssistantBubble) renderMathInBubble(currentAssistantBubble);
          // F2: show token counts in the status bar
          if (data.total_tokens) {
            const inp = data.total_tokens.input ?? 0;
            const out = data.total_tokens.output ?? 0;
            tokenUsageEl.textContent = `↑${inp} / ↓${out} tok`;
            tokenUsageEl.hidden = false;
          }
          currentAssistantBubble = null;
          announceForScreenReader('Claude replied.');
          // Retroactively give the just-completed turn's user bubble the
          // data-turn-id it couldn't have when it was created (the server
          // hadn't persisted the turn yet) — without this, Rewind/Fork's
          // hover actions never appear on a turn until a full page reload
          // re-fetches /session/history. See pendingLiveTurnBubble's comment.
          if (pendingLiveTurnBubble && data.user_turn_id != null) {
            pendingLiveTurnBubble.dataset.turnId = String(data.user_turn_id);
            attachCheckpointHoverActions(pendingLiveTurnBubble);
          }
          pendingLiveTurnBubble = null;
        }
        getActivity(eventSessionId)?.complete(`${data.model || '?'} · $${(data.total_cost ?? 0).toFixed(4)}`);
        setActivity(eventSessionId, null);
        setPlanInFlight(eventSessionId, false);
        markPlanButtonsFinished(eventSessionId, 'Plan executed');
        pendingSideQuestion = false;
      } else if (data.type === 'error') {
        // Structured errors (spec UX-09): always show what went wrong AND
        // what to do next, never a bare message. data.code lets a future
        // version render distinct UI per error type (e.g. an inline
        // "Add API key" button for MISSING_API_KEY) — for now, both fields
        // are shown as text.
        if (isCurrentlyDisplayed) {
          stopNarration();
          const hint = data.hint ? `\n${data.hint}` : '';
          appendAssistantDelta(`\n[${data.code || 'error'}] ${data.message}${hint}`);
          currentAssistantBubble = null;
          // Without this, the status bar is left showing whatever
          // in-progress text was set before the error (e.g. "waiting for
          // your approval" or the narration line) with no visible signal
          // that the turn actually ended and a new message can be sent —
          // reported live as "chat panel goes unresponsive" after a model
          // switch that errored out.
          setStatusPose('connected');
          announceForScreenReader(`Error: ${data.message}`);
        }
        getActivity(eventSessionId)?.fail(data.message);
        setActivity(eventSessionId, null);
        setPlanInFlight(eventSessionId, false);
        markPlanButtonsFinished(eventSessionId, data.code === 'TURN_CANCELLED' ? 'Plan execution stopped' : 'Plan execution failed');
        pendingSideQuestion = false;
      } else if (data.type === 'plan_proposed') {
        if (isCurrentlyDisplayed) {
          stopNarration();
          renderPlanCard(data.plan);
          setStatusPose('plan');
          announceForScreenReader('Plan ready for review.');
        }
        getActivity(eventSessionId)?.complete('plan proposed');
        setActivity(eventSessionId, null);
      } else if (data.type === 'agent_text') {
        if (isCurrentlyDisplayed) {
          stopNarration();
          startAssistantBubble();
          appendAssistantDelta(data.delta);
          currentAssistantBubble = null;
        }
        getActivity(eventSessionId)?.update('responded');
      } else if (data.type === 'tool_call_proposed') {
        if (isCurrentlyDisplayed) {
          stopNarration();
          renderToolCallCard(data);
          setStatusPose(waitPoseForTool(data.name), data.name);
          if (!data.auto_approved) announceForScreenReader(`Permission requested: ${data.name}.`);
        }
        getActivity(eventSessionId)?.update(`awaiting approval: ${data.name}`);
      } else if (data.type === 'tool_call_result') {
        if (isCurrentlyDisplayed) {
          renderToolCallResult(data.id, data.ok, data.ok ? (data.result || '(no output)') : `Error: ${data.error || 'unknown error'}`, data.undo);
          startNarration('agent-working');
        }
        // Agent-written files bypass every file-tree UI path (New File
        // button, rename, etc.) that already refreshes the Explorer, so
        // without this it silently goes stale after any agent file write.
        if (data.ok) scheduleFilesChanged();
      } else if (data.type === 'undo_result') {
        if (isCurrentlyDisplayed) renderUndoResult(data.id, data.ok, data.ok ? (data.result || '') : `Error: ${data.error || 'unknown error'}`);
      } else if (data.type === 'injection_received') {
        // Mark the pending chip as delivered. Deliberately NOT gated on
        // isCurrentlyDisplayed: the ack belongs to the session the injection
        // was sent for, which is recorded on the chip itself. Gating on the
        // on-screen session meant any drift in currentSessionId between send
        // and ack (Project-chat toggle, restoreHistory, or the fresh-UUID
        // path in getOrCreateSessionId) orphaned the chip on "sending…"
        // forever.
        const chips = messagesEl.querySelectorAll('.chat-inject-chip-pending');
        for (const chip of chips) {
          if (chip.dataset.injectSession === data.session_id && chip.dataset.injectText === data.text) {
            chip.classList.remove('chat-inject-chip-pending');
            chip.classList.add('chat-inject-chip-delivered');
            const statusEl = chip.querySelector('.chat-inject-chip-status');
            if (statusEl) statusEl.textContent = 'delivered';
            break;
          }
        }
      } else if (data.type === 'injection_applied') {
        // The agent loop drained the buffer and the text is now in the
        // messages array for the next LLM call -- i.e. the model is actually
        // about to see it. "delivered" only meant the backend had buffered
        // it; this is the confirmation that it landed in the running turn.
        const chips = messagesEl.querySelectorAll('.chat-inject-chip-delivered, .chat-inject-chip-pending');
        for (const chip of chips) {
          if (chip.dataset.injectSession !== data.session_id) continue;
          chip.classList.remove('chat-inject-chip-pending', 'chat-inject-chip-delivered');
          chip.classList.add('chat-inject-chip-applied');
          const statusEl = chip.querySelector('.chat-inject-chip-status');
          if (statusEl) statusEl.textContent = 'added to this turn';
        }
      } else if (data.type === 'agent_done') {
        if (isCurrentlyDisplayed) {
          stopNarration();
          setStatusPose('connected');
          announceForScreenReader('Agent finished.');
        }
        getActivity(eventSessionId)?.complete('agent finished');
        setActivity(eventSessionId, null);
        // agent_done is the terminal event for a successful agent/execute_plan
        // turn (no 'done' follows), so clear plan state here too.
        setPlanInFlight(eventSessionId, false);
        markPlanButtonsFinished(eventSessionId, 'Plan executed');
        // Guaranteed final reload, independent of the debounce above -- the
        // tree must be correct by the time the turn is visibly finished,
        // not just "probably, 400ms after the last tool call."
        clearTimeout(filesChangedTimer);
        onFilesChanged && onFilesChanged();
      } else if (data.type === 'remembered') {
        startAssistantBubble();
        appendAssistantDelta(`Remembered (${data.record_type}): ${data.text}`);
        currentAssistantBubble = null;
        setStatusPose('connected');
        // VCM snapshot trigger (spec: "on /remember") — a recorded
        // decision is exactly the kind of state worth snapshotting, so
        // this fires the same way the periodic/on-close triggers do.
        onRemembered && onRemembered();
      }
    });
  }

  // /remember <fact> — optionally /remember:TYPE <fact> to set a record
  // type (DECISION/CONVENTION/ARCHITECTURE/NOTE, default NOTE). Handled as
  // a slash command over the same chat input (spec UT-10), not a separate
  // UI element — matches how the rest of the chat box already works.
  const REMEMBER_PATTERN = /^\/remember(?::(\w+))?\s+(.+)$/i;

  // Side questions (spec Agent Interaction Model, "/btw"): asks the model
  // something without derailing or persisting into the main conversation
  // thread — see main.py's side_question handling (skips PMP history
  // append and PMP context injection). Rendered with a distinct bubble
  // class so it's visually clear the exchange is out-of-band, not part of
  // the ongoing conversation. `pendingSideQuestion` is read once, at the
  // point startAssistantBubble() is called for this submission, then
  // cleared — it must not leak into the NEXT unrelated response.
  const BTW_PATTERN = /^\/btw\s+(.+)$/i;
  const USAGE_PATTERN = /^\/usage\s*$/i;
  const MCP_STATUS_PATTERN = /^\/mcp\s*$/i;
  // /model [query]: switch the active model by name without touching the
  // dropdown -- real user request, since coding-plan/API-key providers
  // expose several dated model variants and hunting through the dropdown
  // for e.g. "sonnet 4.6" is slower than just typing it.
  const MODEL_PATTERN = /^\/model(?:\s+(.+))?$/i;
  // Built-in commands that previously only existed in catalase-extras.js's
  // autocomplete-popup-only command list (SPECIAL[cmd], only reachable by
  // picking the dropdown suggestion with click/Tab/Enter-while-highlighted)
  // -- typing the command and pressing Enter directly, with the popup
  // closed or never engaged, fell through this entire dispatch chain
  // untouched and was sent to the model as a literal chat message. Found
  // live (2026-10-01/02): typing "/clear" and pressing Enter sent the raw
  // text "/clear" to Claude Code CLI, which has its OWN real /clear command
  // and executed it -- wiping the CLI's context in a way Catalase's own UI
  // never asked for or reflected, while Catalase's own session/transcript
  // stayed untouched (the exact "visually looks fine, actually diverged"
  // failure class Claude Code's VS Code extension itself has open bug
  // reports for: anthropics/claude-code#53401, #53467). Every one of these
  // now has a real pattern checked in THIS function, the same dispatch path
  // /remember, /usage, /mcp, and /model already use -- so "typed and Enter"
  // and "picked from the dropdown" are the same code path, not two.
  const CLEAR_PATTERN = /^\/(?:clear|reset|new)\s*$/i;
  const RESUME_PATTERN = /^\/(?:resume|continue)\s*$/i;
  const FORK_PATTERN = /^\/fork\s*$/i;
  const REWIND_PATTERN = /^\/(?:rewind|checkpoint|undo)\s*$/i;
  const CONFIG_PATTERN = /^\/(?:config|settings)\s*$/i;
  const DIFF_PATTERN = /^\/diff\s*$/i;
  const HELP_PATTERN = /^\/help\s*$/i;
  const EFFORT_PATTERN = /^\/effort(?:\s+(.+))?$/i;
  const CUSTOM_COMMAND_PATTERN = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i;

  // Custom slash commands (Claude Code VS Code extension parity gap):
  // .catalase/commands/<name>.md files in the open workspace. Reloaded
  // whenever the workspace changes (see restoreHistory/switchToSession)
  // since a different folder has different commands. Cached in memory
  // rather than fetched per-keystroke of the '/' menu.
  let customCommands = new Map(); // name -> {description, template}

  async function refreshCustomCommands() {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot) {
      customCommands = new Map();
      return;
    }
    try {
      const res = await fetch(`http://127.0.0.1:7432/commands?root=${encodeURIComponent(workspaceRoot)}`);
      const data = await res.json();
      customCommands = new Map((data.commands || []).map((c) => [c.name, c]));
    } catch {
      customCommands = new Map();
    }
  }
  let pendingSideQuestion = false;

  // @-mentions (spec Agent Interaction Model): typing '@' opens a fuzzy-
  // search popover over the workspace's indexed files (repo map, not a
  // new index); Up/Down navigate, Enter/Tab select, Escape closes.
  // mentionState is null when the popover isn't open — every mention
  // keyboard handler checks this first so it never interferes with normal
  // typing/submission.
  let mentionState = null; // { atIndex, items, activeIndex }

  function closeMentionPopover() {
    mentionState = null;
    mentionPopoverEl.hidden = true;
    mentionPopoverEl.innerHTML = '';
  }

  function renderMentionPopover() {
    if (!mentionState) return;
    mentionPopoverEl.innerHTML = mentionState.items
      .map((path, i) => {
        const isTerminal = path === TERMINAL_MENTION_TOKEN;
        const name = isTerminal ? '🖥 terminal' : path.split(/[\\/]/).pop();
        // Escaped: paths/names come from the open repo and can contain markup.
        return `<div class="chat-mention-item${i === mentionState.activeIndex ? ' active' : ''}" data-index="${i}" title="${isTerminal ? 'Recent terminal output' : escapeHtml(path)}">${escapeHtml(name)}</div>`;
      })
      .join('');
    mentionPopoverEl.hidden = mentionState.items.length === 0;
  }

  function insertMentionToken(path) {
    const isTerminal = path === TERMINAL_MENTION_TOKEN;
    const name = isTerminal ? 'terminal' : path.split(/[\\/]/).pop();
    const before = inputEl.value.slice(0, mentionState.atIndex);
    const after = inputEl.value.slice(inputEl.selectionStart);
    const token = `@${name} `;
    inputEl.value = before + token + after;
    const newCursor = before.length + token.length;
    inputEl.setSelectionRange(newCursor, newCursor);
    closeMentionPopover();
    autoGrowInput();
    inputEl.focus();
  }

  mentionPopoverEl.addEventListener('click', (event) => {
    const item = event.target.closest('.chat-mention-item');
    if (!item || !mentionState) return;
    insertMentionToken(mentionState.items[parseInt(item.dataset.index, 10)]);
  });

  // @terminal reference (Claude Code VS Code extension parity gap): a
  // synthetic mention item, not a real file path -- matched by prefix
  // against the query the same way file fuzzy-matching would be, so typing
  // "@term" surfaces it alongside real files rather than needing a
  // different trigger character.
  const TERMINAL_MENTION_TOKEN = '@terminal';

  function terminalMentionMatches(query) {
    return getTerminalOutput && 'terminal'.startsWith((query || '').toLowerCase());
  }

  async function updateMentionSearch(query) {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    const items = [];
    if (terminalMentionMatches(query)) items.push(TERMINAL_MENTION_TOKEN);
    if (workspaceRoot) {
      const result = await fuzzyFindFiles(workspaceRoot, query);
      if (!mentionState) return; // popover may have been closed while the request was in flight
      if (!result.error) items.push(...(result.paths || []));
    }
    if (!mentionState) return;
    mentionState.items = items;
    mentionState.activeIndex = 0;
    renderMentionPopover();
  }

  // Multi-line input: a plain <textarea> doesn't auto-submit on Enter (that
  // was an <input>-only behavior we relied on before switching), so Enter
  // needs to be wired to submit explicitly, and Shift+Enter to insert a
  // real newline instead — this was a genuine UX gap (chat previously
  // submitted on ANY Enter, no way to write a multi-line message at all).
  inputEl.addEventListener('keydown', (event) => {
    if (mentionState) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        mentionState.activeIndex = Math.min(mentionState.activeIndex + 1, mentionState.items.length - 1);
        renderMentionPopover();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        mentionState.activeIndex = Math.max(mentionState.activeIndex - 1, 0);
        renderMentionPopover();
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && mentionState.items.length > 0) {
        event.preventDefault();
        insertMentionToken(mentionState.items[mentionState.activeIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMentionPopover();
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      formEl.requestSubmit();
    }
  });

  // Auto-grow the textarea up to a reasonable cap so multi-line input is
  // actually visible while typing, without the input box eating the whole
  // panel on a long message.
  const MAX_INPUT_HEIGHT_PX = 160;
  const MIN_INPUT_HEIGHT_PX = 32;
  const INPUT_HEIGHT_KEY = 'catalase.chatInputHeight';
  // 0 = automatic (grow with the text up to MAX_INPUT_HEIGHT_PX). Once the
  // user drags the box, their height wins and long text scrolls inside it.
  let userInputHeight = 0;
  try {
    const saved = Number(localStorage.getItem(INPUT_HEIGHT_KEY));
    if (Number.isFinite(saved) && saved >= MIN_INPUT_HEIGHT_PX) userInputHeight = saved;
  } catch { /* storage unavailable -- the box just starts at its automatic size */ }

  // Never let the box eat the whole panel: leave room for the messages.
  function maxInputHeightPx() {
    return Math.max(120, Math.floor((container.clientHeight || 600) * 0.6));
  }
  function autoGrowInput() {
    inputEl.style.height = 'auto';
    const wanted = userInputHeight || Math.min(inputEl.scrollHeight, MAX_INPUT_HEIGHT_PX);
    inputEl.style.height = `${Math.max(MIN_INPUT_HEIGHT_PX, Math.min(wanted, maxInputHeightPx()))}px`;
  }
  function setUserInputHeight(px, { persist = false } = {}) {
    userInputHeight = px ? Math.max(MIN_INPUT_HEIGHT_PX, Math.min(Math.round(px), maxInputHeightPx())) : 0;
    autoGrowInput();
    if (!persist) return;
    try {
      if (userInputHeight) localStorage.setItem(INPUT_HEIGHT_KEY, String(userInputHeight));
      else localStorage.removeItem(INPUT_HEIGHT_KEY);
    } catch { /* not persisting is fine */ }
  }

  // Drag the top edge or either top corner: dragging up makes the box taller.
  function startInputResize(event) {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = inputEl.offsetHeight;
    document.body.classList.add('resizing-vertical');
    let moved = false;
    const onMove = (e) => {
      moved = true;
      setUserInputHeight(startHeight + (startY - e.clientY));
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('resizing-vertical');
      // A plain click (no drag) must not freeze the automatic height.
      if (moved) setUserInputHeight(inputEl.offsetHeight, { persist: true });
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  }
  const inputGripEl = container.querySelector('#chat-input-grip');
  for (const grip of [inputGripEl, ...container.querySelectorAll('[data-chat-input-grip]')]) {
    grip.addEventListener('pointerdown', startInputResize);
    grip.addEventListener('dblclick', () => setUserInputHeight(0, { persist: true }));
  }
  inputGripEl.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' ? 16 : -16;
    setUserInputHeight(inputEl.offsetHeight + step, { persist: true });
  });
  window.addEventListener('resize', () => autoGrowInput());
  if (userInputHeight) autoGrowInput();

  inputEl.addEventListener('input', () => {
    autoGrowInput();

    // Detect an active '@mention' being typed: an '@' before the cursor
    // with no whitespace between it and the cursor position. Re-evaluated
    // on every keystroke rather than only on '@' itself, so the query
    // narrows live as the user keeps typing after the '@'.
    const cursor = inputEl.selectionStart;
    const textBeforeCursor = inputEl.value.slice(0, cursor);
    const atMatch = textBeforeCursor.match(/@([\w./-]*)$/);
    if (atMatch) {
      const atIndex = cursor - atMatch[0].length;
      if (!mentionState || mentionState.atIndex !== atIndex) {
        mentionState = { atIndex, items: [], activeIndex: 0 };
      }
      updateMentionSearch(atMatch[1]);
    } else if (mentionState) {
      closeMentionPopover();
    }
  });

  function clearInput() {
    inputEl.value = '';
    pendingAttachments = [];
    renderAttachments();
    closeMentionPopover();
    tokenUsageEl.hidden = true;
    autoGrowInput();
  }

  // The real submit logic, unchanged from before the busy-queue fix below --
  // extracted to a named function purely so a queued message can re-invoke
  // the exact same code path at drain time instead of duplicating it.
  async function submitCurrentInput(event) {
    event.preventDefault();
    const text = inputEl.value.trim();
    const attachedImages = pendingAttachments.map((a) => a.dataUrl);
    // An image-only message (no typed text) is a legitimate "what is this"
    // ask — only block on having neither text nor an attachment.
    if ((!text && !attachedImages.length) || !ws || ws.readyState !== IpcRelayWebSocket.OPEN) return;

    const rememberMatch = text.match(REMEMBER_PATTERN);
    if (rememberMatch) {
      // getWorkspaceRoot() always returns a real value now (the global
      // sentinel when no folder is open -- see createChatPanel's top) so
      // /remember with no project open saves to global memory instead of
      // refusing; there is no "no workspace" case left to guard against.
      const workspaceRoot = getWorkspaceRoot();
      appendUserMessage(text);
      ws.send(
        JSON.stringify({
          type: 'remember',
          root: workspaceRoot,
          text: rememberMatch[2],
          record_type: rememberMatch[1] || 'NOTE',
        })
      );
      clearInput();
      return;
    }

    // /usage (Claude Code VS Code extension parity gap): a real per-model
    // cost/request breakdown for this session, not just the always-visible
    // running total the cost meter already shows -- answers "which model
    // is actually costing me money" without opening Settings.
    if (USAGE_PATTERN.test(text)) {
      appendUserMessage(text);
      try {
        const data = await sendWsRequest({ type: 'get_usage', budget_cap: costMeter.getBudgetCap() }, 'usage_report');
        startAssistantBubble();
        if (!data.per_model.length) {
          appendAssistantDelta('No usage recorded yet this session.');
        } else {
          const lines = data.per_model.map((m) => `- ${m.model}: $${m.cost.toFixed(4)} across ${m.turns} request(s)`);
          appendAssistantDelta(`Session usage — $${data.cumulative_cost.toFixed(4)} of $${data.budget_cap.toFixed(2)} budget:\n${lines.join('\n')}`);
        }
        currentAssistantBubble = null;
      } catch (err) {
        startAssistantBubble();
        appendAssistantDelta(`Could not fetch usage: ${err.message}`);
        currentAssistantBubble = null;
      }
      clearInput();
      return;
    }

    // /mcp (Claude Code VS Code extension parity gap): shows which
    // configured MCP servers actually connected, matching Claude Code's
    // own '/mcp' management dialog closely enough to answer "is my server
    // working" without leaving the chat panel.
    if (MCP_STATUS_PATTERN.test(text)) {
      appendUserMessage(text);
      const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
      startAssistantBubble();
      if (!workspaceRoot) {
        appendAssistantDelta('Open a folder to see its MCP servers.');
      } else {
        try {
          const res = await fetch(`http://127.0.0.1:7432/mcp/status?root=${encodeURIComponent(workspaceRoot)}`);
          const data = await res.json();
          if (!data.servers.length) {
            appendAssistantDelta('No MCP servers configured. Add one to .catalase/mcp_servers.json in this workspace.');
          } else {
            const lines = data.servers.map((s) => `- ${s.name} (${s.command}): ${s.connected ? `connected, ${s.tool_count} tool(s)` : 'not connected — will retry on your next agent-mode message'}`);
            appendAssistantDelta(`MCP servers:\n${lines.join('\n')}`);
          }
        } catch (err) {
          appendAssistantDelta(`Could not fetch MCP status: ${err.message}`);
        }
      }
      currentAssistantBubble = null;
      clearInput();
      return;
    }

    // /model [query]: real slash command for switching the active model by
    // name, reusing the exact live list modelSelector.js already builds
    // and keeps current (Ollama tags + coding-plan/API-key providers) --
    // no separate model registry. No argument lists everything available;
    // an ambiguous query lists candidates instead of guessing which one
    // was meant (e.g. "/model glm" matches 5 real GLM variants).
    const modelMatch = text.match(MODEL_PATTERN);
    if (modelMatch) {
      appendUserMessage(text);
      startAssistantBubble();
      const query = (modelMatch[1] || '').trim();
      const matches = findModelOptions(query);
      if (!query) {
        const lines = matches.map((m) => `- ${m.label} (${m.group})`);
        appendAssistantDelta(`Available models:\n${lines.join('\n')}`);
      } else if (matches.length === 0) {
        appendAssistantDelta(`No model matches "${query}". Try /model with no argument to see everything available.`);
      } else if (matches.length === 1) {
        modelSelector.setSelectedById(matches[0].id);
        appendAssistantDelta(`Switched to ${matches[0].label}.`);
      } else {
        const lines = matches.map((m) => `- ${m.label} (${m.id})`);
        appendAssistantDelta(`"${query}" matches more than one model — be more specific:\n${lines.join('\n')}`);
      }
      currentAssistantBubble = null;
      clearInput();
      return;
    }

    // /clear, /reset, /new (Claude Code parity: all 3 are aliases of one
    // action there too): starts a fresh conversation with empty context,
    // in place -- same real flow sessionHistoryPanel.js's own "+ New
    // conversation" button already uses (create_session over the wire,
    // then switchToSession), not a UI shortcut that still requires a
    // manual follow-up click. CLAUDE.md-equivalent project memory
    // (pmp_store.py's PMP records, /remember) is untouched: only this
    // session's conversation_turns are left behind, matching Claude Code's
    // own "/clear keeps project memory" contract. The old session is not
    // deleted -- /resume can still find it by id in the Conversations list.
    if (CLEAR_PATTERN.test(text)) {
      // getWorkspaceRoot() always returns a real value now (the global
      // sentinel when no folder is open) -- /clear with no project open
      // starts a fresh GLOBAL conversation instead of refusing.
      const workspaceRoot = getWorkspaceRoot();
      clearInput();
      const newSessionId = crypto.randomUUID();
      try {
        await sendWsRequest({ type: 'create_session', root: workspaceRoot, session_id: newSessionId }, 'session_created');
        await switchToSession(newSessionId);
        onSessionsChanged && onSessionsChanged();
      } catch (err) {
        appendUserMessage(text);
        startAssistantBubble();
        appendAssistantDelta(`Could not start a new conversation: ${err.message}`);
        currentAssistantBubble = null;
      }
      return;
    }

    // /resume, /continue: opens the real Conversations panel to pick a
    // session -- Catalase has no terminal-style inline picker, so unlike
    // Claude Code's own /resume this doesn't pick a conversation itself,
    // it opens the one real picker UI that already exists
    // (sessionHistoryPanel.js) rather than build a second, parallel one.
    if (RESUME_PATTERN.test(text)) {
      clearInput();
      onOpenConversations && onOpenConversations();
      return;
    }

    // /fork: forks the MOST RECENT turn into a new conversation, keeping
    // this one running -- reuses forkFromTurn exactly as the hover-card
    // Fork button already does (same confirm prompt, same session-switch).
    // Claude Code's own /fork takes an optional prompt to hand the copy
    // immediately; Catalase's fork UI has no such argument today, so this
    // is the no-argument form only.
    if (FORK_PATTERN.test(text)) {
      clearInput();
      const lastTurnId = getLastTurnId();
      if (lastTurnId == null) {
        appendUserMessage(text);
        startAssistantBubble();
        appendAssistantDelta('Nothing to fork yet — send a message first.');
        currentAssistantBubble = null;
        return;
      }
      await forkFromTurn(lastTurnId);
      return;
    }

    // /rewind, /checkpoint, /undo: reverts to the MOST RECENT turn, reusing
    // rewindToTurn exactly as the hover-card Rewind button already does
    // (same confirm prompt, same file+conversation revert). Claude Code's
    // own /rewind opens a picker over every checkpoint; Catalase's revert
    // UI is per-message (hover a bubble), so the slash-command form targets
    // the latest message -- for an earlier one, hover that bubble directly.
    if (REWIND_PATTERN.test(text)) {
      clearInput();
      const lastTurnId = getLastTurnId();
      if (lastTurnId == null) {
        appendUserMessage(text);
        startAssistantBubble();
        appendAssistantDelta('Nothing to rewind yet — send a message first.');
        currentAssistantBubble = null;
        return;
      }
      await rewindToTurn(lastTurnId);
      return;
    }

    // /config, /settings: opens the real Settings panel (theme, model
    // defaults, BYOK keys, etc. all live there already) -- Catalase has no
    // inline key=value setter the way Claude Code's /config does, so this
    // is the "open the UI" form only.
    if (CONFIG_PATTERN.test(text)) {
      clearInput();
      onOpenSettings && onOpenSettings();
      return;
    }

    // /diff: opens the real Source Control diff view already in the file
    // tree sidebar, showing exactly what Claude Code's own /diff shows --
    // working-tree changes including whatever Claude has edited so far.
    if (DIFF_PATTERN.test(text)) {
      clearInput();
      onOpenDiff && onOpenDiff();
      return;
    }

    // /help: lists every built-in this dispatcher actually handles, plus
    // whatever custom .catalase/commands/*.md files exist in this
    // workspace -- generated from the real dispatch list, not a separate
    // hardcoded string that can drift from what's actually implemented.
    if (HELP_PATTERN.test(text)) {
      appendUserMessage(text);
      startAssistantBubble();
      const builtins = [
        '/clear (or /reset, /new) — start a fresh conversation, keeping project memory',
        '/resume (or /continue) — open the Conversations panel to pick a session',
        '/fork — branch the latest message into a new conversation',
        '/rewind (or /checkpoint, /undo) — revert files + conversation to the latest message',
        '/model [name] — switch models, or list what\'s available',
        '/effort [low|medium|high] — set reasoning effort, or show the current level',
        '/usage — show this session\'s cost breakdown by model',
        '/mcp — show configured MCP servers and their connection status',
        '/config (or /settings) — open Settings',
        '/diff — open the Source Control diff view',
        '/remember <fact> — save a project decision/convention that persists across sessions',
        '/btw <question> — ask something without adding it to the conversation',
        '/help — show this list',
      ];
      const customList = [...customCommands.values()].map((c) => `/${c.name} — ${c.description || '(no description)'}`);
      const lines = customList.length
        ? `${builtins.join('\n')}\n\nCustom commands (from .catalase/commands/):\n${customList.join('\n')}`
        : builtins.join('\n');
      appendAssistantDelta(`Available commands:\n${lines}`);
      currentAssistantBubble = null;
      clearInput();
      return;
    }

    // /effort [level]: sets the reasoning-effort dropdown by name instead of
    // requiring a click -- only meaningful for models that support it
    // (effortLevelEl is hidden for ones that don't, same gate the dropdown
    // itself already uses). No argument reports the current level/status,
    // matching Claude Code's own /effort with no argument.
    const effortMatch = text.match(EFFORT_PATTERN);
    if (effortMatch) {
      appendUserMessage(text);
      startAssistantBubble();
      const requested = (effortMatch[1] || '').trim().toLowerCase();
      if (effortLevelEl.hidden) {
        appendAssistantDelta('The selected model doesn\'t support adjustable reasoning effort.');
      } else if (!requested || requested === 'status') {
        appendAssistantDelta(`Current effort level: ${effortLevelEl.value || 'default'}.`);
      } else if (!['low', 'medium', 'high'].includes(requested)) {
        appendAssistantDelta(`"${requested}" isn't a valid effort level — use low, medium, or high.`);
      } else {
        effortLevelEl.value = requested;
        appendAssistantDelta(`Effort level set to ${requested}.`);
      }
      currentAssistantBubble = null;
      clearInput();
      return;
    }

    // Custom slash commands (Claude Code VS Code extension parity gap):
    // '/name rest of text' expands to the matching .catalase/commands/
    // name.md template, substituting $ARGUMENTS with whatever followed the
    // command name -- only in what's sent to the model, same "bubble shows
    // what was typed" principle as everything else here. Checked after the
    // built-in /remember, /usage handlers above (both return early) so a
    // custom command can't shadow a built-in of the same name.
    function expandCustomCommand(rawText) {
      const match = rawText.match(CUSTOM_COMMAND_PATTERN);
      if (!match) return rawText;
      const command = customCommands.get(match[1].toLowerCase());
      if (!command) return rawText;
      const args = match[2] || '';
      // Function replacement, not a string: a string replacement interprets
      // `$&`, `$1`, `` $` `` etc. in the *user's arguments* as replacement
      // patterns, so typing "/echo $&" silently sent "$ARGUMENTS" to the
      // model instead of "$&" (found by the boundary-condition sweep).
      return command.template.replace(/\$ARGUMENTS/g, () => args);
    }

    const btwMatch = text.match(BTW_PATTERN);
    pendingSideQuestion = !!btwMatch;
    // @terminal reference: expanded into the actual recent-output buffer
    // only in the text sent to the model, never in what's shown in the
    // user's own chat bubble (appendUserMessage below still renders the
    // literal typed "@terminal" token) -- same "bubble shows what was
    // typed" principle the support-mode template already follows.
    function expandTerminalMention(rawText) {
      if (!getTerminalOutput || !/@terminal\b/i.test(rawText)) return rawText;
      const recentOutput = getTerminalOutput() || '(terminal has no recent output)';
      return rawText.replace(/@terminal\b/gi, `\n\nRecent terminal output:\n\`\`\`\n${recentOutput}\n\`\`\`\n`);
    }
    // The support-mode template shapes what the model receives, but the
    // bubble shows what the user actually typed — echoing the expanded
    // template back at them would bury their own question in boilerplate.
    const outgoingMessage = expandTerminalMention(applySupportMode(expandCustomCommand(btwMatch ? btwMatch[1] : text)));

    pendingLiveTurnBubble = appendUserMessage(text, { sideQuestion: pendingSideQuestion, images: attachedImages });
    startAssistantBubble();
    startNarration(pendingSideQuestion ? 'side-question' : null);
    announceForScreenReader('Claude is working.');

    // Privacy: local-only mode overrides the dropdown selection entirely —
    // checked before the BYOK key lookup below so a cloud model never even
    // triggers a key fetch while this is on. A coding-plan CLI provider
    // (Claude Code, Copilot, Codex, Gemini CLI, Qwen Code, Amazon Q,
    // opencode) has no BYOK `provider` (auth is the CLI's own session, not
    // a stored key) but is still a real network call out to that vendor —
    // must be caught here too, or privacy mode would silently let it
    // through the same way a genuinely local Ollama model does.
    const isCloudModel = Boolean(selectedModel.provider) || isCliSubscriptionModelId(selectedModel.id);
    const effectiveModel = localOnlyMode && isCloudModel
      ? { id: LOCAL_ONLY_FALLBACK_MODEL, provider: null }
      : selectedModel;
    if (localOnlyMode && isCloudModel) {
      appendAssistantDelta(`[privacy] Local-only mode is on — using ${LOCAL_ONLY_FALLBACK_MODEL} instead of ${selectedModel.id}.\n`);
    }

    // BYOK: for a cloud model, every *configured* provider's key is sent
    // (not just the selected model's provider) so the backend's fallback
    // chain can actually try a different provider on failure — see
    // litellm_adapter.py::stream_completion_with_fallback. Keys never sit
    // in renderer state longer than building this one outgoing message.
    //
    // v0.0.5-alpha (multi-account): the SELECTED model may carry an
    // accountId (one row per model x account in the picker); that specific
    // account's key goes under its provider slot, so the backend's primary
    // call hits the account the user intentionally picked. Fallback providers
    // still send their first-configured-account key (same shape as before).
    const apiKeys = {};
    let accountId = null;
    // v0.0.6-alpha: CLI coding-plan profile home-dir lookup. For a model row
    // carrying cliProviderId + cliProfileId (claude-code-cli expansion in
    // modelSelector.js), ask main for that profile's sandboxed HOME dir so
    // the backend can spawn `claude` with HOME/USERPROFILE pointing at it.
    // Null for every other model and for the synthetic "default" profile
    // (where HOME is just the real user HOME — no override needed).
    let cliProfileHome = null;
    let cliProfileId = null;
    if (effectiveModel.cliProviderId && effectiveModel.cliProfileId) {
      cliProfileId = effectiveModel.cliProfileId;
      if (cliProfileId !== 'default') {
        try {
          const r = await window.catalase?.cliProfiles?.getHomeDir?.(effectiveModel.cliProviderId, cliProfileId);
          if (r?.ok && r.homeDir) cliProfileHome = r.homeDir;
        } catch { /* silent — backend falls back to inherited env */ }
      }
    }
    if (effectiveModel.provider) {
      const accounts = (await window.catalase.settings.listKeyAccounts()) || {};
      const provAccounts = (accounts[effectiveModel.provider] || []).filter((a) => a.configured);
      if (!provAccounts.length) {
        appendAssistantDelta(
          `\n[MISSING_API_KEY] No API key configured for ${effectiveModel.provider}.\nOpen Settings and add a key, or switch to a local Ollama model.`
        );
        currentAssistantBubble = null;
        setStatusPose('connected');
        return;
      }
      // If the selected model row has an accountId, honour it; otherwise
      // fall back to the provider's first account (one-account users and
      // legacy callers both land here identically).
      accountId = effectiveModel.accountId || provAccounts[0].id;
      apiKeys[effectiveModel.provider] = await window.catalase.settings.getKeyForRequest(effectiveModel.provider, accountId);
      // Fallback providers: send first-account key for any OTHER provider
      // that has at least one configured account.
      for (const [provider, list] of Object.entries(accounts)) {
        if (provider === effectiveModel.provider) continue;
        const first = (list || []).find((a) => a.configured);
        if (first) apiKeys[provider] = await window.catalase.settings.getKeyForRequest(provider, first.id);
      }
    }

    const agentMode = isAgentModeSelected();
    setActivity(currentSessionId, startActivity({ kind: agentMode ? 'agent-chat' : 'chat', label: text.length > 60 ? `${text.slice(0, 60)}…` : text }));

    if (agentMode) {
      const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
      // Two distinct refusal cases: no folder at all (root == sentinel), or
      // a folder IS open but chat is toggled to the default/global context.
      // Agent mode edits real files, so it must never run against the
      // global store -- and with the toggle ON the user's actual intent is
      // "chat without touching the project", so silently agent-editing the
      // open project behind their back would betray the toggle.
      if (isInGlobalChatContext() && getRealWorkspaceRoot && getRealWorkspaceRoot()) {
        appendAssistantDelta('\n[agent] Agent mode works on your open project, but chat is currently switched to the 💬 Default context (your open folder is untouched).\nSwitch back to the project context (💬 button in the toolbar) to use Agent mode here.');
        currentAssistantBubble = null;
        getActivity(currentSessionId)?.fail('agent mode blocked in default-chat context');
        setActivity(currentSessionId, null);
        clearInput();
        return;
      }
      if (!workspaceRoot || workspaceRoot === GLOBAL_WORKSPACE_ROOT) {
        appendAssistantDelta('\n[BAD_REQUEST] Agent mode requires an open workspace.\nOpen a folder first.');
        currentAssistantBubble = null;
        getActivity(currentSessionId)?.fail('no workspace open');
        setActivity(currentSessionId, null);
        clearInput();
        return;
      }
      currentAssistantBubble = null; // agent responses render their own bubbles/cards per event, not one streamed bubble
      // thinking is captured here so a Plan-mode Execute re-send (which
      // rebuilds the message from lastAgentMessage) carries the same flag
      // the plan was drafted under, instead of silently dropping it.
      const thinkingEnabled = thinkingLabelEl.hidden ? false : thinkingEnabledEl.checked;
      lastAgentMessage = { text, model: effectiveModel.id, apiKeys, thinking: thinkingEnabled, accountId, cliProfileHome, cliProfileId };
      ws.send(
        JSON.stringify({
          type: 'agent_chat',
          message: expandTerminalMention(expandCustomCommand(text)),
          model: effectiveModel.id,
          api_keys: apiKeys,
          account_id: accountId,
          cli_profile_id: cliProfileId,
          cli_profile_home: cliProfileHome,
          root: workspaceRoot,
          session_id: currentSessionId,
          permission_mode: resolvePermissionMode(),
          effort: effortLevelEl.hidden ? null : (effortLevelEl.value || null),
          thinking: thinkingEnabled,
        })
      );
    } else {
      ws.send(
        JSON.stringify({
          type: 'chat',
          message: outgoingMessage,
          model: effectiveModel.id,
          api_keys: apiKeys,
          account_id: accountId,
          cli_profile_id: cliProfileId,
          cli_profile_home: cliProfileHome,
          images: attachedImages,
          budget_cap: costMeter.getBudgetCap(),
          root: getWorkspaceRoot && getWorkspaceRoot(),
          session_id: currentSessionId,
          local_only: localOnlyMode,
          side_question: pendingSideQuestion,
          effort: effortLevelEl.hidden ? null : (effortLevelEl.value || null),
          thinking: thinkingLabelEl.hidden ? false : thinkingEnabledEl.checked,
        })
      );
    }
    clearInput();
  }

  // Busy gate: a send on a session that already has a turn in flight does
  // not start a second turn (the backend holds a per-session_id lock, so it
  // would only block anyway). It becomes context for the turn that is
  // already running. This is the only owner of Enter/Send while busy --
  // catalase-extras.js used to intercept the same keystroke in the capture
  // phase for its own queue and cancel this handler outright.
  formEl.addEventListener('submit', (event) => {
    event.preventDefault();
    const sessionId = currentSessionId;
    if (!isSessionBusy(sessionId)) {
      submitCurrentInput(event);
      return;
    }
    // Enter while the current turn is in flight: add the text as context to
    // the running turn (there is no Inject/Queue button pair any more --
    // injecting IS the default). The backend buffers it per session and the
    // agent loop drains it before its next LLM call, so a long agentic turn
    // picks it up mid-flight rather than only on the following turn.
    const text = inputEl.value.trim();
    if (!text) return;
    injectContext(text);
    clearInput();
  });

  connect();

  function renderHistoryTurns(turns) {
    for (const turn of turns) {
      if (turn.role === 'user') {
        appendUserMessage(turn.content, { turnId: turn.turn_id });
      } else if (turn.role === 'tool') {
        renderHistoryToolTurn(turn);
      } else {
        startAssistantBubble();
        appendAssistantDelta(turn.content);
        currentAssistantBubble = null;
      }
    }
  }

  // A persisted tool call (see main.py's turn_log): renders as a compact,
  // collapsed record of what the agent did -- NOT as a live tool-call card.
  // The real cards carry Accept/Reject controls and diff editors tied to an
  // in-flight WebSocket round trip; replaying those from history would show
  // buttons that can do nothing. What a resumed session needs is the record:
  // what ran, on what, and whether it succeeded. Content is JSON written by
  // the backend ({name, arguments, ok, detail}); a malformed/legacy row
  // falls back to showing the raw content rather than dropping it.
  function renderHistoryToolTurn(turn) {
    let name = 'tool call';
    let ok = true;
    let detail = '';
    try {
      const parsed = JSON.parse(turn.content);
      name = parsed.name || name;
      ok = parsed.ok !== false;
      detail = [typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments), parsed.detail]
        .filter(Boolean)
        .join('\n');
    } catch {
      detail = turn.content;
    }
    const row = document.createElement('div');
    row.className = `chat-tool-history ${ok ? 'chat-tool-history-ok' : 'chat-tool-history-failed'}`;
    row.title = detail;
    row.innerHTML = `
      <span class="chat-tool-history-icon">${ok ? '🔧' : '⚠️'}</span>
      <span class="chat-tool-history-name">${escapeHtml(name)}</span>
      <span class="chat-tool-history-status">${ok ? 'ran' : 'failed'}</span>
    `;
    row.addEventListener('click', () => {
      const existing = row.querySelector('.chat-tool-history-detail');
      if (existing) {
        existing.remove();
      } else {
        const pre = document.createElement('pre');
        pre.className = 'chat-tool-history-detail';
        pre.textContent = detail || '(no detail recorded)';
        row.appendChild(pre);
      }
    });
    messagesEl.appendChild(row);
  }

  // Finds the highest data-turn-id currently rendered -- the target
  // /fork and /rewind operate on when invoked as slash commands rather
  // than from a specific bubble's hover menu. A live-streamed reply's own
  // user bubble only gets its real turn-id retroactively once the backend
  // persists the turn (see pendingLiveTurnBubble's own comment elsewhere in
  // this file) -- querying the DOM at call time, not caching, means this
  // always reflects whichever turns have actually been tagged by then.
  function getLastTurnId() {
    const tagged = [...messagesEl.querySelectorAll('.chat-bubble[data-turn-id]')];
    if (!tagged.length) return null;
    return Math.max(...tagged.map((b) => Number(b.dataset.turnId)));
  }

  // Checkpoints/rewind (Claude Code VS Code extension parity gap): hovering
  // a user-turn bubble reveals Fork/Rewind/Rewind & Fork actions targeting
  // that turn, mirroring Claude Code's own per-message rewind menu. Built
  // as a floating row appended to the bubble on first hover rather than
  // always-rendered markup, since it would otherwise clutter every bubble
  // in a long conversation.
  function attachCheckpointHoverActions(bubble) {
    let actionsEl = null;
    bubble.addEventListener('mouseenter', () => {
      if (actionsEl) return;
      actionsEl = document.createElement('div');
      actionsEl.className = 'chat-checkpoint-actions';
      actionsEl.innerHTML = `
        <button type="button" data-action="fork" title="Start a new conversation branch from here, keeping current files">Fork</button>
        <button type="button" data-action="rewind" title="Revert files and conversation to this point">Rewind</button>
      `;
      bubble.appendChild(actionsEl);
      actionsEl.querySelector('[data-action="fork"]').addEventListener('click', () => forkFromTurn(Number(bubble.dataset.turnId)));
      actionsEl.querySelector('[data-action="rewind"]').addEventListener('click', () => rewindToTurn(Number(bubble.dataset.turnId)));
    });
    bubble.addEventListener('mouseleave', () => {
      actionsEl?.remove();
      actionsEl = null;
    });
  }

  function appendCheckpointSummaryBubble(text) {
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble chat-bubble-assistant chat-checkpoint-summary';
    bubble.textContent = text;
    messagesEl.appendChild(bubble);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  async function rewindToTurn(turnId) {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot) return;
    if (!window.confirm('Revert files and conversation to this point? Changes made after this message will be undone.')) return;
    setStatusPose('rewinding');
    try {
      const data = await sendWsRequest(
        { type: 'rewind_to_turn', root: workspaceRoot, session_id: currentSessionId, turn_id: turnId, mode: 'both' },
        'rewind_result'
      );
      if (data.failed) {
        appendCheckpointSummaryBubble(`Reverted ${data.reverted_call_ids.length} change(s); stopped before "${data.failed.call_id}" failed: ${data.failed.error}. Retrying rewind will pick up where it left off.`);
      } else {
        const skippedNote = data.skipped_call_ids.length ? ` (${data.skipped_call_ids.length} action(s) had nothing to revert, e.g. shell commands)` : '';
        appendCheckpointSummaryBubble(`Reverted ${data.reverted_call_ids.length} change(s)${skippedNote}.${data.conversation_truncated ? ' Conversation rewound to this point.' : ''}`);
      }
      if (data.conversation_truncated) {
        for (const b of [...messagesEl.querySelectorAll('.chat-bubble[data-turn-id]')]) {
          if (Number(b.dataset.turnId) > turnId) b.remove();
        }
      }
    } catch (err) {
      appendCheckpointSummaryBubble(`Rewind failed: ${err.message}`);
    } finally {
      setStatusPose('connected');
    }
  }

  async function forkFromTurn(turnId) {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot) return;
    const revertFiles = window.confirm('Also revert files to this point in the new branch? Cancel forks the conversation only, keeping current files.');
    setStatusPose('forking');
    try {
      const newSessionId = crypto.randomUUID();
      const data = await sendWsRequest(
        {
          type: 'fork_from_turn', root: workspaceRoot, session_id: currentSessionId,
          turn_id: turnId, new_session_id: newSessionId, mode: revertFiles ? 'both' : 'code_only',
        },
        'fork_created'
      );
      await switchToSession(data.session_id);
      appendCheckpointSummaryBubble(`Forked into a new conversation${revertFiles ? ' and reverted files to this point' : ''}.`);
      onSessionsChanged && onSessionsChanged();
    } catch (err) {
      appendCheckpointSummaryBubble(`Fork failed: ${err.message}`);
    } finally {
      setStatusPose('connected');
    }
  }

  // Multiple concurrent conversations (Claude Code VS Code extension parity
  // gap): switches the single chat panel's active session in place, rather
  // than instantiating a second panel/connection -- chatPanel.js already
  // threads all state through one `ws` and one set of closures, and every
  // chat/agent_chat request already carries session_id explicitly per
  // message, so no new wire-level multiplexing is needed; only the
  // in-memory transcript and currentSessionId need to change. Unlike
  // restoreHistory's consent banner (for the *silent first-launch* replay
  // concern), switching sessions is an explicit user action from the
  // session browser, so history renders immediately.
  async function switchToSession(sessionId) {
    const workspaceRoot = getWorkspaceRoot && getWorkspaceRoot();
    if (!workspaceRoot) return;
    const myGeneration = ++sessionSwitchGeneration;
    currentSessionId = sessionId;
    window.__catalaseSessionId = currentSessionId;
    localStorage.setItem(`catalase.sessionId.${workspaceRoot}`, sessionId);
    messagesEl.innerHTML = '';
    currentAssistantBubble = null;
    sessionRestoreBannerEl.hidden = true;
    // Real concurrent multi-agent execution: switching sessions does NOT
    // cancel whatever backend turn is still running for the session being
    // switched away from -- that would defeat the point of concurrency,
    // and nothing here ever did that even before this change. What
    // switching TO a session must do that it didn't before: if that
    // session has a turn genuinely in flight right now (tracked in
    // activityBySession from events that arrived while it wasn't
    // displayed), reflect that immediately rather than showing a
    // deceptively idle status until the next event happens to arrive.
    if (getActivity(sessionId)) {
      setStatusPose('agent-working');
    }
    try {
      const res = await fetch(
        `http://127.0.0.1:7432/session/history?root=${encodeURIComponent(workspaceRoot)}&session_id=${encodeURIComponent(sessionId)}&limit=200`
      );
      const data = await res.json();
      // Stale response guard: if another switchToSession ran while this
      // fetch was in flight, myGeneration is no longer the latest -- painting
      // these turns now would overwrite the newer session's transcript even
      // though currentSessionId has already moved past sessionId.
      if (myGeneration !== sessionSwitchGeneration) return;
      renderHistoryTurns(data.turns || []);
    } catch {
      // Best-effort: an unreachable backend leaves the panel empty for this
      // session rather than blocking the switch itself.
    }
  }

  let onSessionsChanged = null; // set via the returned handle, called after any action that changes the session list (fork, create)

  // Session restore (spec E2E-05 + UX-08: "non-blocking, dismissible in
  // one click, never runs automatically without consent"). Resolves this
  // workspace's persisted session id (so a real app restart actually finds
  // prior history — see getOrCreateSessionId's comment on the bug this
  // fixes), checks whether any turns exist, and — only if they do — shows
  // a banner instead of silently replaying them into the message list.
  // Nothing is rendered until the user clicks Resume.
  // Returns whether a restore banner was actually shown, so main.js can
  // skip the separate VCM snapshot banner check when this one already has
  // something to offer — two independent "restore your previous state?"
  // banners stacking on one folder-open read as duplicated/confusing UI
  // (user report, 2026-09-11: real chat history + an experimental VCM
  // snapshot both firing unconditionally on every open). Chat history is
  // the more substantive, non-experimental restore path, so it takes
  // priority; VCM only gets a banner when there is no session to restore.
  async function restoreHistory(workspaceRoot) {
    // Called with null at startup when no folder is open (see main.js) --
    // falls back to GLOBAL_WORKSPACE_ROOT, same as every other call site in
    // this file, so chat history persists and restores even with no project
    // selected instead of staying on an ephemeral, never-saved session id.
    // Explicit root (the folder-open path in main.js) wins; null means
    // "resolve via the shared chat context" -- which honors the 💬
    // Default-chat toggle, not just the no-folder fallback.
    const root = workspaceRoot || getWorkspaceRoot();
    currentSessionId = getOrCreateSessionId(root);
    window.__catalaseSessionId = currentSessionId;
    sessionRestoreBannerEl.hidden = true;
    // When called with an explicit root (the folder-switch path in main.js),
    // clear the current transcript so the previous folder's messages don't
    // persist visually. applyChatContext already does this for context-toggle
    // switches; this covers the folder-open direction where resetToProject-
    // ForFolderOpen is a no-op (already in 'project' mode) and onChatContext-
    // Changed therefore never fires. Also bump sessionSwitchGeneration so any
    // in-flight fetch for the old folder's history can't paint stale content,
    // and notify the session history panel so its list refreshes to the new
    // folder's conversations.
    if (workspaceRoot) {
      ++sessionSwitchGeneration;
      messagesEl.innerHTML = '';
      currentAssistantBubble = null;
      if (onSessionsChanged) onSessionsChanged();
    }
    if (workspaceRoot) refreshCustomCommands(); // project-scoped; nothing to load globally
    try {
      // Routed through httpRelay, NOT a bare fetch(). Found live
      // (2026-10-12): a bare renderer fetch() here can hang forever under
      // startup concurrency (never resolves OR rejects -- see
      // main/httpRelay.js's header RCA), and renderer/src/main.js's
      // setOnFolderOpened callback USED to `await` this call, so the hang
      // silently killed everything after it in that callback -- the VCM
      // restore check and, critically, repo-map indexing. That is what made
      // "switching folders" look broken and left "Indexing workspace" stuck.
      // The relay carries a hard 15s timeout, so this always settles.
      const res = await window.catalase.httpRelay.request(
        `/session/history?root=${encodeURIComponent(root)}&session_id=${encodeURIComponent(currentSessionId)}`
      );
      if (!res || !res.ok || !res.json) return false;
      const turns = res.json.turns || [];
      if (turns.length === 0) return false;

      const firstUserTurn = turns.find((t) => t.role === 'user');
      const preview = firstUserTurn ? firstUserTurn.content.slice(0, 80) : '';
      const scopeLabel = workspaceRoot ? 'for this workspace' : '(no project open)';
      sessionRestoreTextEl.textContent = `A previous session (${turns.length} messages) is available ${scopeLabel}. "${preview}${preview.length >= 80 ? '…' : ''}"`;
      sessionRestoreResumeBtn.onclick = () => {
        sessionRestoreBannerEl.hidden = true;
        renderHistoryTurns(turns);
      };
      sessionRestoreDismissBtn.onclick = () => {
        sessionRestoreBannerEl.hidden = true;
      };
      sessionRestoreBannerEl.hidden = false;
      return true;
    } catch {
      // Non-fatal — history restore is best-effort UX, not a hard
      // requirement (matches costMeter's same posture on backend errors).
      return false;
    }
  }

  // Shows the VCM restore prompt text as a visible assistant-style bubble
  // (spec UX-08: consent-gated, and the injection must be visible, not a
  // silent prepend to the user's next real message) — the user sees
  // exactly what context was added and can continue the conversation from
  // there.
  function injectRestorePrompt(promptText, pngDataUrl) {
    startAssistantBubble();
    // Vision-capable models get the actual snapshot image attached the same
    // way a user-attached image works (pendingAttachments -> attachedImages
    // at submit time) -- this is genuine cross-session continuity (the
    // dependency-graph PNG rides along with the user's next message), not a
    // claim about expanding any model's fixed context window. Local Ollama
    // models and the CLI providers that reject images (same set
    // IMAGES_NOT_SUPPORTED already guards at submit time) just keep the
    // existing text-only restore -- unchanged behavior for them.
    const canAttachImage = Boolean(selectedModel.provider) || (isCliSubscriptionModelId(selectedModel.id) && selectedModel.id.startsWith('claude-code-cli'));
    if (pngDataUrl && canAttachImage) {
      pendingAttachments.push({ name: 'vcm-snapshot.png', dataUrl: pngDataUrl });
      renderAttachments();
      appendAssistantDelta(`[VCM restore — experimental]\n${promptText}\n\n(Project snapshot image attached — will be sent with your next message.)`);
    } else {
      appendAssistantDelta(`[VCM restore — experimental]\n${promptText}`);
    }
    currentAssistantBubble = null;
  }

  // Code references (spec Agent Interaction Model): Alt+K in the Monaco
  // editor inserts a `filename.ext:L10-L25` token at the current cursor
  // position in the chat input — same insertion mechanics as an @-mention
  // token (main.js owns the keybinding + selection range; this just does
  // the text-splice + refocus, matching insertMentionToken's shape).
  function insertCodeReference(referenceText) {
    const cursor = inputEl.selectionStart;
    const before = inputEl.value.slice(0, cursor);
    const after = inputEl.value.slice(cursor);
    const token = `\`${referenceText}\` `;
    inputEl.value = before + token + after;
    const newCursor = before.length + token.length;
    inputEl.setSelectionRange(newCursor, newCursor);
    autoGrowInput();
    inputEl.focus();
  }

  // Right-click "Explain function" (spec E2E-03 / UX-05): sets the chat
  // input to a pre-built prompt and submits through the exact same code
  // path as a real typed-and-Enter message — no separate send logic to
  // keep in sync with the normal submit handler (BYOK key lookup, agent
  // mode branching, /remember and /btw slash-command checks, etc. all
  // still apply exactly as they would for anything else typed here).
  function submitPrefilledMessage(text) {
    inputEl.value = text;
    formEl.requestSubmit();
  }

  return {
    close: () => ws && ws.close(),
    restoreHistory,
    injectRestorePrompt,
    insertCodeReference,
    submitPrefilledMessage,
    focusInput: () => inputEl.focus(),
    // Effective chat context (💬 Default-chat toggle): tests and callers can
    // read the active root and flip the toggle programmatically.
    getChatContextRoot: () => getWorkspaceRoot(),
    setChatContext: (mode) => { setChatContextMode(mode); },
    // main.js calls this right after a folder opens/closes -- the toggle
    // button's "is there a project to toggle to" state depends on
    // getRealWorkspaceRoot(), which chatPanel only ever reads reactively
    // (on click, on context-mode change); nothing here proactively observes
    // fileTree's own root changing, so without this explicit nudge the
    // button can keep showing stale "no folder open" text after a folder
    // opens (found live: resetToProjectForFolderOpen() is a no-op when the
    // mode was already 'project', which is the common case on first open --
    // so onChatContextChanged's listeners, the ONLY other thing that calls
    // syncContextButton(), never fire).
    syncChatContext: () => { syncContextButton(); },
    setPrivacyMode: (enabled) => {
      localOnlyMode = enabled;
    },
    setDefaultBudgetCap: (cap) => costMeter.setBudgetCap(cap),
    // Multi-session / session-history-browser surface: switchToSession
    // drives the panel to display a different conversation; sendWsRequest
    // is exposed so sessionHistoryPanel.js can drive list/create/rename/
    // archive over this same connection instead of opening its own.
    switchToSession,
    sendWsRequest,
    getCurrentSessionId: () => currentSessionId,
    setOnSessionsChanged: (fn) => {
      onSessionsChanged = fn;
    },
    // Agent Office panel (pixel-agents-style "watch your agent" view):
    // subscribes to the exact agent-mode event stream this panel already
    // parses, via AGENT_EVENT_TYPES broadcast above, rather than opening a
    // second WebSocket connection or re-implementing message parsing.
    // Returns an unsubscribe function, same convention as the IPC listener
    // helpers elsewhere in this app (e.g. window.catalase.terminal.onData).
    onAgentEvent: (fn) => {
      agentEventListeners.add(fn);
      return () => agentEventListeners.delete(fn);
    },
    // Fires on EVERY setStatusPose() call, agent-mode or plain chat --
    // see statusPoseListeners comment above for why this had to be
    // separate from onAgentEvent (a plain chat turn never emits any
    // agent-mode event type, so Agent Office had no way to know one was
    // running at all).
    onStatusPose: (fn) => {
      statusPoseListeners.add(fn);
      return () => statusPoseListeners.delete(fn);
    },
    // Real concurrent multi-agent execution, Phase 3 (Agent Office
    // N-character visualization): "how many agents are really running"
    // is derived directly from activityBySession (Phase 2) rather than
    // agentOfficePanel.js re-deriving it from raw events a second time --
    // any session with a non-null activity handle has a turn genuinely
    // in flight right now.
    getActiveSessionIds: () => [...activityBySession.entries()].filter(([, activity]) => activity != null).map(([sessionId]) => sessionId),
    getSelectedModel: () => selectedModel,
    // Test hook: renders a real tool-call-card from a synthetic proposal,
    // exercising the exact same rendering code a live tool_call_proposed
    // WebSocket message would — including the real Monaco diff editor —
    // without depending on a local model's tool-calling latency/reliability
    // to actually invoke write_file within a test timeout.
    __renderToolCallCardForTest: renderToolCallCard,
    // Test hook: pushes a synthetic event through the exact same
    // agentEventListeners fan-out real WebSocket messages use, so QA/smoke
    // scripts can drive agentOfficePanel.js's real pose state machine
    // without a live agent turn or a second, parallel simulation path.
    __emitAgentEventForTest: (data) => {
      for (const listener of agentEventListeners) listener(data);
    },
  };
}
