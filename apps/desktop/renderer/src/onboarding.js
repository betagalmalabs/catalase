// Catalase — first-run onboarding.
//
// Shown once, on the first launch with no configuration. Everything here is
// reachable from Settings afterwards; this exists because a new user does
// not yet know Settings has these sections, and an editor that silently
// produces no suggestions looks broken rather than unconfigured.
//
// Two rules it follows:
//   - Never blocks. Skip is always available and the editor is usable
//     immediately behind it. UX-08's "dismissible in one click" applies to
//     first-run just as much as to the session-restore banner.
//   - Never claims success it has not verified. Each step checks real state
//     (Ollama answering, a CLI on PATH, a key that passed a live test)
//     rather than marking itself done because the user clicked a button.

const BACKEND_URL = 'http://127.0.0.1:7432';
const SEEN_KEY = 'catalase.onboarding.completed';

export function createOnboarding(container, { onOpenSettings, onOpenMarketplace } = {}) {
  container.innerHTML = `
    <div class="onboarding-overlay" id="onboarding-overlay" hidden>
      <div class="onboarding-card">
        <div class="onboarding-header">
          <span>Welcome to Catalase</span>
          <button type="button" id="onboarding-skip" title="You can do all of this later in Settings">Skip</button>
        </div>
        <div class="onboarding-body">
          <p class="onboarding-intro">
            Catalase runs AI models on your machine by default. One step is required; the rest are optional.
          </p>

          <div class="onboarding-step" id="onboarding-step-ollama">
            <div class="onboarding-step-head">
              <span class="onboarding-step-num">1</span>
              <span class="onboarding-step-title">Local model <em>(required for suggestions)</em></span>
              <span class="onboarding-step-state" id="onboarding-ollama-state">checking…</span>
            </div>
            <div class="onboarding-step-detail" id="onboarding-ollama-detail"></div>
            <div class="onboarding-step-actions">
              <button type="button" id="onboarding-recheck-ollama">Re-check</button>
              <button type="button" id="onboarding-open-marketplace">Browse models</button>
            </div>
          </div>

          <div class="onboarding-step" id="onboarding-step-plan">
            <div class="onboarding-step-head">
              <span class="onboarding-step-num">2</span>
              <span class="onboarding-step-title">Cloud model <em>(optional)</em></span>
              <span class="onboarding-step-state" id="onboarding-plan-state">optional</span>
            </div>
            <div class="onboarding-step-detail" id="onboarding-plan-detail">
              Use a subscription you already pay for, or add an API key. Both live in Settings.
            </div>
            <div class="onboarding-step-actions">
              <button type="button" id="onboarding-open-settings">Open Settings</button>
            </div>
          </div>

          <div class="onboarding-step">
            <div class="onboarding-step-head">
              <span class="onboarding-step-num">3</span>
              <span class="onboarding-step-title">Stay updated <em>(optional)</em></span>
              <span class="onboarding-step-state" id="onboarding-subscribe-state">optional</span>
            </div>
            <div class="onboarding-step-detail">
              Get release notes and new-model announcements. One email a month at most; no account needed to use Catalase.
            </div>
            <div class="onboarding-step-actions">
              <input type="text" id="onboarding-subscribe-firstname" placeholder="First name" />
              <input type="text" id="onboarding-subscribe-lastname" placeholder="Last name" />
              <input type="email" id="onboarding-subscribe-email" placeholder="you@example.com" />
              <button type="button" id="onboarding-subscribe-btn">Subscribe</button>
            </div>
          </div>

          <div class="onboarding-step">
            <div class="onboarding-step-head">
              <span class="onboarding-step-num">4</span>
              <span class="onboarding-step-title">Start working</span>
            </div>
            <div class="onboarding-step-detail">
              Open a folder, then type. <kbd>Tab</kbd> accepts a suggestion,
              <kbd>Esc</kbd> dismisses it. Chat is on the right.
            </div>
          </div>
        </div>
        <div class="onboarding-footer">
          <button type="button" id="onboarding-done" class="onboarding-primary btn-primary">Start using Catalase</button>
        </div>
      </div>
    </div>
  `;

  const overlayEl = container.querySelector('#onboarding-overlay');
  const ollamaStateEl = container.querySelector('#onboarding-ollama-state');
  const ollamaDetailEl = container.querySelector('#onboarding-ollama-detail');
  const planStateEl = container.querySelector('#onboarding-plan-state');

  function close() {
    overlayEl.hidden = true;
    try {
      localStorage.setItem(SEEN_KEY, new Date().toISOString());
    } catch {
      // A blocked localStorage should not prevent dismissal — worst case
      // the wizard shows again next launch, which is far better than a
      // wizard that cannot be closed.
    }
  }

  async function checkOllama() {
    ollamaStateEl.textContent = 'checking…';
    ollamaStateEl.className = 'onboarding-step-state';
    try {
      const res = await fetch(`${BACKEND_URL}/ollama/models`);
      const models = (await res.json()).models || [];
      if (models.length > 0) {
        const names = models.map((m) => m.name || m.model).filter(Boolean);
        ollamaStateEl.textContent = 'ready';
        ollamaStateEl.classList.add('onboarding-state-ok');
        ollamaDetailEl.textContent = `Ollama is running with ${names.length} model${names.length === 1 ? '' : 's'}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`;
      } else {
        ollamaStateEl.textContent = 'no models';
        ollamaStateEl.classList.add('onboarding-state-warn');
        ollamaDetailEl.textContent = 'Ollama is running but has no models. Pull one: ollama pull qwen2.5-coder:1.5b — or use Browse models.';
      }
    } catch {
      ollamaStateEl.textContent = 'not detected';
      ollamaStateEl.classList.add('onboarding-state-warn');
      ollamaDetailEl.textContent = 'Ollama was not reachable on localhost:11434. Install it from ollama.com, then run: ollama pull qwen2.5-coder:1.5b';
    }
  }

  async function checkPlans() {
    try {
      const res = await fetch(`${BACKEND_URL}/coding-plans`);
      const providers = (await res.json()).providers || [];
      const connected = providers.filter((p) => p.installed === true);
      if (connected.length > 0) {
        planStateEl.textContent = `${connected.length} available`;
        planStateEl.classList.add('onboarding-state-ok');
        container.querySelector('#onboarding-plan-detail').textContent =
          `Found: ${connected.map((p) => p.label).join(', ')}. Sign in via its own CLI — Catalase never sees your credentials.`;
      }
    } catch {
      // Optional step; a backend that is not up yet is not worth an error.
    }
  }

  // Newsletter signup (docs/OPEN_SOURCE_STRATEGY.md): purely opt-in and
  // skippable like every other step — subscribing is a click on Subscribe,
  // nothing fires on Skip/Done. Endpoint is a placeholder until the Catalase
  // portal exists; failure degrades to an inline state, never an error toast,
  // and never blocks closing the wizard.
  container.querySelector('#onboarding-subscribe-btn').addEventListener('click', async () => {
    const stateEl = container.querySelector('#onboarding-subscribe-state');
    const firstName = container.querySelector('#onboarding-subscribe-firstname').value.trim();
    const lastName = container.querySelector('#onboarding-subscribe-lastname').value.trim();
    const email = container.querySelector('#onboarding-subscribe-email').value.trim();
    if (!firstName || !lastName) {
      stateEl.textContent = 'enter your first and last name';
      stateEl.className = 'onboarding-step-state onboarding-state-warn';
      return;
    }
    if (!email || !/.+@.+\..+/.test(email)) {
      stateEl.textContent = 'enter a valid email';
      stateEl.className = 'onboarding-step-state onboarding-state-warn';
      return;
    }
    stateEl.textContent = 'subscribing…';
    stateEl.className = 'onboarding-step-state';
    try {
      const res = await fetch('https://portal.catalase.dev/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstName, lastName, email, source: 'onboarding', app: 'catalase-desktop' }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      stateEl.textContent = 'subscribed';
      stateEl.className = 'onboarding-step-state onboarding-state-ok';
    } catch {
      stateEl.textContent = "couldn't reach the server — try again later";
      stateEl.className = 'onboarding-step-state onboarding-state-warn';
    }
  });

  container.querySelector('#onboarding-skip').addEventListener('click', close);
  container.querySelector('#onboarding-done').addEventListener('click', close);
  container.querySelector('#onboarding-recheck-ollama').addEventListener('click', checkOllama);
  container.querySelector('#onboarding-open-marketplace').addEventListener('click', () => {
    close();
    onOpenMarketplace?.();
  });
  container.querySelector('#onboarding-open-settings').addEventListener('click', () => {
    close();
    onOpenSettings?.();
  });

  return {
    hasBeenSeen() {
      try {
        return Boolean(localStorage.getItem(SEEN_KEY));
      } catch {
        return false;
      }
    },
    async show() {
      overlayEl.hidden = false;
      await Promise.all([checkOllama(), checkPlans()]);
    },
    close,
    /** Shows the wizard only on a genuine first run. */
    async showIfFirstRun() {
      if (this.hasBeenSeen()) return false;
      await this.show();
      return true;
    },
  };
}
