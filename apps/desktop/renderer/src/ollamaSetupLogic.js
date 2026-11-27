// Pure helpers for local-model setup and custom model IDs. No DOM, no imports,
// so they run unchanged under node (scripts/test-ollama-setup.js) and in the
// renderer bundle.

/**
 * Turns GET /ollama/status into what the UI should show.
 * `status` is null when the backend itself could not be reached.
 * actions: ids the view renders as buttons.
 */
export function stateView(status) {
  if (!status) {
    return {
      state: 'backend_unreachable',
      label: 'checking…',
      tone: 'info',
      detail: 'The AI backend is not answering yet. Retrying…',
      actions: ['recheck'],
    };
  }
  // Ollama cannot serve right now, but llama.cpp is set up and Ollama has
  // already downloaded GGUF models it can run: local models work.
  if (status.fallback_ready) {
    const n = status.llamacpp?.gguf_model_count || 0;
    return {
      state: 'fallback',
      label: 'llama.cpp',
      tone: 'ok',
      detail: `Ollama isn't running, so Catalase is using llama.cpp with the ${n} model${n === 1 ? '' : 's'} Ollama already downloaded.`,
      actions: [],
    };
  }
  // llama.cpp is set up but has no models and Ollama can't supply any:
  // Catalase can download one directly -- no Ollama needed.
  if (status.llamacpp_needs_model) {
    const rec = status.recommended;
    return {
      state: 'llamacpp_no_models',
      label: 'no models',
      tone: 'warn',
      detail: rec
        ? `llama.cpp is set up but has no models yet. Install ${rec.name} (about ${rec.size_gb} GB)${rec.fits ? ', which fits this machine' : ', the smallest available'} — it downloads directly, no Ollama needed.`
        : 'llama.cpp is set up but has no models yet. Install one from the Marketplace — it downloads directly, no Ollama needed.',
      actions: rec ? ['install', 'marketplace', 'recheck'] : ['marketplace', 'recheck'],
      recommended: rec || null,
    };
  }
  switch (status.state) {
    case 'not_installed':
      return {
        state: 'not_installed',
        label: 'not installed',
        tone: 'warn',
        detail:
          'Ollama is not installed. Catalase runs local models through Ollama. Install it, then click Re-check — or skip this and use a cloud model with an API key.',
        actions: ['download', 'recheck', 'cloud'],
      };
    case 'not_running':
      return {
        state: 'not_running',
        label: 'not running',
        tone: 'warn',
        detail: 'Ollama is installed but not running. Start it to use local models.',
        actions: ['start', 'recheck', 'cloud'],
      };
    case 'no_models': {
      const rec = status.recommended;
      const detail = rec
        ? rec.fits
          ? `Ollama is running but has no models yet. Install one to start — we suggest ${rec.name} (about ${rec.size_gb} GB), which fits this machine.`
          : `Ollama is running but has no models yet. Every catalog model is larger than this machine's free memory; ${rec.name} (about ${rec.size_gb} GB) is the smallest, or use a cloud model.`
        : 'Ollama is running but has no models yet. Install one from the Marketplace.';
      return {
        state: 'no_models',
        label: 'no models',
        tone: 'warn',
        detail,
        actions: rec ? ['install', 'marketplace', 'recheck', 'cloud'] : ['marketplace', 'recheck', 'cloud'],
        recommended: rec || null,
      };
    }
    case 'ready': {
      const names = status.models || [];
      const shown = names.slice(0, 3).join(', ');
      return {
        state: 'ready',
        label: 'ready',
        tone: 'ok',
        detail: `Ollama is running with ${names.length} model${names.length === 1 ? '' : 's'}: ${shown}${names.length > 3 ? '…' : ''}`,
        actions: [],
      };
    }
    default:
      return { state: 'unknown', label: 'unknown', tone: 'info', detail: status.message || '', actions: ['recheck'] };
  }
}

/**
 * Interprets one NDJSON event from /ollama/pull or the Marketplace install
 * route. kind: success | error | warning | progress | status.
 */
export function describePullEvent(evt) {
  if (!evt || typeof evt !== 'object') return { kind: 'status', text: '', pct: null };
  if (evt.status === 'success') return { kind: 'success', text: 'done', pct: 100 };
  if (evt.status === 'warning') {
    return { kind: 'warning', text: evt.message || 'Warning', pct: null, code: evt.code || null };
  }
  if (evt.status === 'error' || evt.error) {
    return {
      kind: 'error',
      text: evt.error || 'Install failed.',
      pct: null,
      code: evt.code || null,
      canOverride: Boolean(evt.can_override),
      downloadUrl: evt.download_url || null,
    };
  }
  if (evt.total && evt.completed != null) {
    const pct = Math.min(100, Math.round((evt.completed / evt.total) * 100));
    return { kind: 'progress', text: `${evt.status || 'downloading'} — ${pct}%`, pct };
  }
  return { kind: 'status', text: evt.status || '', pct: null };
}

/**
 * What Settings > Local inference backend shows for the Auto / Ollama /
 * llama.cpp choice, from GET /system/inference-backend.
 */
export function backendChoiceView(status) {
  const pref = ['auto', 'ollama', 'llamacpp'].includes(status?.preference) ? status.preference : 'auto';
  const usable = Boolean(status?.usable);
  const n = status?.gguf_model_count || 0;
  const options = [
    { id: 'auto', label: 'Auto (recommended)' },
    { id: 'ollama', label: 'Ollama' },
    { id: 'llamacpp', label: 'llama.cpp' },
  ];
  let note;
  let warn = false;
  if (pref === 'auto') {
    note = "Uses Ollama whenever it is running. If Ollama isn't running, uses llama.cpp with the models Ollama has already downloaded.";
    if (!usable) note += " llama.cpp isn't set up yet, so Auto currently always uses Ollama.";
  } else if (pref === 'ollama') {
    note = 'Always uses Ollama. llama.cpp is never used.';
  } else if (!usable) {
    note = "llama.cpp is selected but isn't set up yet — set it up below, or chat will report an error. Switch to Auto or Ollama to keep chatting meanwhile.";
    warn = true;
  } else if (n === 0) {
    note = 'Always uses llama.cpp, but it has no models yet. Install one from the Marketplace — it downloads directly, no Ollama needed.';
    warn = true;
  } else {
    note = 'Always uses llama.cpp, running the models already downloaded (by Catalase or Ollama).';
  }
  const models = n
    ? `${n} downloaded model${n === 1 ? '' : 's'} that llama.cpp can run.`
    : 'No models found yet. Models you install from the Marketplace (or that Ollama already downloaded) will appear here.';
  return { pref, options, note, warn, models };
}

// ---- Custom model IDs for API providers -------------------------------------
//
// Any API provider's catalog can lag behind what the provider actually serves
// (new releases, fine-tunes, regional or preview models), so the picker lets
// the user add a model id by hand. Each provider maps to the litellm prefix
// the backend already routes on (litellm_adapter.PROVIDER_PREFIXES).

export const CUSTOM_MODELS_STORAGE_KEY = 'catalase.customModelIds';

export const CUSTOM_MODEL_PROVIDERS = [
  { id: 'openrouter', label: 'OpenRouter', prefix: 'openrouter/', strip: ['openrouter/'], placeholder: 'anthropic/claude-sonnet-4.5', allowSlash: true },
  { id: 'anthropic', label: 'Anthropic', prefix: 'anthropic/', strip: ['anthropic/'], placeholder: 'claude-sonnet-4-5' },
  { id: 'openai', label: 'OpenAI', prefix: 'openai/', strip: ['openai/'], placeholder: 'o3' },
  { id: 'google', label: 'Google (Gemini)', prefix: 'gemini/', strip: ['gemini/', 'google/'], placeholder: 'gemini-2.5-pro' },
  { id: 'zhipu', label: 'Z.ai / GLM', prefix: 'openai/', strip: ['openai/'], placeholder: 'glm-4.6', requiredStart: 'glm-' },
  // litellm routes both natively (groq/<model>, xai/<model>); keys attach
  // via litellm_adapter.py PROVIDER_PREFIXES. Model rows also appear
  // automatically via live discovery once a key is saved — these entries
  // cover the "type an id the discovery list doesn't have yet" case.
  { id: 'xai', label: 'xAI (Grok)', prefix: 'xai/', strip: ['xai/'], placeholder: 'grok-4' },
  { id: 'groq', label: 'Groq', prefix: 'groq/', strip: ['groq/'], placeholder: 'llama-3.3-70b-versatile' },
];

export function customProvider(id) {
  return CUSTOM_MODEL_PROVIDERS.find((p) => p.id === id) || null;
}

/**
 * Normalises what a user typed into a provider's bare model slug, or returns
 * {error}. Accepts the slug alone or with the provider's litellm prefix.
 */
export function parseCustomModelId(raw, providerId) {
  const provider = customProvider(providerId);
  if (!provider) return { error: 'Choose a provider.' };
  let id = String(raw ?? '').trim();
  if (!id) return { error: `Enter a model id like "${provider.placeholder}".` };
  // Only the chosen provider's own prefix is stripped: OpenRouter slugs
  // legitimately begin with "openai/" or "anthropic/" (vendor/model).
  for (const prefix of provider.strip) {
    if (id.startsWith(prefix)) {
      id = id.slice(prefix.length);
      break;
    }
  }
  // Slugs are letters, digits and . _ - : (plus / for OpenRouter's
  // vendor/model form). Anything else -- a pasted sentence, a URL, shell
  // punctuation -- never reaches the id sent to the provider.
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-:/]*$/.test(id) || id.endsWith('/') || id.includes('//')) {
    return { error: `Enter a model id like "${provider.placeholder}".` };
  }
  if (id.includes('/') && !provider.allowSlash) {
    return { error: `${provider.label} model ids have no "/". Use e.g. "${provider.placeholder}" (or pick OpenRouter for vendor/model ids).` };
  }
  if (provider.requiredStart && !id.startsWith(provider.requiredStart)) {
    return { error: `${provider.label} model ids start with "${provider.requiredStart}", e.g. "${provider.placeholder}".` };
  }
  // The backend routes "openai/glm-*" to Z.ai first, so an OpenAI model with
  // that name could never reach OpenAI; refuse rather than mis-route.
  if (providerId === 'openai' && id.startsWith('glm-')) {
    return { error: 'GLM models are served by Z.ai — choose "Z.ai / GLM" as the provider.' };
  }
  return { id };
}

/** The id the backend/litellm receives, e.g. ("anthropic","claude-x") -> "anthropic/claude-x". */
export function fullCustomModelId(providerId, slug) {
  const provider = customProvider(providerId);
  return provider ? `${provider.prefix}${slug}` : slug;
}

/**
 * Reads whatever is stored and returns a clean [{provider, id}] list.
 * Migrates the original format (a bare array of OpenRouter slugs) and drops
 * anything malformed, so a corrupted or hand-edited entry cannot break the
 * picker.
 */
export function normalizeStoredCustomModels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const entry = typeof item === 'string' ? { provider: 'openrouter', id: item } : item;
    if (!entry || typeof entry !== 'object') continue;
    const parsed = parseCustomModelId(entry.id, entry.provider);
    if (parsed.error) continue;
    const key = `${entry.provider}:${parsed.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: entry.provider, id: parsed.id });
  }
  return out;
}

/** Adds an entry. Returns {list, entry, error, duplicate}; never mutates `list`. */
export function addCustomModel(list, raw, providerId) {
  const current = normalizeStoredCustomModels(list);
  const parsed = parseCustomModelId(raw, providerId);
  if (parsed.error) return { list: current, entry: null, error: parsed.error, duplicate: false };
  const entry = { provider: providerId, id: parsed.id };
  if (current.some((e) => e.provider === providerId && e.id === parsed.id)) {
    return { list: current, entry, error: null, duplicate: true };
  }
  return { list: [...current, entry], entry, error: null, duplicate: false };
}

/** Removes by the full backend id (what picker rows carry). */
export function removeCustomModel(list, fullId) {
  return normalizeStoredCustomModels(list).filter((e) => fullCustomModelId(e.provider, e.id) !== fullId);
}

/** Case-insensitive substring filter over id + label, for the picker search. */
export function filterModelsByQuery(models, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return models;
  const terms = q.split(/\s+/);
  return models.filter((m) => {
    const hay = `${m.id || ''} ${m.label || ''}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}
