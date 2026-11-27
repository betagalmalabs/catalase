// Catalase — BYOK Settings panel.
// Lets a user add/test provider API keys entirely through UI — no JSON/YAML
// editing (spec UX-02, Section 15 Quality Bar). Keys never touch this file
// or any renderer state beyond a masked display string; the real value is
// written straight to the main process's safeStorage-backed store and only
// re-enters memory momentarily to attach to an outgoing chat/test request.
import { startActivity } from './activityLog.js';
import { backendChoiceView } from './ollamaSetupLogic.js';
import { OLLAMA_MODELS_CHANGED_EVENT, CODING_PLANS_CHANGED_EVENT, createTaskModelSelector } from './modelSelector.js';

const TASK_ROUTING_TYPES = [
  { id: 'chat', label: 'Chat (when "Auto" is selected)' },
  { id: 'commit_message', label: 'Commit messages' },
  { id: 'pr_description', label: 'PR title/body/changelog' },
  { id: 'explain_diff', label: 'Explain diff' },
  { id: 'code_review', label: 'Code review' },
];

const PROVIDER_LABELS = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (GPT)',
  google: 'Google AI (Gemini)',
  // These are deliberately two separate rows/storage slots, not one --
  // Zhipu/Z.ai ships two billing surfaces on two different hosts (plain
  // pay-as-you-go vs. the Coding Plan subscription), and a key valid on one
  // returns "insufficient balance" on the other even though it's genuinely
  // valid. They used to share one slot, so saving either key silently
  // broke the other -- real bug found live 2026-09-13 (user: "GLM key &
  // GLM Coding plan do they have same path in setting?").
  zhipu: 'Zhipu AI (GLM-4) — pay-as-you-go',
  zhipu_coding_plan: 'Zhipu AI (GLM-4) — Coding Plan',
  openrouter: 'OpenRouter',
  // litellm routes both natively (groq/<model>, xai/<model>) — no api_base
  // override needed (see litellm_adapter.py PROVIDER_PREFIXES). Their model
  // rows come from live discovery (provider's own /models endpoint) once a
  // key is saved, so nothing has to be hardcoded per model here.
  groq: 'Groq',
  xai: 'xAI (Grok)',
};

// Explanatory subtext for any provider slot that's easy to confuse with a
// visually-similar sibling slot (currently only the two Zhipu rows above --
// found live via a user report: a coding-plan key saved into the wrong,
// near-identical row correctly does nothing, which reads as "the feature is
// broken" rather than "wrong row"). Keyed by settings_provider id so a
// future paired provider (e.g. a second vendor with both a metered and a
// coding-plan key) can add one more entry here instead of a special case.
const PROVIDER_PAIR_HINTS = {
  zhipu: 'Your regular Zhipu API billing. NOT the same as a Coding Plan key below — a coding-plan key saved here will not work.',
  zhipu_coding_plan: 'Only THIS key powers the GLM models in the chat Model dropdown\'s "Cloud (Subscription)" group.',
};

export function createSettingsPanel(container, { onEditorPrefsChanged, onPrivacyModeChanged, onDefaultBudgetChanged, onOpenMarketplace } = {}) {
  container.innerHTML = `
    <div class="settings-panel" id="settings-panel" hidden>
      <div class="settings-header">
        <span>Settings</span>
        <button type="button" id="settings-close">×</button>
      </div>

      <div class="settings-header"><span>Stay updated</span></div>
      <div class="settings-body" id="newsletter-body"></div>

      <!-- v0.0.7-alpha: unified Accounts section. API-key providers and the
           Claude Code (Pro/Max) CLI subscription all live under one header
           with the same visual pattern (provider block + rows + "+ Add
           another" button) so the user sees ONE place for every signed-in
           identity. Previously Claude Code sat four sections below API Keys,
           which read as "these are unrelated" when they're the same concept
           (one more account the chat can route to). -->
      <div class="settings-header"><span>API Keys &amp; Accounts</span></div>
      <div class="settings-row-status settings-section-intro">A saved key or signed-in account appears automatically in the chat's Model dropdown — no restart needed. Each provider can hold multiple named accounts (personal + work, pay-as-you-go + coding plan, etc.) — pick which one each message uses from the Model dropdown.</div>
      <div class="settings-body" id="settings-body"></div>
      <div class="settings-body" id="claude-code-cli-body"></div>

      <div class="settings-header"><span>Editor</span></div>
      <div class="settings-body" id="editor-prefs-body"></div>

      <div class="settings-header"><span>Privacy</span></div>
      <div class="settings-body" id="privacy-prefs-body"></div>

      <div class="settings-header"><span>Budget</span></div>
      <div class="settings-body" id="budget-prefs-body"></div>

      <div class="settings-header"><span>Conversation history</span></div>
      <div class="settings-body" id="history-prefs-body"></div>

      <div class="settings-header"><span>Keybindings</span></div>
      <div class="settings-body" id="keybindings-body"></div>

      <div class="settings-header"><span>Model routing</span></div>
      <div class="settings-body" id="model-routing-body"></div>

      <div class="settings-header"><span>Local inference backend</span></div>
      <div class="settings-body" id="inference-backend-body"></div>

      <div class="settings-header"><span>Local Models (Ollama)</span></div>
      <div class="settings-body" id="ollama-body"></div>

      <div class="settings-header"><span>Coding Plans (Subscription)</span></div>
      <div class="settings-row-status settings-section-intro">Providers billed by a flat subscription instead of per-token. CLI-based ones (Claude Code, Copilot, etc.) are detected automatically once installed and signed in. API-key-based ones (currently GLM/Z.ai) need the matching key saved above in API Keys — specifically the "Coding Plan" row, not the plain pay-as-you-go row.</div>
      <div class="settings-body" id="coding-plans-body"></div>

      <div class="settings-header"><span>About</span></div>
      <div class="settings-body" id="about-body"></div>
    </div>
  `;

  const panelEl = container.querySelector('#settings-panel');
  const bodyEl = container.querySelector('#settings-body');
  const editorPrefsBodyEl = container.querySelector('#editor-prefs-body');
  const privacyPrefsBodyEl = container.querySelector('#privacy-prefs-body');
  const budgetPrefsBodyEl = container.querySelector('#budget-prefs-body');
  const historyPrefsBodyEl = container.querySelector('#history-prefs-body');
  const keybindingsBodyEl = container.querySelector('#keybindings-body');
  const modelRoutingBodyEl = container.querySelector('#model-routing-body');
  const inferenceBackendBodyEl = container.querySelector('#inference-backend-body');
  const ollamaBodyEl = container.querySelector('#ollama-body');
  const claudeCodeCliBodyEl = container.querySelector('#claude-code-cli-body');
  const codingPlansBodyEl = container.querySelector('#coding-plans-body');
  const closeBtn = container.querySelector('#settings-close');

  // ---- Cache + silent background refresh -------------------------------
  // The environment checks (inference backend, Ollama, Claude Code CLI,
  // coding plans) used to run from scratch on every open, so the panel
  // showed "checking…" for a moment each time. Now the last known answer is
  // painted immediately (from memory, or from localStorage after a restart)
  // and a background fetch revalidates it: the UI only changes if the fresh
  // answer differs, so a correct cache is invisible and a stale one is
  // corrected in place. API keys are never cached here (only the masked
  // configured flag is read live from the main process).
  const CACHE_STORAGE_KEY = 'catalase.settingsCache.v1';
  const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const BACKEND = 'http://127.0.0.1:7432';
  let cacheStore = null;
  const inflight = new Map();
  const painted = {}; // signature of what the DOM currently shows, per cache key

  function loadCacheStore() {
    if (cacheStore) return cacheStore;
    cacheStore = {};
    try {
      const parsed = JSON.parse(localStorage.getItem(CACHE_STORAGE_KEY) || '{}');
      const now = Date.now();
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.ts === 'number' && now - v.ts < CACHE_MAX_AGE_MS) cacheStore[k] = v;
      }
    } catch { /* storage unavailable or corrupt: start empty */ }
    return cacheStore;
  }
  function cacheGet(key) { return loadCacheStore()[key]?.data ?? null; }
  function cacheSet(key, data) {
    loadCacheStore()[key] = { ts: Date.now(), data };
    try { localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(cacheStore)); } catch { /* best effort */ }
  }
  // Fetch JSON, store it in the cache, and share one request between
  // overlapping callers (rapid open/close, Recheck while a refresh runs).
  function refreshCached(key, path) {
    if (inflight.has(key)) return inflight.get(key);
    const promise = (async () => {
      try {
        const res = await fetch(`${BACKEND}${path}`);
        if (!res.ok) return null;
        const data = await res.json();
        cacheSet(key, data);
        return data;
      } catch {
        return null;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, promise);
    return promise;
  }

  // ---- Collapsible sections --------------------------------------------
  // Which sections are OPEN. Stored (rather than which are closed) so that a
  // section added later starts collapsed, and the default view stays short:
  // only "Stay updated" and "About" are open until the user opens others.
  // v2 key: the old v1 key stored the collapsed set, so it is ignored.
  const EXPANDED_STORAGE_KEY = 'catalase.settingsExpanded.v2';
  const DEFAULT_EXPANDED = ['Stay updated', 'About'];
  function loadExpanded() {
    try {
      const raw = localStorage.getItem(EXPANDED_STORAGE_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed);
      }
    } catch { /* storage unavailable or corrupt: use defaults */ }
    return new Set(DEFAULT_EXPANDED);
  }
  function saveExpanded(set) {
    try { localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify([...set])); } catch { /* best effort */ }
  }
  (function makeSectionsCollapsible() {
    const expanded = loadExpanded();
    // The first header is the panel title bar (with the close button).
    const headers = [...panelEl.querySelectorAll(':scope > .settings-header')].slice(1);
    for (const header of headers) {
      const title = header.querySelector('span')?.textContent.trim() || '';
      const nodes = [];
      for (let n = header.nextElementSibling; n && !n.classList.contains('settings-header'); n = n.nextElementSibling) nodes.push(n);
      const section = document.createElement('div');
      section.className = 'settings-section';
      const content = document.createElement('div');
      content.className = 'settings-section-content';
      header.before(section);
      section.append(header, content);
      for (const n of nodes) content.appendChild(n);

      const apply = (isCollapsed) => {
        content.hidden = isCollapsed;
        header.setAttribute('aria-expanded', String(!isCollapsed));
      };
      header.classList.add('settings-header-collapsible');
      header.setAttribute('role', 'button');
      header.tabIndex = 0;
      apply(!expanded.has(title));
      const toggle = () => {
        const nowCollapsed = !content.hidden;
        apply(nowCollapsed);
        if (nowCollapsed) expanded.delete(title); else expanded.add(title);
        saveExpanded(expanded);
      };
      header.addEventListener('click', toggle);
      header.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    }
  })();

  async function renderEditorPrefs() {
    const prefs = await window.catalase.preferences.getAll();
    editorPrefsBodyEl.innerHTML = `
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Theme</div>
        <select id="pref-theme">
          <option value="vs-dark">Dark</option>
          <option value="vs">Light</option>
          <option value="hc-black">High Contrast</option>
        </select>
      </div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Font Size</div>
        <input type="number" id="pref-font-size" min="8" max="32" step="1" />
      </div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Tab Size</div>
        <input type="number" id="pref-tab-size" min="1" max="8" step="1" />
      </div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Inline suggestions</div>
        <input type="checkbox" id="pref-inline-completion" />
      </div>
      <div class="settings-row-status" id="inline-completion-latency">Ghost-text completions as you type. Tab to accept, Esc to dismiss, Alt+] for the next suggestion.</div>
    `;
    const inlineCompletionCheckbox = editorPrefsBodyEl.querySelector('#pref-inline-completion');
    inlineCompletionCheckbox.checked = prefs.editor.inlineCompletion !== false;

    // Hardware-honest latency messaging: a CPU-only machine is told to
    // expect 500ms-3s rather than being left to wonder why suggestions lag.
    // Never promise the 200ms figure unconditionally (spec Section 11).
    fetch('http://127.0.0.1:7432/api/complete/latency-expectations')
      .then((r) => r.json())
      .then((d) => {
        const el = editorPrefsBodyEl.querySelector('#inline-completion-latency');
        if (el && d.message) {
          el.textContent = `Tab to accept, Esc to dismiss, Alt+] for next. On this machine${d.gpu_name ? ' (' + d.gpu_name + ')' : ''}: ${d.message}`;
        }
      })
      .catch(() => {});

    const themeSelect = editorPrefsBodyEl.querySelector('#pref-theme');
    const fontSizeInput = editorPrefsBodyEl.querySelector('#pref-font-size');
    const tabSizeInput = editorPrefsBodyEl.querySelector('#pref-tab-size');
    themeSelect.value = prefs.editor.theme;
    fontSizeInput.value = prefs.editor.fontSize;
    tabSizeInput.value = prefs.editor.tabSize;

    // fontSizeInput/tabSizeInput's min/max attributes only constrain the
    // spinner arrows -- typing or pasting a value directly bypasses them
    // entirely (a documented HTML <input type=number> behavior, not a
    // Catalase-specific bug), so an out-of-range value like 999 sailed
    // straight through to Monaco unclamped. Found via a real negative-path
    // settings sweep (2026-09-11) — clamp explicitly rather than trust the
    // attribute.
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
    async function persistAndApply() {
      const fontSize = clamp(parseInt(fontSizeInput.value, 10) || 14, 8, 32);
      const tabSize = clamp(parseInt(tabSizeInput.value, 10) || 2, 1, 8);
      fontSizeInput.value = fontSize;
      tabSizeInput.value = tabSize;
      const values = { theme: themeSelect.value, fontSize, tabSize, inlineCompletion: inlineCompletionCheckbox.checked };
      // main.js's preferences:setSection handler returns {ok, result} (or
      // {ok:false, error} on failure) — the caller must unwrap .result, not
      // pass the whole envelope on as if it were the preferences object.
      // Doing that made onEditorPrefsChanged read .theme off {ok, result},
      // which is undefined; document.body.dataset.theme = undefined then
      // stringifies to the literal "undefined" (an HTML dataset always
      // stores a string), matching a real report: "changed to Light, only
      // the editor went white, the rest of the app stayed dark; changing
      // back to Dark had no effect either" — every change after the FIRST
      // silently wrote "undefined" instead of a real theme id, and
      // Monaco's own setTheme(undefined) silently no-ops too, leaving
      // whatever theme was already active (2026-09-11).
      const envelope = await window.catalase.preferences.setSection('editor', values);
      if (!envelope.ok) {
        window.__catalaseShowToast?.({ message: `Could not save editor preferences: ${envelope.error.message}`, level: 'error' })
          ?? window.alert(`Could not save editor preferences: ${envelope.error.message}`);
        return;
      }
      onEditorPrefsChanged && onEditorPrefsChanged(envelope.result);
    }
    inlineCompletionCheckbox.addEventListener('change', persistAndApply);
    themeSelect.addEventListener('change', persistAndApply);
    fontSizeInput.addEventListener('change', persistAndApply);
    tabSizeInput.addEventListener('change', persistAndApply);
  }

  async function renderPrivacyPrefs() {
    const prefs = await window.catalase.preferences.getAll();
    privacyPrefsBodyEl.innerHTML = `
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Local-only mode</div>
        <input type="checkbox" id="pref-local-only" />
      </div>
      <div class="settings-row-status">When enabled, every chat request is forced to a local Ollama model regardless of task complexity — no request ever leaves this machine.</div>
    `;
    const checkbox = privacyPrefsBodyEl.querySelector('#pref-local-only');
    checkbox.checked = prefs.privacy.localOnlyMode;
    checkbox.addEventListener('change', async () => {
      // Same {ok, result} envelope bug as the editor-theme handler above —
      // this one is worse: onPrivacyModeChanged(undefined) silently broke
      // the local-only privacy toggle too, not just its own checkbox state.
      const envelope = await window.catalase.preferences.setSection('privacy', { localOnlyMode: checkbox.checked });
      if (!envelope.ok) {
        checkbox.checked = !checkbox.checked; // revert the UI to match reality — the save did not happen
        window.__catalaseShowToast?.({ message: `Could not save privacy setting: ${envelope.error.message}`, level: 'error' })
          ?? window.alert(`Could not save privacy setting: ${envelope.error.message}`);
        return;
      }
      onPrivacyModeChanged && onPrivacyModeChanged(envelope.result.localOnlyMode);
    });
  }

  async function renderBudgetPrefs() {
    const prefs = await window.catalase.preferences.getAll();
    budgetPrefsBodyEl.innerHTML = `
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Default session cap</div>
        <input type="text" id="pref-budget-cap" />
      </div>
    `;
    const input = budgetPrefsBodyEl.querySelector('#pref-budget-cap');
    input.value = prefs.budget.defaultCapUsd.toFixed(2);
    input.addEventListener('change', async () => {
      const parsed = parseFloat(input.value);
      if (Number.isNaN(parsed) || parsed <= 0) {
        input.value = prefs.budget.defaultCapUsd.toFixed(2);
        return;
      }
      const envelope = await window.catalase.preferences.setSection('budget', { defaultCapUsd: parsed });
      if (!envelope.ok) {
        input.value = prefs.budget.defaultCapUsd.toFixed(2);
        window.__catalaseShowToast?.({ message: `Could not save budget cap: ${envelope.error.message}`, level: 'error' })
          ?? window.alert(`Could not save budget cap: ${envelope.error.message}`);
        return;
      }
      onDefaultBudgetChanged && onDefaultBudgetChanged(envelope.result.defaultCapUsd);
    });
  }

  // Conversation retention (1.0.22): a session untouched for this many days
  // auto-archives (NEVER deletes -- pmp_store.py's prune_inactive_sessions)
  // next time its store is opened. Applies to both the new global,
  // folder-independent chat store and every per-project store alike. A
  // dropdown of concrete choices, not a free-text number field, since
  // "how many days" isn't a value worth letting someone mistype -- "Keep
  // forever" is a first-class, equally-weighted option, not a hidden edge
  // case of entering 0 or a blank field.
  const RETENTION_OPTIONS = [
    { value: '30', label: '30 days' },
    { value: '90', label: '90 days' },
    { value: '180', label: '6 months' },
    { value: '365', label: '1 year' },
    { value: '', label: 'Keep forever' },
  ];

  async function renderHistoryPrefs() {
    const prefs = await window.catalase.preferences.getAll();
    historyPrefsBodyEl.innerHTML = `
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Auto-archive conversations after</div>
        <select id="pref-history-retention">
          ${RETENTION_OPTIONS.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')}
        </select>
      </div>
      <div class="settings-row-status">Archived conversations are never deleted — they're just hidden from the active list, and still reachable from Conversations' archive view. Project decisions saved with /remember are never affected by this, regardless of age.</div>
    `;
    const select = historyPrefsBodyEl.querySelector('#pref-history-retention');
    select.value = prefs.history.retentionDays == null ? '' : String(prefs.history.retentionDays);
    select.addEventListener('change', async () => {
      const retentionDays = select.value === '' ? null : Number(select.value);
      const envelope = await window.catalase.preferences.setSection('history', { retentionDays });
      if (!envelope.ok) {
        select.value = prefs.history.retentionDays == null ? '' : String(prefs.history.retentionDays);
        window.__catalaseShowToast?.({ message: `Could not save history setting: ${envelope.error.message}`, level: 'error' })
          ?? window.alert(`Could not save history setting: ${envelope.error.message}`);
        return;
      }
      // Takes effect on the backend's NEXT restart (aiBackend.js reads this
      // once at spawn time, same as every other spawn-time config) -- not
      // instant, and that's fine for a background cleanup cadence; no
      // "restart now" prompt needed for a setting this low-stakes.
    });
  }

  function renderKeybindings() {
    // View-only for this pass — a full custom-rebind UI (capture a
    // keypress, detect conflicts with existing bindings, persist + apply
    // live) is a meaningfully bigger feature than the rest of this
    // Settings panel; scoping it down to "see what's bound" rather than
    // building a half-working rebind flow that doesn't actually rebind
    // anything live in Monaco/the menu.
    const bindings = [
      ['New File', 'Ctrl+N'],
      ['Open File', 'Ctrl+O'],
      ['Save', 'Ctrl+S'],
      ['Save As', 'Ctrl+Shift+S'],
      ['Close Tab', 'Ctrl+W'],
      ['Next/Previous Tab', 'Ctrl+Tab / Ctrl+Shift+Tab'],
      ['Find / Replace', 'Ctrl+F / Ctrl+H'],
      ['Settings', 'Ctrl+Shift+,'],
    ];
    keybindingsBodyEl.innerHTML = `
      <table class="keybindings-table">
        ${bindings.map(([action, keys]) => `<tr><td>${action}</td><td>${keys}</td></tr>`).join('')}
      </table>
      <div class="settings-row-status">Custom rebinding isn't implemented yet — this is the current fixed set.</div>
    `;
  }

  // createTaskModelSelector() starts its own polling interval + focus
  // listener per row that only its returned destroy() can stop -- renderModelRouting()
  // rebuilds all rows (and their <select> DOM) from scratch on every Settings
  // open, so the previous batch's selectors must be torn down first or they
  // leak forever (verified live: interval count doubled per reopen).
  let activeTaskModelSelectors = [];

  async function renderModelRouting() {
    for (const selector of activeTaskModelSelectors) { try { selector.destroy(); } catch { /* never let a stale selector's cleanup block re-rendering the row */ } }
    activeTaskModelSelectors = [];

    let overrides = {};
    try {
      const res = await fetch('http://127.0.0.1:7432/settings/task-model-overrides');
      if (res.ok) overrides = (await res.json()).overrides || {};
    } catch {
      // Backend not reachable yet — render with empty overrides; each
      // selector still lets the user pick, it just won't reflect a
      // previously-saved value until the next successful open().
    }

    modelRoutingBodyEl.innerHTML = `
      <div class="settings-row-status">Assign a specific model to each task, or leave "Use default" to keep the existing tier-based behavior.</div>
    `;
    for (const { id, label } of TASK_ROUTING_TYPES) {
      const row = document.createElement('div');
      row.className = 'settings-row prefs-row';
      const labelEl = document.createElement('div');
      labelEl.className = 'settings-row-label';
      labelEl.textContent = label;
      row.appendChild(labelEl);
      modelRoutingBodyEl.appendChild(row);

      const selector = createTaskModelSelector(row, {
        value: overrides[id] || '',
        onChange: async (model) => {
          try {
            await fetch('http://127.0.0.1:7432/settings/task-model-overrides', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ overrides: { [id]: model } }),
            });
          } catch {
            // Best-effort save, same posture as every other settings write
            // in this panel — the selector still reflects the user's pick
            // locally even if the backend write failed transiently.
          }
        },
      });
      activeTaskModelSelectors.push(selector);
    }
  }

  async function renderInferenceBackend({ force = false } = {}) {
    const cached = force ? null : cacheGet('inferenceBackend');
    if (cached) await paintInferenceBackend(cached, { force: false });
    else if (!painted.inferenceBackend) inferenceBackendBodyEl.innerHTML = '<div class="settings-row-status">Checking hardware…</div>';
    const fresh = await refreshCached('inferenceBackend', '/system/inference-backend');
    if (!fresh) {
      painted.inferenceBackend = null;
      inferenceBackendBodyEl.innerHTML = '<div class="settings-row-status">Could not reach the backend to check inference-backend status.</div>';
      return;
    }
    await paintInferenceBackend(fresh, { force });
  }

  // Auto / Ollama / llama.cpp choice, shown above the llama.cpp setup rows in
  // every state (dev-mode and packaged).
  function backendChoiceHtml(status) {
    const view = backendChoiceView(status);
    return `
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Backend for local models</div>
        <select id="inference-backend-pref">
          ${view.options.map((o) => `<option value="${o.id}"${o.id === view.pref ? ' selected' : ''}>${o.label}</option>`).join('')}
        </select>
      </div>
      <div class="settings-row-status ${view.warn ? 'llamacpp-status-warn' : ''}" id="inference-backend-note">${view.note}</div>
      <div class="settings-row-status">${view.models}</div>
      <div class="settings-row-status" id="inference-backend-pref-status"></div>`;
  }

  function wireBackendChoice() {
    const select = inferenceBackendBodyEl.querySelector('#inference-backend-pref');
    const statusEl = inferenceBackendBodyEl.querySelector('#inference-backend-pref-status');
    if (!select) return;
    select.addEventListener('change', async () => {
      statusEl.textContent = 'saving…';
      try {
        const res = await fetch('http://127.0.0.1:7432/system/inference-backend/preference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preference: select.value }),
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `HTTP ${res.status}`);
        // Model lists and the first-run banner depend on the backend, so
        // refresh them along with this panel.
        window.dispatchEvent(new Event(OLLAMA_MODELS_CHANGED_EVENT));
        await renderInferenceBackend({ force: true });
      } catch (err) {
        statusEl.textContent = `could not save: ${err.message}`;
      }
    });
  }

  async function paintInferenceBackend(status, { force }) {
    const signature = JSON.stringify(status);
    if (!force) {
      if (painted.inferenceBackend === signature) return; // cache was right: nothing to redraw
      // Never rebuild the form under someone who is typing in it or has an install running.
      const busy = inferenceBackendBodyEl.contains(document.activeElement)
        || inferenceBackendBodyEl.querySelector('#llamacpp-install-btn')?.disabled;
      if (busy) return;
    }
    painted.inferenceBackend = signature;

    const {
      usable, available_in_process: availableInProcess, is_frozen_build: isFrozenBuild,
      external_interpreter: externalInterpreter, recommended_backend: recommended,
      recommended_quantization: quant, hardware,
    } = status;
    const hwLine = `Total RAM: ${hardware.total_ram_gb}GB, available: ${hardware.available_ram_gb}GB` +
      (hardware.gpu_name ? `, GPU: ${hardware.gpu_name} (${hardware.available_vram_gb}GB free / ${hardware.total_vram_gb}GB total)` : ', no GPU detected');
    const recommendLine = `Recommended backend for this machine: <strong>${recommended === 'llamacpp' ? 'llama.cpp (layer-by-layer, low-end optimized)' : 'Ollama (default)'}</strong>. Recommended quantization: <strong>${quant}</strong>.`;

    if (availableInProcess) {
      // Dev-mode case: llama-cpp-python is importable directly in this
      // backend process (running from source with a real interpreter).
      inferenceBackendBodyEl.innerHTML = `
        ${backendChoiceHtml(status)}
        <div class="settings-row-status">${hwLine}</div>
        <div class="settings-row-status">${recommendLine}</div>
      `;
      wireBackendChoice();
      return;
    }

    // REAL GAP FOUND & FIXED (2026-09-14): a packaged ai-backend.exe is a
    // frozen PyInstaller binary with its own sealed Python environment --
    // `import llama_cpp` can never succeed there regardless of what a user
    // installs on their system Python, so a plain "go pip install it
    // yourself" message would be a promise this UI could never actually
    // deliver on for anyone running the packaged app. The real mechanism:
    // the user points this panel at a real external interpreter (their own
    // Python, or a venv) that has llama-cpp-python installed, and the
    // backend runs it as a subprocess (llamacpp_external.py) instead of an
    // in-process import. Verified for real (not just path-exists) before
    // being trusted.
    // "Why llama.cpp" education, ahead of the setup rows -- user-requested:
    // explain the purpose (not just the mechanics) before asking someone to
    // go install a C++ toolchain and a Python package. Ollama already
    // covers "run a local model" for most people; llama.cpp is specifically
    // for direct control over GPU-layer placement and quantization tier,
    // letting larger models fit on modest hardware than Ollama's own
    // defaults would allow.
    inferenceBackendBodyEl.innerHTML = `
      ${backendChoiceHtml(status)}
      <div class="settings-row-status">${hwLine}</div>
      <div class="settings-row-status">${recommendLine}</div>
      <div class="settings-row-status llamacpp-why">Why llama.cpp? Ollama already runs local models out of the box — llama.cpp is for when you need more control: picking exactly how much of a model sits on your GPU vs. CPU, and running quantized model files at a smaller size than Ollama's own defaults, so a bigger model can still fit on your hardware.</div>
      <div class="settings-row-status">${isFrozenBuild
        ? 'This packaged build does not bundle llama.cpp\'s dependencies (keeps the installer small) — to use it, point below at a Python interpreter on your system that has <code>llama-cpp-python</code> installed, or use the one-click installer below.'
        : 'llama-cpp-python is not importable in this dev environment — install it (`pip install llama-cpp-python`) or point below at an interpreter that already has it.'}</div>
      <div class="settings-row-status llamacpp-config-status ${usable ? 'llamacpp-status-ok' : externalInterpreter ? 'llamacpp-status-warn' : ''}">${usable
        ? `<strong>Configured and working:</strong> ${externalInterpreter}`
        : externalInterpreter
          ? `<strong>Configured but not verified:</strong> ${externalInterpreter}`
          : 'No external interpreter configured yet.'}</div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">External Python interpreter</div>
        <input type="text" id="llamacpp-interpreter-input" placeholder="e.g. C:\\Python314\\python.exe" value="${externalInterpreter || ''}" style="flex:1" />
        <button type="button" id="llamacpp-interpreter-save-btn" class="settings-save-btn">Save &amp; Verify</button>
        ${externalInterpreter ? '<button type="button" id="llamacpp-interpreter-clear-btn" class="settings-save-btn">Clear</button>' : ''}
      </div>
      <div class="settings-row-status" id="llamacpp-interpreter-status"></div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Don't have llama-cpp-python yet?</div>
        <button type="button" id="llamacpp-install-btn" class="settings-save-btn">Install llama-cpp-python</button>
      </div>
      <div class="settings-row-status" id="llamacpp-install-status"></div>
      <div class="settings-row-status" id="llamacpp-interpreter-candidates"></div>
    `;

    wireBackendChoice();
    const input = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-input');
    const saveBtn = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-save-btn');
    const clearBtn = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-clear-btn');
    const statusEl = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-status');
    const candidatesEl = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-candidates');
    const installBtn = inferenceBackendBodyEl.querySelector('#llamacpp-install-btn');
    const installStatusEl = inferenceBackendBodyEl.querySelector('#llamacpp-install-status');

    function setStatus(el, text, kind) {
      el.textContent = text;
      el.classList.remove('llamacpp-status-ok', 'llamacpp-status-error');
      if (kind) el.classList.add(kind === 'ok' ? 'llamacpp-status-ok' : 'llamacpp-status-error');
    }

    saveBtn.addEventListener('click', async () => {
      const path = input.value.trim();
      if (!path) { setStatus(statusEl, 'enter a path first', 'error'); return; }
      setStatus(statusEl, 'verifying — this actually launches the interpreter and checks it, may take a few seconds…');
      try {
        const res = await fetch('http://127.0.0.1:7432/system/inference-backend/interpreter', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ interpreter_path: path }),
        });
        const result = await res.json();
        if (result.ok) {
          // A folder (e.g. pip's site-packages "Location") is resolved to the python.exe that owns it.
          if (result.interpreter_path) input.value = result.interpreter_path;
          await renderInferenceBackend({ force: true });
          // The repaint above replaced this row, so write the message into the new one.
          const freshStatusEl = inferenceBackendBodyEl.querySelector('#llamacpp-interpreter-status');
          if (freshStatusEl) setStatus(freshStatusEl, `verified — llama.cpp is now usable via this interpreter${result.note ? `. ${result.note}` : ''}`, 'ok');
        } else {
          setStatus(statusEl, `verification failed: ${result.error || 'unknown error'}`, 'error');
        }
      } catch (err) {
        setStatus(statusEl, `could not reach the backend: ${err.message}`, 'error');
      }
    });

    clearBtn?.addEventListener('click', async () => {
      await fetch('http://127.0.0.1:7432/system/inference-backend/interpreter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interpreter_path: null }),
      });
      await renderInferenceBackend({ force: true });
    });

    // One-click installer (user-requested): runs `pip install
    // llama-cpp-python` against whatever interpreter is currently typed in
    // the box above (or a detected candidate, if the user clicks a
    // suggestion in first) -- reuses the SAME ndjson stream-parsing shape
    // already proven by the Ollama pull button elsewhere in this file
    // (buffer/split-on-newline/parse-per-line), not a new mechanism.
    installBtn.addEventListener('click', async () => {
      const path = input.value.trim();
      if (!path) { setStatus(installStatusEl, 'enter or pick an interpreter path above first', 'error'); return; }
      installBtn.disabled = true;
      setStatus(installStatusEl, 'starting install — this can take a few minutes if llama-cpp-python needs to compile from source…');
      try {
        const res = await fetch('http://127.0.0.1:7432/system/inference-backend/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ interpreter_path: path }),
        });
        if (!res.ok) throw new Error(`install request failed (HTTP ${res.status})`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let verifiedOk = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line);
            if (event.status === 'progress') {
              setStatus(installStatusEl, event.line || 'installing…');
            } else if (event.status === 'error') {
              setStatus(installStatusEl, `install failed: ${event.error}`, 'error');
            } else if (event.status === 'verified') {
              verifiedOk = event.ok;
              if (!event.ok) setStatus(installStatusEl, `installed, but verification failed: ${event.error || 'unknown error'}`, 'error');
            }
          }
        }
        if (verifiedOk) {
          setStatus(installStatusEl, 'installed and verified — llama.cpp is now usable via this interpreter', 'ok');
          await renderInferenceBackend({ force: true });
        }
      } catch (err) {
        setStatus(installStatusEl, `could not reach the backend: ${err.message}`, 'error');
      } finally {
        installBtn.disabled = false;
      }
    });

    try {
      const res = await fetch('http://127.0.0.1:7432/system/inference-backend/interpreter-candidates');
      const { candidates } = await res.json();
      if (candidates?.length) {
        candidatesEl.textContent = `Detected on PATH: ${candidates.join(', ')} (not auto-applied — confirm one above)`;
      }
    } catch {
      // Best-effort suggestion only; the manual input still works without it.
    }
  }

  let ollamaUi = null;
  async function renderOllama() {
    // Built once: re-running this on every open would reset an in-progress
    // pull's status text and stack a second Pull click handler.
    if (ollamaUi) { await ollamaUi.refresh(); return; }
    ollamaBodyEl.innerHTML = `
      <div class="settings-row ollama-status-row">
        <div class="settings-row-label">Status</div>
        <span id="ollama-status-text">checking…</span>
      </div>
      <div class="settings-row">
        <input type="text" id="ollama-pull-input" placeholder="e.g. qwen2.5-coder:7b" />
        <button type="button" id="ollama-pull-btn">Pull</button>
      </div>
      <div class="settings-row-status" id="ollama-pull-status"></div>
      <ul class="ollama-model-list" id="ollama-model-list"></ul>
    `;
    const statusTextEl = ollamaBodyEl.querySelector('#ollama-status-text');
    const pullInput = ollamaBodyEl.querySelector('#ollama-pull-input');
    const pullBtn = ollamaBodyEl.querySelector('#ollama-pull-btn');
    const pullStatusEl = ollamaBodyEl.querySelector('#ollama-pull-status');
    const modelListEl = ollamaBodyEl.querySelector('#ollama-model-list');

    function paintOllama(data) {
      const signature = JSON.stringify(data);
      if (painted.ollama === signature) return;
      painted.ollama = signature;
      if (!data) {
        statusTextEl.textContent = 'not reachable — is the ai-backend running?';
        modelListEl.innerHTML = '';
        return;
      }
      const models = data.models || [];
      statusTextEl.textContent = models.length > 0 ? `running, ${models.length} model(s) pulled` : 'running, no models pulled yet';
      modelListEl.innerHTML = models.map((m) => `<li>${m.name || m.model}</li>`).join('');
    }

    // Cache first (no "checking…" flash), then revalidate in the background.
    async function refreshModelList() {
      const cached = cacheGet('ollamaModels');
      if (cached) paintOllama(cached);
      else if (!painted.ollama) statusTextEl.textContent = 'checking…';
      paintOllama(await refreshCached('ollamaModels', '/ollama/models'));
    }
    ollamaUi = { refresh: refreshModelList };
    await refreshModelList();

    pullBtn.addEventListener('click', async () => {
      const model = pullInput.value.trim();
      if (!model) return;
      pullBtn.disabled = true;
      pullStatusEl.textContent = 'starting…';
      const activity = startActivity({ kind: 'ollama-pull', label: model });
      try {
        const res = await fetch(`http://127.0.0.1:7432/ollama/pull?model=${encodeURIComponent(model)}`);
        if (!res.ok) {
          throw new Error(`ollama pull failed (HTTP ${res.status})`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop(); // keep the last (possibly partial) line for the next chunk
          for (const line of lines) {
            if (!line.trim()) continue;
            const progress = JSON.parse(line);
            if (progress.error) {
              pullStatusEl.textContent = `error: ${progress.error}`;
              activity.fail(progress.error);
            } else if (progress.total && progress.completed) {
              const pct = Math.round((progress.completed / progress.total) * 100);
              pullStatusEl.textContent = `${progress.status} — ${pct}%`;
              activity.update(progress.status, pct);
            } else {
              pullStatusEl.textContent = progress.status || '';
              activity.update(progress.status);
            }
          }
        }
        // A truncated/malformed stream (e.g. connection closed mid-JSON)
        // leaves an unparsed, non-empty remainder in buffer instead of a
        // trailing newline -- previously this was silently discarded and the
        // pull was reported as "done" even though it never actually
        // completed. Surface it as the failure it is.
        if (buffer.trim()) {
          throw new Error('ollama pull response ended with an incomplete/malformed record');
        }
        pullStatusEl.textContent = 'done';
        pullInput.value = '';
        activity.complete();
        await refreshModelList();
        // The model selector in the chat toolbar is mounted once at app
        // startup and never re-fetches on its own -- without this, a model
        // pulled through THIS panel's own Pull UI (as opposed to the
        // Marketplace, which already dispatched this) would only ever show
        // up in the selector after a full app restart, exactly the "list
        // isn't dynamic" bug reported live for gemma4:e2b.
        window.dispatchEvent(new Event(OLLAMA_MODELS_CHANGED_EVENT));
      } catch (err) {
        pullStatusEl.textContent = `error: ${err.message}`;
        activity.fail(err.message);
      } finally {
        pullBtn.disabled = false;
      }
    });
  }

  let claudeCliUi = null;
  async function renderClaudeCodeCli() {
    if (claudeCliUi) { await claudeCliUi.refresh(); return; }
    // v0.0.7-alpha: structured to match the API-key provider blocks above —
    // the same .settings-provider-block wrapper + .settings-provider-header
    // so this reads as "one more provider" in the unified Accounts section,
    // not as an unrelated sub-section with a different layout. Status/Install/
    // Sign-In/Sign-Out buttons are a compact top row inside the block (CLI
    // install health is still worth showing once), and the account list +
    // "+ Add another" button match the API-key layout one-for-one.
    claudeCodeCliBodyEl.innerHTML = `
      <div class="settings-provider-block" data-provider="claude-code-cli">
        <div class="settings-provider-header">Claude Code (Pro/Max)</div>
        <div class="settings-row-hint">Pro/Max subscribers can use Catalase without an API key — Catalase drives your own signed-in <code>claude</code> CLI session directly; no credentials ever pass through Catalase.</div>
        <div class="settings-cli-cli-status-row">
          <span id="claude-code-cli-status-text">checking…</span>
          <button type="button" id="claude-code-cli-install-btn" hidden>Install</button>
          <button type="button" id="claude-code-cli-signin-btn" hidden>Sign In</button>
          <button type="button" id="claude-code-cli-signout-btn" hidden>Sign Out</button>
          <button type="button" id="claude-code-cli-recheck-btn">Recheck</button>
          <span class="settings-row-status" id="claude-code-cli-status-detail"></span>
        </div>
        <div class="settings-cli-accounts-list" id="claude-code-cli-accounts-list"></div>
        <div class="settings-add-account-row">
          <button type="button" class="settings-add-account-btn" id="claude-code-cli-add-account-btn">+ Add another Claude Code account</button>
        </div>
      </div>
    `;
    const statusTextEl = claudeCodeCliBodyEl.querySelector('#claude-code-cli-status-text');
    const installBtn = claudeCodeCliBodyEl.querySelector('#claude-code-cli-install-btn');
    const signInBtn = claudeCodeCliBodyEl.querySelector('#claude-code-cli-signin-btn');
    const signOutBtn = claudeCodeCliBodyEl.querySelector('#claude-code-cli-signout-btn');
    const recheckBtn = claudeCodeCliBodyEl.querySelector('#claude-code-cli-recheck-btn');
    const detailEl = claudeCodeCliBodyEl.querySelector('#claude-code-cli-status-detail');

    function paintStatus(status) {
      const signature = JSON.stringify(status);
      painted.claudeCli = signature;
      installBtn.hidden = true;
      signInBtn.hidden = true;
      signOutBtn.hidden = true;
      detailEl.textContent = '';
      if (!status) {
        statusTextEl.textContent = 'not reachable — is the ai-backend running?';
      } else if (!status.installed) {
        statusTextEl.textContent = 'not installed';
        installBtn.hidden = false;
      } else if (!status.logged_in) {
        statusTextEl.textContent = `installed (${status.version}), not signed in`;
        signInBtn.hidden = false;
        detailEl.innerHTML = 'Run <code>claude auth login</code> in a terminal to sign in with your Pro/Max account, then click Recheck. <button type="button" id="claude-code-cli-copy-login-cmd" style="font-size:0.85em;padding:2px 6px;margin-left:4px;">Copy command</button>';
        const copyBtn = detailEl.querySelector('#claude-code-cli-copy-login-cmd');
        if (copyBtn) copyBtn.addEventListener('click', () => { navigator.clipboard?.writeText('claude auth login').catch(() => {}); copyBtn.textContent = 'Copied!'; setTimeout(() => { copyBtn.textContent = 'Copy command'; }, 2000); });
      } else {
        const tier = status.subscription_type ? ` — ${status.subscription_type}` : '';
        statusTextEl.textContent = `connected (${status.version}${tier})`;
        signOutBtn.hidden = false;
      }
    }

    // manual=true (Recheck / after install): show "checking…" and always
    // redraw. manual=false (panel open): paint the cache, revalidate
    // silently, and redraw only if the answer changed. Both update the cache.
    async function refreshStatus({ manual = true } = {}) {
      if (manual) {
        statusTextEl.textContent = 'checking…';
        installBtn.hidden = true;
        detailEl.textContent = '';
        painted.claudeCli = null;
      } else {
        const cached = cacheGet('claudeCodeCli');
        if (cached && painted.claudeCli !== JSON.stringify(cached)) paintStatus(cached);
        else if (!cached && !painted.claudeCli) statusTextEl.textContent = 'checking…';
      }
      const fresh = await refreshCached('claudeCodeCli', '/claude-code-cli/status');
      if (manual || painted.claudeCli !== JSON.stringify(fresh)) paintStatus(fresh);
    }
    claudeCliUi = { refresh: () => refreshStatus({ manual: false }) };
    // Kick off the backend status check in the background — if the backend
    // isn't running (dev mode / sweep tests), we don't want it blocking the
    // account list render below, which is a pure main-process IPC call with
    // no backend dependency at all.
    refreshStatus({ manual: false }).catch(() => {});

    // ---- v0.0.6-alpha: profile/account list (sandboxed HOME per profile) ----
    const accountsListEl = claudeCodeCliBodyEl.querySelector('#claude-code-cli-accounts-list');
    const addAccountBtn = claudeCodeCliBodyEl.querySelector('#claude-code-cli-add-account-btn');

    // v0.0.7-alpha: every interactive flow uses inline UI, never window.prompt /
    // window.confirm / window.alert. Electron renderers don't support prompt()
    // and throw an unhandled "prompt() is not supported" rejection as soon as
    // it's called — shipped live in 0.0.6 and reported by a user ("+ Add
    // another Claude Code account" fired this instantly). The three inline
    // flows below cover every case the removed dialogs used to handle.

    // v0.0.8-alpha: the inline sign-in flow. Runs the vendor's login command
    // invisibly (main/cliLogin.js), auto-opens the OAuth URL it prints, and
    // if the CLI asks for a one-time code, renders a normal <input> right in
    // the row — clipboard paste into a plain HTML input always works, unlike
    // the external console window this replaces (whose Ctrl+V was broken on
    // the user's machine and mangled the code's '#' character).
    function startInlineLogin(profile, statusEl, loginBtn) {
      // One login at a time per row: disable the button while in flight and
      // clean up all listeners when the result lands.
      loginBtn.disabled = true;
      const removeListeners = [];
      const cleanup = () => {
        loginBtn.disabled = false;
        for (const off of removeListeners) { try { off(); } catch { /* already gone */ } }
        statusEl.querySelector('.settings-cli-login-controls')?.remove();
      };

      const controls = document.createElement('div');
      controls.className = 'settings-cli-login-controls';
      controls.innerHTML = `
        <span class="settings-cli-login-step"></span>
        <a class="settings-cli-login-url" hidden target="_blank" rel="noopener noreferrer"></a>
        <span class="settings-cli-code-wrap" hidden>
          <input type="text" class="settings-cli-code-input" placeholder="Paste the code from the browser" />
          <button type="button" class="settings-cli-code-submit">Submit</button>
        </span>
        <button type="button" class="settings-cli-cancel-btn settings-cli-login-cancel">Cancel</button>
      `;
      statusEl.appendChild(controls);
      const stepEl = controls.querySelector('.settings-cli-login-step');
      const urlEl = controls.querySelector('.settings-cli-login-url');
      const codeWrap = controls.querySelector('.settings-cli-code-wrap');
      const codeInput = controls.querySelector('.settings-cli-code-input');
      const codeSubmit = controls.querySelector('.settings-cli-code-submit');
      const cancelBtn = controls.querySelector('.settings-cli-login-cancel');

      const matches = (payload) => payload.providerId === 'claude-code-cli' && payload.profileId === profile.id;

      removeListeners.push(window.catalase.cliLogin.onUrl((payload) => {
        if (!matches(payload)) return;
        urlEl.href = payload.url;
        urlEl.textContent = 'browser not opening? click here';
        urlEl.hidden = false;
        stepEl.textContent = 'browser opened — sign in, then paste the code below.';
      }));
      removeListeners.push(window.catalase.cliLogin.onAwaitingCode((payload) => {
        if (!matches(payload)) return;
        codeWrap.hidden = false;
        if (!stepEl.textContent) stepEl.textContent = 'waiting for the code from the browser…';
        codeInput.focus();
      }));
      removeListeners.push(window.catalase.cliLogin.onResult((payload) => {
        if (!matches(payload)) return;
        cleanup();
        if (payload.ok) {
          statusEl.textContent = 'signed in — this account is ready to use.';
        } else {
          statusEl.textContent = `sign-in failed: ${payload.message || 'unknown error'}`;
        }
      }));
      cancelBtn.addEventListener('click', () => {
        window.catalase.cliLogin.cancel('claude-code-cli', profile.id);
        cleanup();
        statusEl.textContent = 'sign-in cancelled.';
      });
      const submitCode = async () => {
        const code = codeInput.value.trim();
        if (!code) { codeInput.focus(); return; }
        codeSubmit.disabled = true;
        const r = await window.catalase.cliLogin.submitCode('claude-code-cli', profile.id, code);
        if (!r?.ok) {
          codeSubmit.disabled = false;
          stepEl.textContent = r?.error?.message || 'could not submit the code — try pasting it again.';
          return;
        }
        stepEl.textContent = 'code sent — waiting for the CLI to finish…';
        codeWrap.hidden = true;
      };
      codeSubmit.addEventListener('click', submitCode);
      codeInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') submitCode();
      });

      stepEl.textContent = 'starting sign-in…';
      window.catalase.cliLogin.start('claude-code-cli', profile.id, 'claude auth login').then((r) => {
        if (!r?.ok) {
          cleanup();
          statusEl.textContent = `could not start sign-in: ${r?.error?.message || 'unknown error'}`;
        }
      });
    }

    // Row for a saved profile. isDefault rows render read-only; every other
    // row carries Login / Rename / Delete controls, with Rename and Delete
    // both using two-step inline confirmation patterns instead of modals.
    function makeAccountRow(profile) {
      const row = document.createElement('div');
      row.className = 'settings-cli-account-row';
      row.dataset.profileId = profile.id;
      const isDefault = profile.isDefault || profile.id === 'default';
      row.innerHTML = `
        <span class="settings-cli-account-name">${escapeAttr(profile.name)}</span>
        <span class="settings-cli-account-badge">${isDefault ? 'uses your main <code>~/.claude/</code>' : 'sandboxed'}</span>
        ${isDefault ? '' : '<button type="button" class="settings-cli-login-btn">Login</button>'}
        ${isDefault ? '' : '<button type="button" class="settings-cli-rename-btn">Rename</button>'}
        ${isDefault ? '' : '<button type="button" class="settings-cli-delete-btn">Delete</button>'}
        <span class="settings-row-status settings-cli-account-status"></span>
      `;
      const statusEl = row.querySelector('.settings-cli-account-status');
      const nameEl = row.querySelector('.settings-cli-account-name');
      const loginBtn = row.querySelector('.settings-cli-login-btn');
      const renameBtn = row.querySelector('.settings-cli-rename-btn');
      const deleteBtn = row.querySelector('.settings-cli-delete-btn');

      // v0.0.8-alpha: no more external console window. cliLogin runs the
      // sign-in command invisibly and this handler renders its own inline
      // status + (if the CLI asks for one) a normal <input> for the OAuth
      // code — pasting into a plain HTML input always works, unlike a
      // console window's clipboard handling.
      loginBtn?.addEventListener('click', () => startInlineLogin(profile, statusEl, loginBtn));

      // Inline rename: replace the name span with an input + Save/Cancel.
      renameBtn?.addEventListener('click', () => {
        const currentName = nameEl.textContent;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'settings-cli-rename-input';
        input.value = currentName;
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'settings-cli-save-btn';
        saveBtn.textContent = 'Save';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'settings-cli-cancel-btn';
        cancelBtn.textContent = 'Cancel';
        nameEl.replaceWith(input);
        renameBtn.replaceWith(saveBtn);
        deleteBtn.replaceWith(cancelBtn);
        input.focus();
        input.select();

        const restore = () => {
          const span = document.createElement('span');
          span.className = 'settings-cli-account-name';
          span.textContent = input.value.trim() || currentName;
          input.replaceWith(span);
          saveBtn.replaceWith(renameBtn);
          cancelBtn.replaceWith(deleteBtn);
        };
        cancelBtn.addEventListener('click', () => {
          input.value = currentName;
          restore();
          statusEl.textContent = '';
        });
        saveBtn.addEventListener('click', async () => {
          const newName = input.value.trim();
          if (!newName) { statusEl.textContent = 'name cannot be blank'; return; }
          if (newName === currentName) { restore(); statusEl.textContent = ''; return; }
          statusEl.textContent = 'renaming…';
          saveBtn.disabled = true;
          const r = await window.catalase.cliProfiles.rename('claude-code-cli', profile.id, newName);
          if (r?.ok) {
            // Full re-render so neighbor rows see the new name immediately,
            // and the profile object captured in this row's closure stays
            // in sync for any later Rename/Delete clicks.
            await renderAccounts();
            window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
          } else {
            saveBtn.disabled = false;
            statusEl.textContent = `rename failed: ${r?.error?.message || 'unknown error'}`;
          }
        });
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') saveBtn.click();
          if (ev.key === 'Escape') cancelBtn.click();
        });
      });

      // Inline two-step delete confirm: first click arms, second click fires.
      // No modal, no prompt — the second-click requirement is the entire
      // safety net. "armed" state is reset by any other click outside.
      let deleteArmed = false;
      let disarmTimer = null;
      deleteBtn?.addEventListener('click', async () => {
        if (!deleteArmed) {
          deleteArmed = true;
          deleteBtn.textContent = 'Click again to confirm';
          deleteBtn.classList.add('settings-cli-delete-armed');
          statusEl.textContent = 'this removes the sandboxed HOME (including the signed-in session). click Delete again to confirm.';
          clearTimeout(disarmTimer);
          disarmTimer = setTimeout(() => {
            if (deleteArmed) {
              deleteArmed = false;
              deleteBtn.textContent = 'Delete';
              deleteBtn.classList.remove('settings-cli-delete-armed');
              statusEl.textContent = '';
            }
          }, 5000);
          return;
        }
        clearTimeout(disarmTimer);
        statusEl.textContent = 'deleting…';
        deleteBtn.disabled = true;
        const r = await window.catalase.cliProfiles.delete('claude-code-cli', profile.id);
        if (r?.ok) {
          await renderAccounts();
          window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
        } else {
          deleteBtn.disabled = false;
          deleteArmed = false;
          deleteBtn.textContent = 'Delete';
          deleteBtn.classList.remove('settings-cli-delete-armed');
          statusEl.textContent = `delete failed: ${r?.error?.message || 'unknown error'}`;
        }
      });

      return row;
    }

    async function renderAccounts() {
      accountsListEl.innerHTML = '';
      const res = await window.catalase?.cliProfiles?.list?.('claude-code-cli');
      if (!res?.ok) {
        accountsListEl.innerHTML = `<div class="settings-row-status">Could not load profiles: ${res?.error?.message || 'unknown error'}</div>`;
        return;
      }
      for (const profile of res.result) accountsListEl.appendChild(makeAccountRow(profile));
    }
    await renderAccounts();

    // Inline "+ Add": injects a pending row with name input + Save + Cancel.
    // On Save it creates the profile and immediately offers an inline Login
    // button alongside the newly-persisted row's normal controls. No prompt(),
    // no confirm() — all state transitions happen in the DOM.
    addAccountBtn.addEventListener('click', () => {
      // Guard against double-click adding two empty rows.
      if (accountsListEl.querySelector('.settings-cli-pending-row')) return;
      const pending = document.createElement('div');
      pending.className = 'settings-cli-account-row settings-cli-pending-row';
      pending.innerHTML = `
        <input type="text" class="settings-cli-new-name-input" placeholder="e.g. Work, Personal, Client ABC" />
        <span class="settings-cli-account-badge">will be sandboxed</span>
        <button type="button" class="settings-cli-save-btn">Save</button>
        <button type="button" class="settings-cli-cancel-btn">Cancel</button>
        <span></span>
        <span class="settings-row-status settings-cli-account-status"></span>
      `;
      const input = pending.querySelector('.settings-cli-new-name-input');
      const saveBtn = pending.querySelector('.settings-cli-save-btn');
      const cancelBtn = pending.querySelector('.settings-cli-cancel-btn');
      const statusEl = pending.querySelector('.settings-cli-account-status');
      accountsListEl.appendChild(pending);
      input.focus();

      cancelBtn.addEventListener('click', () => pending.remove());
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') saveBtn.click();
        if (ev.key === 'Escape') cancelBtn.click();
      });
      saveBtn.addEventListener('click', async () => {
        const name = input.value.trim();
        if (!name) { statusEl.textContent = 'enter a name first'; return; }
        statusEl.textContent = 'creating…';
        saveBtn.disabled = true;
        const create = await window.catalase.cliProfiles.create('claude-code-cli', name);
        if (!create?.ok) {
          saveBtn.disabled = false;
          statusEl.textContent = `could not create profile: ${create?.error?.message || 'unknown error'}`;
          return;
        }
        window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
        // Re-render the list so the new row shows with its real controls.
        // Then inject a one-shot "Login now" hint row-local prompt by
        // calling launchLogin via a status button the user can click — no
        // modal, discoverable in place.
        await renderAccounts();
        const newRow = accountsListEl.querySelector(`.settings-cli-account-row[data-profile-id="${create.result.id}"]`);
        if (newRow) {
          const newStatus = newRow.querySelector('.settings-cli-account-status');
          if (newStatus) {
            newStatus.innerHTML = `Profile created. Click <button type="button" class="settings-cli-inline-login-btn">Login</button> to sign in — a terminal opens with HOME sandboxed to this profile.`;
            newStatus.querySelector('.settings-cli-inline-login-btn')?.addEventListener('click', () => {
              newRow.querySelector('.settings-cli-login-btn')?.click();
            });
          }
        }
      });
    });

    recheckBtn.addEventListener('click', async () => {
      await refreshStatus();
      await renderAccounts();
      await renderCodingPlans(); // CLI install/sign-in state feeds the plans list
      window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
    });

    // Sign In button: opens a browser for the Claude OAuth flow by running
    // `claude auth login`. Since the flow requires interactive terminal access
    // (it opens a browser and waits for a callback), we show the command for
    // the user to run themselves, with a "Copy" shortcut baked into the detail
    // row (painted above) — clicking Sign In here scrolls to / focuses that
    // guidance and gives the same copy action for quick access.
    signInBtn.addEventListener('click', () => {
      navigator.clipboard?.writeText('claude auth login').catch(() => {});
      signInBtn.textContent = 'Command copied!';
      setTimeout(() => { signInBtn.textContent = 'Sign In'; }, 2000);
    });

    // Sign Out button: runs `claude auth logout` via the backend (non-interactive).
    signOutBtn.addEventListener('click', async () => {
      signOutBtn.disabled = true;
      signOutBtn.textContent = 'signing out…';
      detailEl.textContent = '';
      try {
        const res = await fetch('http://127.0.0.1:7432/claude-code-cli/auth-logout', { method: 'POST' });
        const data = res.ok ? await res.json() : null;
        if (data?.ok) {
          detailEl.textContent = data.message;
          await refreshStatus();
          await renderCodingPlans();
          window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
        } else {
          detailEl.textContent = data?.message || 'Sign-out failed — try running `claude auth logout` in a terminal.';
        }
      } catch (err) {
        detailEl.textContent = `Sign-out error: ${err.message}`;
      } finally {
        signOutBtn.disabled = false;
        signOutBtn.textContent = 'Sign Out';
      }
    });

    installBtn.addEventListener('click', async () => {
      installBtn.disabled = true;
      statusTextEl.textContent = 'installing…';
      const activity = startActivity({ kind: 'claude-code-cli-install', label: '@anthropic-ai/claude-code' });
      try {
        const res = await fetch('http://127.0.0.1:7432/claude-code-cli/install');
        if (!res.ok) {
          throw new Error(`claude-code-cli install failed (HTTP ${res.status})`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line);
            if (event.status === 'error') {
              detailEl.textContent = `error: ${event.error}`;
              activity.fail(event.error);
            } else if (event.status === 'progress') {
              detailEl.textContent = event.line;
              activity.update(event.line);
            }
          }
        }
        // Same truncated-stream gap as the Ollama pull handler above: a
        // non-empty leftover buffer with no trailing newline means the last
        // record was never parsed/reported, and the install would otherwise
        // silently "complete" despite ending mid-record.
        if (buffer.trim()) {
          throw new Error('claude-code-cli install response ended with an incomplete/malformed record');
        }
        activity.complete();
      } catch (err) {
        detailEl.textContent = `error: ${err.message}`;
        activity.fail(err.message);
      } finally {
        installBtn.disabled = false;
        // refreshStatus() unconditionally blanks detailEl on entry (line
        // ~358) to clear stale detail text before a fresh status check --
        // but that also wipes out the install error this catch block just
        // wrote, before the user has any chance to read it (previously: a
        // failed install silently ended up showing an empty detail row, as
        // if nothing had happened). Preserve it across the refresh.
        const failureDetail = /^error:/.test(detailEl.textContent) ? detailEl.textContent : null;
        await refreshStatus();
        if (failureDetail) detailEl.textContent = failureDetail;
        await renderCodingPlans();
        window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
      }
    });
  }

  // Coding plans = flat-rate subscriptions the user already pays for
  // (Claude Pro/Max, Z.ai Coding Plan, Copilot, ChatGPT Plus, Gemini).
  // Surfacing them together answers "which of my existing subscriptions can
  // this tool ride on?" — otherwise a user has to know which vendors happen
  // to ship a drivable CLI. Backend: GET /coding-plans.
  async function renderCodingPlans() {
    // Provider/CLI facts come from the cache and are revalidated in the
    // background; whether a key is saved is read live from the main process
    // (a local call), so removing a key is reflected immediately.
    const cached = cacheGet('codingPlans');
    if (cached) paintCodingPlans(cached.providers || [], await window.catalase.settings.listKeys());
    else if (!painted.codingPlans) codingPlansBodyEl.innerHTML = `<div class="settings-row-status">checking…</div>`;

    const fresh = await refreshCached('codingPlans', '/coding-plans');
    if (!fresh) {
      painted.codingPlans = null;
      codingPlansBodyEl.innerHTML = `<div class="settings-row-status">not reachable — is the ai-backend running?</div>`;
      return;
    }
    paintCodingPlans(fresh.providers || [], await window.catalase.settings.listKeys());
  }

  function paintCodingPlans(providers, keys) {
    const configuredFlags = Object.fromEntries(Object.entries(keys || {}).map(([k, v]) => [k, !!v?.configured]));
    const signature = JSON.stringify([providers, configuredFlags]);
    if (painted.codingPlans === signature) return;
    painted.codingPlans = signature;
    codingPlansBodyEl.innerHTML = '';

    for (const p of providers) {
      let state;
      let detail;
      if (p.auth_kind === 'api_key') {
        const configured = keys[p.settings_provider]?.configured;
        state = configured ? 'connected' : 'needs key';
        detail = configured
          ? `Key saved. Models: ${p.models.join(', ')}`
          : `Add a "${PROVIDER_LABELS[p.settings_provider] || p.settings_provider}" key above — billed to your ${p.plan_name}, not per token.`;
      } else if (p.installed) {
        state = 'installed';
        detail = `${p.version || 'installed'} — signed in via the CLI itself; Catalase never sees your credentials.`;
      } else {
        state = 'not installed';
        detail = `${p.install_command || ''}${p.login_hint ? ' — then: ' + p.login_hint : ''}`;
      }

      const row = document.createElement('div');
      row.className = 'settings-row coding-plan-row';
      row.innerHTML = `
        <div class="settings-row-label">${p.label}</div>
        <span class="coding-plan-state coding-plan-${state.replace(/\s+/g, '-')}">${state}</span>
        <span class="coding-plan-plan">${p.plan_name}</span>
        <button type="button" class="settings-test-btn coding-plan-recheck">Re-check</button>
        <span class="settings-row-status">${detail}</span>
      `;
      const recheckBtn = row.querySelector('.coding-plan-recheck');
      recheckBtn.addEventListener('click', async () => {
        recheckBtn.disabled = true;
        recheckBtn.textContent = 'checking…';
        try {
          await renderCodingPlans(); // re-fetches and refreshes the cache
        } finally {
          recheckBtn.disabled = false;
          recheckBtn.textContent = 'Re-check';
        }
        window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
      });
      codingPlansBodyEl.appendChild(row);
    }
  }

  // Multi-account provider block (v0.0.5-alpha+): each provider gets a
  // block that lists every named account in order, each with its own
  // Save/Test/Rename/Delete, plus an "+ Add another" row at the bottom.
  // The legacy single-row layout is replaced entirely because mixing the
  // two shapes read as "which row is the real one?" -- and the migration
  // in settingsStore already turns any pre-existing single key into a
  // "Default" account, so there's always at least one row to render.
  async function render() {
    const accounts = await window.catalase.settings.listKeyAccounts();
    bodyEl.innerHTML = '';
    for (const [provider, label] of Object.entries(PROVIDER_LABELS)) {
      const list = accounts[provider] || [];
      const pairHint = PROVIDER_PAIR_HINTS[provider];
      const block = document.createElement('div');
      block.className = 'settings-provider-block';
      block.dataset.provider = provider;
      block.innerHTML = `
        <div class="settings-provider-header">${label}</div>
        ${pairHint ? `<div class="settings-row-hint">${pairHint}</div>` : ''}
        <div class="settings-accounts-list"></div>
        <div class="settings-add-account-row">
          <button type="button" class="settings-add-account-btn">+ Add another ${label} key</button>
        </div>
      `;
      const listEl = block.querySelector('.settings-accounts-list');
      for (const acc of list) listEl.appendChild(makeAccountRow(provider, acc));
      block.querySelector('.settings-add-account-btn').addEventListener('click', () => {
        // A new unsaved row opens in-place. The user types a name and key,
        // then Save persists it; Cancel discards it with no network call.
        listEl.appendChild(makeAccountRow(provider, null));
      });
      bodyEl.appendChild(block);
    }
  }

  // acc=null for a brand-new unsaved entry. The same markup covers both
  // cases; the only difference is the initial state of the name/key inputs
  // and whether a Delete button is shown.
  function makeAccountRow(provider, acc) {
    const row = document.createElement('div');
    row.className = 'settings-account-row';
    const isNew = !acc;
    const name = isNew ? '' : (acc.name || 'Default');
    const maskedPlaceholder = !isNew && acc.configured ? acc.masked : 'Enter key';
    row.innerHTML = `
      <input type="text" class="settings-account-name" value="${escapeAttr(name)}" placeholder="e.g. Personal, Work" />
      <input type="password" class="settings-account-key" placeholder="${escapeAttr(maskedPlaceholder)}" />
      <button type="button" class="settings-save-btn">Save</button>
      <button type="button" class="settings-test-btn" ${isNew ? 'disabled' : ''}>Test</button>
      ${isNew ? '<button type="button" class="settings-cancel-btn">Cancel</button>' : '<button type="button" class="settings-delete-btn">Delete</button>'}
      <span class="settings-row-status"></span>
    `;
    const nameInput = row.querySelector('.settings-account-name');
    const keyInput = row.querySelector('.settings-account-key');
    const saveBtn = row.querySelector('.settings-save-btn');
    const testBtn = row.querySelector('.settings-test-btn');
    const deleteBtn = row.querySelector('.settings-delete-btn');
    const cancelBtn = row.querySelector('.settings-cancel-btn');
    const statusEl = row.querySelector('.settings-row-status');
    let currentId = acc?.id || null;
    let currentName = name;

    saveBtn.addEventListener('click', async () => {
      const nameValue = nameInput.value.trim();
      const keyValue = keyInput.value.trim();
      if (!nameValue) { statusEl.textContent = 'enter an account name'; return; }
      // No key typed AND row already exists: treat as a rename.
      if (!keyValue && currentId) {
        if (nameValue === currentName) { statusEl.textContent = 'nothing to save'; return; }
        statusEl.textContent = 'renaming…';
        const rr = await window.catalase.settings.renameKeyAccount(provider, currentId, nameValue);
        if (!rr.ok) { statusEl.textContent = `error: ${rr.error.message}`; return; }
        currentName = nameValue;
        statusEl.textContent = 'renamed';
        return;
      }
      if (!keyValue) { statusEl.textContent = 'enter a key first'; return; }
      statusEl.textContent = 'saving…';
      let result = await window.catalase.settings.setKeyAccount(provider, { id: currentId, name: nameValue, key: keyValue });
      if (!result.ok && result.error.code === 'KEYRING_UNAVAILABLE') {
        statusEl.textContent = `error: ${result.error.message}`;
        const replaceBtn = document.createElement('button');
        replaceBtn.type = 'button';
        replaceBtn.className = 'settings-replace-btn';
        replaceBtn.textContent = 'Replace saved keys';
        statusEl.appendChild(replaceBtn);
        result = await new Promise((resolve) => {
          replaceBtn.addEventListener('click', async () => {
            replaceBtn.disabled = true;
            statusEl.textContent = 'saving…';
            resolve(await window.catalase.settings.setKeyAccount(provider, { id: currentId, name: nameValue, key: keyValue, replaceUnreadable: true }));
          }, { once: true });
        });
      }
      if (!result.ok) { statusEl.textContent = `error: ${result.error.message}`; return; }
      currentId = result.result.id;
      currentName = nameValue;
      keyInput.value = '';
      statusEl.textContent = 'saved';
      // Full re-render picks up the new id/masked placeholder and sorts the row
      // into its persisted position, but the user's focus is on this row — a
      // silent soft update keeps the row in place and only refreshes the model
      // selector + coding plans.
      renderCodingPlans();
      window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
      // Re-enable Test now that the account is saved.
      testBtn.disabled = false;
      // Swap Cancel for Delete on first save.
      if (cancelBtn) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'settings-delete-btn';
        del.textContent = 'Delete';
        del.addEventListener('click', () => removeAccount(provider, currentId, row, statusEl));
        cancelBtn.replaceWith(del);
      }
    });

    testBtn.addEventListener('click', async () => {
      statusEl.textContent = 'testing…';
      // If the user typed a new key but hasn't saved yet, test the typed value;
      // otherwise test the saved account by id.
      const inlineKey = keyInput.value.trim();
      const result = await window.catalase.settings.testKey(provider, inlineKey ? { key: inlineKey } : { accountId: currentId });
      statusEl.textContent = result.ok ? `ok — ${result.model} reachable` : `failed: ${result.error.message}`;
    });

    deleteBtn?.addEventListener('click', () => removeAccount(provider, currentId, row, statusEl));
    cancelBtn?.addEventListener('click', () => { row.remove(); });

    return row;
  }

  async function removeAccount(provider, id, row, statusEl) {
    if (!id) { row.remove(); return; }
    statusEl.textContent = 'deleting…';
    const result = await window.catalase.settings.deleteKeyAccount(provider, id);
    if (!result.ok) { statusEl.textContent = `error: ${result.error.message}`; return; }
    row.remove();
    renderCodingPlans();
    window.dispatchEvent(new Event(CODING_PLANS_CHANGED_EVENT));
  }

  function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Newsletter opt-in (docs/OPEN_SOURCE_STRATEGY.md): the quiet, persistent
  // opt-in. Subscribing is an explicit click; nothing fires on panel open or
  // close, and a failed POST degrades to inline status text only.
  //
  // Moved out of the About section and up to its own, first-visible
  // section (2026-10-14, user request) -- it used to live at the very
  // bottom of Settings, under About, where a user had to scroll past
  // every other section to find it. First/last name added the same day
  // (also user request) -- note portal.catalase.dev does not exist yet
  // (see OPEN_SOURCE_STRATEGY.md and every POST's own try/catch below),
  // so these fields have nowhere to actually land until that backend is
  // built; added now so the form doesn't need a second round of UI work
  // once it does.
  function renderNewsletter() {
    const bodyEl = container.querySelector('#newsletter-body');
    const inputStyle = 'background:var(--bg-input);color:var(--text);border:1px solid var(--border-strong);border-radius:var(--radius-sm);padding:4px 8px;font-size:12px;';
    bodyEl.innerHTML = `
      <div class="settings-row-status" id="about-newsletter-row">
        <label class="marketplace-fit-toggle" for="about-newsletter-email">Get release notes (about one email a month):</label>
        <input type="text" id="about-newsletter-firstname" placeholder="First name" style="${inputStyle}" />
        <input type="text" id="about-newsletter-lastname" placeholder="Last name" style="${inputStyle}" />
        <input type="email" id="about-newsletter-email" placeholder="you@example.com" style="${inputStyle}" />
        <button type="button" id="about-newsletter-btn" class="settings-save-btn">Subscribe</button>
        <span class="settings-row-status" id="about-newsletter-status"></span>
      </div>
    `;
    bodyEl.querySelector('#about-newsletter-btn').addEventListener('click', async () => {
      const statusEl = bodyEl.querySelector('#about-newsletter-status');
      const firstName = bodyEl.querySelector('#about-newsletter-firstname').value.trim();
      const lastName = bodyEl.querySelector('#about-newsletter-lastname').value.trim();
      const email = bodyEl.querySelector('#about-newsletter-email').value.trim();
      if (!firstName || !lastName) {
        statusEl.textContent = 'enter your first and last name first';
        return;
      }
      if (!email || !/.+@.+\..+/.test(email)) {
        statusEl.textContent = 'enter a valid email first';
        return;
      }
      statusEl.textContent = 'subscribing…';
      try {
        const res = await fetch('https://portal.catalase.dev/api/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ firstName, lastName, email, source: 'settings-newsletter', app: 'catalase-desktop' }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        statusEl.textContent = 'subscribed — thank you';
      } catch (err) {
        statusEl.textContent = `couldn't reach the server (${err.message})`;
      }
    });
  }

  // Auto-updater row (main/updater.js). The state subscription is made once
  // when the panel is built, not per open, so repeated opens never stack
  // listeners; it updates the About controls only while they exist.
  let latestUpdateState = null;
  function renderUpdateState(state) {
    latestUpdateState = state;
    const statusEl = container.querySelector('#update-status');
    const btn = container.querySelector('#update-action-btn');
    if (!statusEl || !btn || !state) return;
    const progress = state.percent != null ? ` — ${state.percent}%` : '';
    const text = {
      checking: 'Checking for updates…',
      current: "You're on the latest version.",
      downloading: `Downloading Catalase ${state.version || ''}${progress}…`,
      downloaded: state.installing
        ? 'Preparing to update. Catalase will restart in a moment…'
        : state.installError
          ? `${state.installError} Catalase ${state.version || ''} is still ready to install.`
          : `Catalase ${state.version || ''} is ready. Restart to install it.`,
      error: state.message,
      unsupported: state.message,
      'needs-activation': state.message,
    }[state.status] || '';
    statusEl.textContent = text;
    btn.textContent = state.status === 'downloaded' ? 'Restart to update' : 'Check for updates';
    btn.disabled = state.status === 'checking' || state.status === 'downloading' || state.status === 'unsupported' || state.installing === true;
  }
  window.catalase?.updater?.onState?.(renderUpdateState);

  // Activation row: official builds need a free registration to receive updates (main/updateAuth.js).
  function renderAuthStatus(s) {
    const row = container.querySelector('#update-auth-row');
    const statusEl = container.querySelector('#update-auth-status');
    const btn = container.querySelector('#update-auth-btn');
    if (!row || !statusEl || !btn || !s) return;
    row.style.display = statusEl.style.display = s.gated ? '' : 'none'; // a build from source has no update server
    btn.dataset.state = s.state;
    if (s.state === 'active') {
      statusEl.textContent = `Updates are activated${s.email ? ` for ${s.email}` : ''}.`;
      btn.textContent = 'Deactivate';
    } else if (s.state === 'pending') {
      statusEl.textContent = `Approve this code in your browser: ${s.userCode || ''}. Waiting…`;
      btn.textContent = 'Cancel';
    } else {
      statusEl.textContent = s.message || 'Updates are not activated. Registration is free.';
      btn.textContent = 'Activate updates';
    }
  }
  window.catalase?.updateAuth?.onStatus?.(renderAuthStatus);

  async function renderAbout() {
    const aboutBodyEl = container.querySelector('#about-body');
    let versionLine = '';
    try {
      const info = await window.catalase?.getAppInfo?.();
      if (info?.version) {
        // "label" is the human release name (0.0.01-Alpha); "version" is the
        // strict-semver build id the updater and backend compare.
        versionLine = info.label && info.label !== info.version
          ? `Catalase ${info.label} (build ${info.version}${info.build ? `+${info.build}` : ''}, ${info.channel || 'stable'} channel)`
          : `Catalase ${info.version}${info.build ? `+${info.build}` : ''} (${info.channel || 'stable'} channel)`;
      }
    } catch { /* version line is cosmetic — omit rather than block */ }
    aboutBodyEl.innerHTML = `
      <div class="settings-row-status">${versionLine || 'Catalase'} · Apache License 2.0 · catalase.dev</div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Updates</div>
        <button type="button" id="update-action-btn" class="settings-save-btn">Check for updates</button>
      </div>
      <div class="settings-row-status" id="update-status" role="status" aria-live="polite"></div>
      <div class="settings-row prefs-row" id="update-auth-row" hidden>
        <div class="settings-row-label">Update access</div>
        <button type="button" id="update-auth-btn" class="settings-save-btn">Activate updates</button>
      </div>
      <div class="settings-row-status" id="update-auth-status" role="status" aria-live="polite" hidden></div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Check automatically</div>
        <input type="checkbox" id="pref-auto-update" />
      </div>
      <div class="settings-row prefs-row">
        <div class="settings-row-label">Release channel</div>
        <select id="pref-update-channel">
          <option value="">Same as this build</option>
          <option value="alpha">Alpha</option>
          <option value="beta">Beta</option>
          <option value="stable">Stable</option>
        </select>
      </div>
      <div class="settings-row-status">Catalase looks for a new version shortly after it starts, then every few hours, and downloads it in the background. It is only installed when you click Restart to update.</div>
    `;
    const updateBtn = aboutBodyEl.querySelector('#update-action-btn');
    const autoBox = aboutBodyEl.querySelector('#pref-auto-update');
    try {
      const prefs = await window.catalase.preferences.getAll();
      autoBox.checked = prefs.updates?.autoCheck !== false;
    } catch { autoBox.checked = true; }
    const channelSel = aboutBodyEl.querySelector('#pref-update-channel');
    try {
      const prefs = await window.catalase.preferences.getAll();
      channelSel.value = prefs.updates?.channel || '';
    } catch { channelSel.value = ''; }
    channelSel.addEventListener('change', async () => {
      const envelope = await window.catalase.preferences.setSection('updates', { channel: channelSel.value || null });
      if (!envelope.ok) window.__catalaseShowToast?.({ message: `Could not save release channel: ${envelope.error.message}`, level: 'error' });
    });
    autoBox.addEventListener('change', async () => {
      const envelope = await window.catalase.preferences.setSection('updates', { autoCheck: autoBox.checked });
      if (!envelope.ok) {
        autoBox.checked = !autoBox.checked; // the save did not happen -- show reality
        window.__catalaseShowToast?.({ message: `Could not save update setting: ${envelope.error.message}`, level: 'error' });
      }
    });
    updateBtn.addEventListener('click', async () => {
      if (latestUpdateState?.status === 'downloaded') {
        updateBtn.disabled = true; // a second click would race the first; a failed install re-renders this row
        try {
          const result = await window.catalase.updater.install();
          if (result?.ok) return; // the app is quitting to install
          // A failed install is already shown beside the button; only toast what the row does not say.
          if (result && result.error !== latestUpdateState?.installError) window.__catalaseShowToast?.({ message: result.error, level: 'error' });
        } catch (err) {
          window.__catalaseShowToast?.({ message: `Could not start the update: ${err?.message || err}`, level: 'error' });
        }
        renderUpdateState(latestUpdateState);
      } else await window.catalase.updater.check();
    });
    const authBtn = aboutBodyEl.querySelector('#update-auth-btn');
    authBtn.addEventListener('click', async () => {
      const api = window.catalase.updateAuth;
      const state = authBtn.dataset.state;
      authBtn.disabled = true;
      try {
        renderAuthStatus(state === 'active' ? await api.deactivate() : state === 'pending' ? await api.cancel() : await api.activate());
      } catch (err) {
        window.__catalaseShowToast?.({ message: `Could not change update activation: ${err?.message || err}`, level: 'error' });
      }
      authBtn.disabled = false;
    });
    try { renderAuthStatus(await window.catalase.updateAuth.getStatus()); } catch { /* older preload: leave the row hidden */ }
    try { renderUpdateState(await window.catalase.updater.getState()); } catch { /* updater unavailable (older preload) -- leave the row idle */ }
  }

  closeBtn.addEventListener('click', () => {
    panelEl.hidden = true;
  });

  return {
    checkForUpdates: () => window.catalase?.updater?.check?.(),
    open: async () => {
      panelEl.hidden = false;
      renderKeybindings();
      renderNewsletter();
      await Promise.all([render(), renderModelRouting(), renderInferenceBackend(), renderOllama(), renderClaudeCodeCli(), renderCodingPlans(), renderEditorPrefs(), renderPrivacyPrefs(), renderBudgetPrefs(), renderHistoryPrefs(), renderAbout()]);
    },
    close: () => {
      panelEl.hidden = true;
    },
    toggle: async () => {
      if (panelEl.hidden) {
        panelEl.hidden = false;
        renderKeybindings();
        renderNewsletter();
      await Promise.all([render(), renderModelRouting(), renderInferenceBackend(), renderOllama(), renderClaudeCodeCli(), renderCodingPlans(), renderEditorPrefs(), renderPrivacyPrefs(), renderBudgetPrefs(), renderHistoryPrefs(), renderAbout()]);
      } else {
        panelEl.hidden = true;
      }
    },
  };
}
