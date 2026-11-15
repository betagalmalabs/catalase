// Catalase — inline (ghost-text) AI completion.
//
// Hooks Monaco's registerInlineCompletionsProvider, which already owns the
// hard parts: ghost-text rendering, Tab-to-accept, and Esc-to-dismiss are
// Monaco's own built-in commands, so this file does NOT reimplement them.
// What it adds is the debounce, the request lifecycle, and the caching that
// keep a per-keystroke network call from making the editor feel worse than
// no suggestions at all.
//
// Three things matter for this to feel right rather than annoying:
//   - Debounce. Firing on every keystroke would queue dozens of doomed
//     requests; we only ask once typing pauses.
//   - Cancellation. Monaco hands us a token that trips as soon as the user
//     types again; an in-flight response for a stale cursor position must
//     be dropped, not inserted.
//   - Silence on failure. Completion is speculative UI. A backend that is
//     down produces no suggestion and no error dialog — the editor simply
//     behaves as if the feature were off.

const BACKEND_URL = 'http://127.0.0.1:7432';

// Long enough that a normal typing burst produces one request instead of
// twenty; short enough that the pause before a suggestion doesn't feel like
// a hang. 300ms is the usual sweet spot for this interaction.
const DEBOUNCE_MS = 300;

// Never send the whole file — latency scales with prompt size and the
// backend truncates anyway. These bound what we read out of the model.
const PREFIX_CHARS = 2000;
const SUFFIX_CHARS = 500;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(id);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

export function createInlineCompletionProvider(monaco, { getModelId, isEnabled, onStatus } = {}) {
  // Cache keyed by exact cursor context. Re-triggering at an unchanged
  // position (Monaco does this on focus changes and after a dismissal)
  // must not re-hit the model.
  let lastKey = null;
  let lastCompletion = null;
  let inFlight = null;

  async function fetchCompletion(prefix, suffix, signal) {
    const model = getModelId?.() || undefined;
    const res = await fetch(`${BACKEND_URL}/api/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, suffix, model }),
      signal,
    });
    if (!res.ok) return null;
    return res.json();
  }

  const provider = {
    async provideInlineCompletions(model, position, context, token) {
      if (isEnabled && !isEnabled()) return { items: [] };

      const offset = model.getOffsetAt(position);
      const full = model.getValue();
      const prefix = full.slice(Math.max(0, offset - PREFIX_CHARS), offset);
      const suffix = full.slice(offset, offset + SUFFIX_CHARS);

      const key = `${model.uri.toString()}:${offset}:${prefix.slice(-80)}`;
      if (key === lastKey && lastCompletion) {
        return { items: [{ insertText: lastCompletion, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
      }

      // Abort whatever was in flight: its cursor position is now stale.
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      token.onCancellationRequested?.(() => controller.abort());

      try {
        await sleep(DEBOUNCE_MS, controller.signal);
        if (token.isCancellationRequested) return { items: [] };

        const started = performance.now();
        const data = await fetchCompletion(prefix, suffix, controller.signal);
        const elapsed = Math.round(performance.now() - started);

        if (!data || token.isCancellationRequested) return { items: [] };
        const text = data.completion || '';
        onStatus?.({ elapsedMs: elapsed, model: data.model, reason: data.reason, empty: !text });
        if (!text) return { items: [] };

        lastKey = key;
        lastCompletion = text;
        return {
          items: [{
            insertText: text,
            range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
          }],
        };
      } catch {
        // Aborted, or the backend is unreachable. Either way: no suggestion,
        // no error surfaced. Autocomplete failing must never interrupt typing.
        return { items: [] };
      }
    },

    freeInlineCompletions() {},
  };

  return provider;
}

export function registerInlineCompletion(monaco, editor, options = {}) {
  const provider = createInlineCompletionProvider(monaco, options);
  const disposable = monaco.languages.registerInlineCompletionsProvider({ pattern: '**' }, provider);

  // Tab-to-accept and Esc-to-dismiss are Monaco's own built-in inline-suggest
  // commands and are already bound — rebinding them here would fight the
  // editor. Alt+] (next suggestion) is the one that needs wiring, since it
  // maps to a command Monaco exposes but does not bind by default.
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketRight, () => {
    editor.trigger('catalase', 'editor.action.inlineSuggest.showNext', {});
  });
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketLeft, () => {
    editor.trigger('catalase', 'editor.action.inlineSuggest.showPrevious', {});
  });

  editor.updateOptions({ inlineSuggest: { enabled: true } });

  return disposable;
}
