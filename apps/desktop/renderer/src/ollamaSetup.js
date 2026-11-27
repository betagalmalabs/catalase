// Local-model (Ollama) setup UI: shows whether Ollama is missing, stopped,
// empty or ready, and lets the user fix each state without leaving the app —
// including installing one model during first run.
//
// Used in two places: the first-run wizard's "Local model" step
// (createOllamaSetup) and a dismissible banner for later (createOllamaBanner)
// when Ollama goes missing or empty after onboarding.

import { OLLAMA_MODELS_CHANGED_EVENT } from './modelSelector.js';
import { stateView, describePullEvent } from './ollamaSetupLogic.js';

const BACKEND_URL = 'http://127.0.0.1:7432';

export async function fetchOllamaStatus() {
  try {
    const res = await fetch(`${BACKEND_URL}/ollama/status`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * @param {{stateEl:HTMLElement, detailEl:HTMLElement, actionsEl:HTMLElement, progressEl:HTMLElement}} els
 * @param {{onOpenMarketplace?:Function, onOpenSettings?:Function, onStateChange?:Function}} opts
 */
export function createOllamaSetup(els, { onOpenMarketplace, onOpenSettings, onStateChange } = {}) {
  const { stateEl, detailEl, actionsEl, progressEl } = els;
  let installing = false;
  let lastState = null;

  function setProgress(text, tone) {
    progressEl.textContent = text || '';
    progressEl.className = `ollama-setup-progress${tone ? ` ollama-setup-${tone}` : ''}`;
    progressEl.hidden = !text;
  }

  function button(label, handler, { primary = false, disabled = false } = {}) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (primary) b.classList.add('btn-primary');
    b.disabled = disabled;
    b.addEventListener('click', handler);
    return b;
  }

  async function installModel(tag, { force = false } = {}) {
    if (installing) return;
    installing = true;
    render(lastView, { busy: true });
    setProgress('starting…');
    let sawSuccess = false;
    let failure = null;
    try {
      const res = await fetch(`${BACKEND_URL}/ollama/pull?model=${encodeURIComponent(tag)}${force ? '&force=true' : ''}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = describePullEvent(JSON.parse(line));
          if (ev.kind === 'success') sawSuccess = true;
          else if (ev.kind === 'error') failure = ev;
          else if (ev.kind === 'warning') setProgress(ev.text, 'warn');
          else if (ev.text) setProgress(ev.text);
        }
      }
    } catch (err) {
      failure = { text: `Could not reach the AI backend (${err.message}).`, canOverride: false };
    }
    installing = false;
    if (failure) {
      setProgress(failure.text, 'error');
      // A RAM-only refusal can be overridden by the user for a bigger machine;
      // a full disk cannot.
      if (failure.canOverride) {
        const again = button('Install anyway', () => installModel(tag, { force: true }));
        actionsEl.appendChild(again);
      }
      if (failure.downloadUrl) window.catalase?.openExternal?.(failure.downloadUrl);
      render(lastView, { keepProgress: true });
      return;
    }
    if (!sawSuccess) {
      setProgress('The install ended before finishing. Click Install to resume.', 'error');
      render(lastView, { keepProgress: true });
      return;
    }
    setProgress('Installed.', 'ok');
    window.dispatchEvent(new Event(OLLAMA_MODELS_CHANGED_EVENT));
    await refresh({ keepProgress: true });
  }

  let lastView = stateView(null);

  function render(view, { busy = false, keepProgress = false } = {}) {
    lastView = view;
    stateEl.textContent = view.label;
    stateEl.className = `onboarding-step-state onboarding-state-${view.tone === 'ok' ? 'ok' : view.tone === 'warn' ? 'warn' : 'info'}`;
    detailEl.textContent = view.detail;
    if (!keepProgress && !busy) setProgress('');
    actionsEl.innerHTML = '';
    for (const id of view.actions) {
      if (id === 'download') {
        actionsEl.appendChild(button('Download Ollama', () => window.catalase?.openExternal?.('https://ollama.com/download'), { primary: true }));
      } else if (id === 'start') {
        actionsEl.appendChild(
          button('Start Ollama', async () => {
            setProgress('starting Ollama…');
            try {
              const res = await fetch(`${BACKEND_URL}/ollama/start`, { method: 'POST' });
              const body = await res.json();
              if (body.error) setProgress(body.error, 'error');
            } catch (err) {
              setProgress(`Could not reach the AI backend (${err.message}).`, 'error');
            }
            await refresh({ keepProgress: true });
          }, { primary: true, disabled: busy })
        );
      } else if (id === 'install' && view.recommended) {
        const rec = view.recommended;
        actionsEl.appendChild(
          button(`Install ${rec.name} (${rec.size_gb} GB)`, () => installModel(rec.ollama_tag), { primary: true, disabled: busy })
        );
      } else if (id === 'marketplace') {
        actionsEl.appendChild(button('Browse models', () => onOpenMarketplace?.(), { disabled: busy }));
      } else if (id === 'recheck') {
        actionsEl.appendChild(button('Re-check', () => refresh(), { disabled: busy }));
      } else if (id === 'cloud') {
        actionsEl.appendChild(button('Use a cloud API key', () => onOpenSettings?.(), { disabled: busy }));
      }
    }
    if (view.state !== lastState) {
      lastState = view.state;
      onStateChange?.(view);
    }
  }

  async function refresh(opts = {}) {
    stateEl.textContent = 'checking…';
    const status = await fetchOllamaStatus();
    render(stateView(status), opts);
    return status;
  }

  return { refresh, installModel };
}

/**
 * Slim banner for after onboarding. Shown only while Ollama cannot serve a
 * model; dismissible per state so a user who deliberately runs cloud-only is
 * not nagged.
 */
export function createOllamaBanner(host, { onOpenMarketplace, onOpenSettings } = {}) {
  host.innerHTML = `
    <div class="ollama-banner" hidden>
      <div class="ollama-banner-text">
        <strong>Local models: <span class="ollama-banner-state"></span></strong>
        <span class="ollama-banner-detail"></span>
        <span class="ollama-banner-progress" hidden></span>
      </div>
      <div class="ollama-banner-actions"></div>
      <button type="button" class="ollama-banner-dismiss" title="Hide until something changes">×</button>
    </div>`;
  const root = host.querySelector('.ollama-banner');
  const dismissedFor = new Set();
  let current = null;

  const setup = createOllamaSetup(
    {
      stateEl: root.querySelector('.ollama-banner-state'),
      detailEl: root.querySelector('.ollama-banner-detail'),
      actionsEl: root.querySelector('.ollama-banner-actions'),
      progressEl: root.querySelector('.ollama-banner-progress'),
    },
    {
      onOpenMarketplace,
      onOpenSettings,
      onStateChange: (view) => {
        current = view.state;
        root.hidden = ['ready', 'fallback', 'backend_unreachable'].includes(view.state) || dismissedFor.has(view.state);
      },
    }
  );

  root.querySelector('.ollama-banner-dismiss').addEventListener('click', () => {
    if (current) dismissedFor.add(current);
    root.hidden = true;
  });
  window.addEventListener(OLLAMA_MODELS_CHANGED_EVENT, () => setup.refresh());
  return setup;
}
