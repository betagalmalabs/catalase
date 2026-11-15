// Catalase — toast notifications.
//
// Replaces window.alert() for file/IPC errors. alert() is modal: it blocks
// the whole renderer until dismissed, which is disproportionate for "could
// not read that file" and actively harmful if an error fires while the user
// is mid-keystroke. Toasts are non-blocking, stack, and auto-dismiss.
//
// Structured errors (spec UX-09) always carry both what went wrong AND what
// to do next, so this renders `message` and `hint` as distinct lines rather
// than concatenating them into one wall of text.

const AUTO_DISMISS_MS = { info: 4000, warning: 8000, error: 12000 };

// Crash-reporter opt-in (docs/OPEN_SOURCE_STRATEGY.md): the one email-capture
// point that is also a genuine user benefit — "email me when this is fixed".
// Nothing is ever sent without an explicit click on Send; the email is only
// remembered locally (localStorage) so a repeat report is one click instead
// of retyping. Endpoint is a placeholder until the Catalase portal exists;
// a failed POST degrades to an inline message, never a blocking error —
// this feature must never turn a crash into a second crash.
const CRASH_REPORT_ENDPOINT = 'https://portal.catalase.dev/api/crash-reports';
const CRASH_REPORTER_EMAIL_KEY = 'catalase.crashReporter.email';

let hostEl = null;

function ensureHost() {
  if (hostEl && document.body.contains(hostEl)) return hostEl;
  hostEl = document.createElement('div');
  hostEl.className = 'toast-host';
  hostEl.id = 'toast-host';
  document.body.appendChild(hostEl);
  return hostEl;
}

/**
 * @param {object} opts
 * @param {string} opts.message  What went wrong.
 * @param {string} [opts.hint]   What the user can do about it.
 * @param {string} [opts.code]   Structured error code, shown as a tag.
 * @param {'info'|'warning'|'error'} [opts.level]
 * @param {number} [opts.timeoutMs] Override auto-dismiss; 0 pins it open.
 */
export function showToast({ message, hint, code, level = 'error', timeoutMs } = {}) {
  if (!message) return null;
  const host = ensureHost();

  const el = document.createElement('div');
  el.className = `toast toast-${level}`;
  el.setAttribute('role', level === 'error' ? 'alert' : 'status');
  el.innerHTML = `
    <div class="toast-body">
      ${code ? `<span class="toast-code">${code}</span>` : ''}
      <span class="toast-message"></span>
      ${hint ? '<div class="toast-hint"></div>' : ''}
    </div>
    <button type="button" class="toast-close" aria-label="Dismiss">×</button>
  `;
  // textContent, not innerHTML: an error message can contain a file path or
  // model output with angle brackets, which must never be parsed as markup.
  el.querySelector('.toast-message').textContent = message;
  if (hint) el.querySelector('.toast-hint').textContent = hint;

  const dismiss = () => {
    el.classList.add('toast-leaving');
    setTimeout(() => el.remove(), 200);
  };
  el.querySelector('.toast-close').addEventListener('click', dismiss);

  host.appendChild(el);

  const ms = timeoutMs !== undefined ? timeoutMs : AUTO_DISMISS_MS[level];
  // 0 pins the toast open — used for errors the user must acknowledge.
  if (ms > 0) setTimeout(dismiss, ms);

  return { dismiss, element: el };
}

/**
 * Opt-in "email me when this is fixed" affordance for pinned error toasts.
 * Collapsed by default (one quiet link); expands to email + Send. Consent is
 * the click — nothing is stored or transmitted until then.
 */
function addCrashReportAffordance(toastEl, { kind, message, stack } = {}) {
  const body = toastEl.querySelector('.toast-body');
  if (!body) return;

  const wrap = document.createElement('div');
  wrap.className = 'toast-crash-report';
  wrap.innerHTML = `
    <button type="button" class="toast-crash-report-toggle">Email me when this is fixed</button>
    <div class="toast-crash-report-form" hidden>
      <input type="email" class="toast-crash-report-email" placeholder="you@example.com" />
      <button type="button" class="toast-crash-report-send">Send</button>
      <div class="toast-crash-report-note">Sends this error report (kind + message + stack) with your email. Nothing is sent automatically.</div>
      <div class="toast-crash-report-status" role="status"></div>
    </div>
  `;
  body.appendChild(wrap);

  const toggle = wrap.querySelector('.toast-crash-report-toggle');
  const form = wrap.querySelector('.toast-crash-report-form');
  const emailInput = wrap.querySelector('.toast-crash-report-email');
  const sendBtn = wrap.querySelector('.toast-crash-report-send');
  const statusEl = wrap.querySelector('.toast-crash-report-status');

  try {
    const remembered = localStorage.getItem(CRASH_REPORTER_EMAIL_KEY);
    if (remembered) emailInput.value = remembered;
  } catch { /* localStorage unavailable (e.g. hardened profile) — retype each time */ }

  toggle.addEventListener('click', () => {
    form.hidden = !form.hidden;
    if (!form.hidden) emailInput.focus();
  });

  sendBtn.addEventListener('click', async () => {
    const email = emailInput.value.trim();
    const status = (text) => { statusEl.textContent = text; };
    if (!email || !/.+@.+\..+/.test(email)) { status('Enter a valid email first.'); return; }
    sendBtn.disabled = true;
    status('Sending…');
    try {
      const res = await fetch(CRASH_REPORT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, kind, message, stack, app: 'catalase-desktop', version: window.catalase?.appVersion || undefined }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      try { localStorage.setItem(CRASH_REPORTER_EMAIL_KEY, email); } catch { /* non-fatal */ }
      status('Sent — thank you. We will email you when this is fixed.');
      toggle.textContent = 'Report sent';
      toggle.disabled = true;
      form.hidden = true;
    } catch (err) {
      status(`Couldn't send (${err.message}). You can report this manually via GitHub issues instead.`);
      sendBtn.disabled = false;
    }
  });
}

/** Convenience for the `{code, message, hint}` shape the backend returns. */
export function showErrorToast(error) {
  if (!error) return null;
  return showToast({
    message: error.message || String(error),
    hint: error.hint,
    code: error.code,
    level: 'error',
  });
}

/**
 * Last-resort safety net for uncaught renderer bugs. Without this, any error
 * outside the IPC/WebSocket paths that already handle their own failures
 * dies silently in the console and the UI just appears frozen — the user
 * gets no signal at all that something broke.
 */
export function installGlobalErrorHandler({ onError } = {}) {
  // Identical errors can fire dozens of times a second (a broken module
  // loader retrying, say). Showing one pinned toast per occurrence buries
  // the UI — which is exactly what happened with the Monaco worker bug —
  // and floods the log with duplicates. Collapse repeats of the same
  // message instead, so both stay readable.
  const seen = new Map();
  const DUPLICATE_WINDOW_MS = 5000;

  const report = (kind, detail) => {
    const message = String(detail?.message || detail);

    // ResizeObserver's own loop-limit warnings are a benign Chromium quirk
    // (browsers normally swallow them silently) — surfacing them as a
    // pinned "Something went wrong" toast scares users over nothing.
    if (/ResizeObserver loop/i.test(message)) {
      console.warn(`[catalase] suppressed benign error (${kind}):`, detail);
      return;
    }

    const now = Date.now();
    const lastSeen = seen.get(message);
    const isRepeat = lastSeen && now - lastSeen < DUPLICATE_WINDOW_MS;
    seen.set(message, now);

    console.error(`[catalase] uncaught ${kind}:`, detail);

    // Always logged, even when the toast is suppressed: a repeat is still
    // evidence, and the log is what gets attached to a bug report.
    window.catalase?.errorLog?.append({
      kind,
      message,
      detail: detail?.stack || undefined,
    });

    if (!isRepeat) {
      const toast = showToast({
        message: 'Something went wrong inside Catalase.',
        // The raw error is the actionable part for a bug report, but it is
        // truncated: a full stack in a toast is unreadable and pushes the
        // dismiss button off screen.
        hint: message.slice(0, 200),
        code: kind,
        level: 'error',
        timeoutMs: 0,
      });
      // The opt-in crash reporter rides only on this pinned global-error
      // toast — ordinary transient toasts (file-not-found etc.) never
      // grow an email form; they auto-dismiss and aren't crash reports.
      if (toast) addCrashReportAffordance(toast.element, { kind, message, stack: detail?.stack });
    }
    onError?.(kind, detail);
  };

  window.addEventListener('error', (event) => {
    report('UNCAUGHT_ERROR', event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    report('UNHANDLED_REJECTION', event.reason);
  });
}
