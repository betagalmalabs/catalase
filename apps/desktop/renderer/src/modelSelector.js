// Catalase — model selector dropdown (status-bar style, grouped by
// Cloud / Local per spec). Selection is session-scoped and sent with each
// chat request (see chatPanel.js) — no restart, no config file.
//
// The "Local (Ollama)" group used to be a fixed array of three tags. Any
// model pulled afterward via the Marketplace (e.g. Gemma 4) showed
// "Installed" there but never appeared here, because nothing re-read what
// Ollama actually has on disk. Fixed by fetching GET /ollama/models (the
// same endpoint the Marketplace and onboarding screens already use as
// their source of truth) and merging it into the static list below, so a
// newly pulled model shows up without a hardcoded-list update.

import { runOnEveryBackendReady } from './startupGate.js';
import {
  CUSTOM_MODELS_STORAGE_KEY,
  CUSTOM_MODEL_PROVIDERS,
  addCustomModel,
  customProvider,
  filterModelsByQuery,
  fullCustomModelId,
  normalizeStoredCustomModels,
  removeCustomModel,
} from './ollamaSetupLogic.js';

const BACKEND_URL = 'http://127.0.0.1:7432';

// Where the selection is remembered between app launches. Without this the
// selector re-defaulted on every restart, so a user who deliberately picked
// a cheap model kept finding themselves back on whatever the fallback chain
// resolved to.
const SELECTED_MODEL_STORAGE_KEY = 'catalase.selectedModel';

// Last-resort defaults when no local model is installed, cheapest first, so
// an empty/unknown selection never lands on a flagship cloud model by
// accident. Only used when the id is actually present in the catalog.
const CHEAP_CLOUD_FALLBACKS = [
  'gemini/gemini-2.0-flash',
  'gemini/gemini-2.5-flash',
  'openai/gpt-4o-mini',
  'anthropic/claude-haiku-4-5-20251001',
];

// A local (Ollama/llama.cpp) model id, mirroring litellm_adapter.is_local_model:
// a bare "name:tag" with no provider slash, or an explicit local prefix.
function isLocalModelValue(value) {
  return value.startsWith('ollama/') || value.startsWith('hf.co/') || (value.includes(':') && !value.includes('/'));
}

export function loadSelectedModel() {
  try {
    return localStorage.getItem(SELECTED_MODEL_STORAGE_KEY) || null;
  } catch {
    return null; // private window / blocked storage: fall back to the chain
  }
}

export function saveSelectedModel(value) {
  try {
    if (value) localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, value);
  } catch {
    /* storage unavailable — selection just won't persist */
  }
}

function labelForOllamaTag(tag) {
  // Best-effort human label from a raw Ollama tag (e.g. "gemma3:4b" ->
  // "Gemma3 4B"). Falls back to the raw tag for anything unrecognized —
  // an ugly-but-correct label beats a missing model.
  const [name, size] = tag.split(':');
  const prettyName = name.replace(/(^|[-_])([a-z])/g, (_, sep, c) => (sep ? ' ' : '') + c.toUpperCase());
  return size ? `${prettyName} ${size.toUpperCase()}` : prettyName;
}

async function fetchInstalledOllamaTags() {
  // Routed through the main-process HTTP relay (1.0.22 workaround), not a
  // plain fetch() -- found live: this exact call hung indefinitely (never
  // resolved OR rejected, confirmed via a 5s AbortController) when it fired
  // at app startup alongside several other concurrent requests, on a
  // machine where Chromium's own networking is confirmed broken under load
  // (see main/wsRelay.js and main/httpRelay.js for the full RCA). See
  // httpRelay.js's doc comment for the { ok, json } response shape.
  try {
    const res = await window.catalase.httpRelay.request('/ollama/models');
    if (!res.ok) return [];
    return (res.json?.models || [])
      .map((m) => m.name || m.model)
      .filter(Boolean);
  } catch {
    // Ollama not running, or the sidecar isn't up yet — degrade to the
    // static fallback list rather than leaving the selector empty.
    return [];
  }
}

// Claude Code's CLI adapter accepts a per-request --model alias
// (main.py's _parse_claude_code_cli_model parses the 'claude-code-cli:
// <alias>' suffix), so it gets one dropdown entry per alias rather than
// one entry for the whole provider the way every other coding-plan CLI
// does (their provider id doubles as the model id -- see main.py's
// CLI_CODING_PLAN_MODEL_IDS).
const CLAUDE_CODE_CLI_ALIASES = [
  { alias: 'sonnet', label: 'Sonnet' },
  { alias: 'opus', label: 'Opus' },
  { alias: 'haiku', label: 'Haiku' },
];

// Every non-Claude-Code CLI provider id from coding_plan_providers.py that
// can appear as a bare model id (see buildSubscriptionModels' else branch
// below). Exported so chatPanel.js's local-only privacy-mode check can
// recognize these as real network calls needing to be blocked, the same
// way it already special-cases 'claude-code-cli' -- these have
// `provider: null` (no BYOK key) but are NOT local models, so the generic
// `Boolean(selectedModel.provider)` check alone would miss them.
export const CLI_SUBSCRIPTION_PROVIDER_IDS = [
  'github-copilot-cli',
  'openai-codex-cli',
  'gemini-cli',
  'qwen-code-cli',
  'amazon-q-cli',
  'opencode-cli',
];

export function isCliSubscriptionModelId(id) {
  // 'startsWith' + exact-match .includes() both miss a compound
  // '<provider-id>:<model-id>' id (e.g. 'opencode-cli:openai/gpt-4o') for
  // any provider besides claude-code-cli -- prefix-match every provider id
  // the same way claude-code-cli already is, so a per-model CLI pick is
  // still recognized as a real network call for privacy-mode purposes.
  return CLI_SUBSCRIPTION_PROVIDER_IDS.some((pid) => id === pid || id.startsWith(pid + ':')) || id.startsWith('claude-code-cli');
}

async function fetchOpenRouterModels() {
  // Public, unauthenticated catalog (main.py's /openrouter/models, itself
  // cache-first against OpenRouter's real /api/v1/models) -- a read-only
  // list, so no per-session refresh trigger is needed the way Ollama/
  // coding-plan state has: the backend's own 24h cache is the only
  // staleness control this needs. Degrades to [] on any failure, same as
  // every other fetch* helper here. Routed through the IPC HTTP relay, not
  // a plain fetch() -- same startup-concurrency hang as
  // fetchInstalledOllamaTags above (see httpRelay.js's doc comment).
  try {
    const res = await window.catalase.httpRelay.request('/openrouter/models');
    if (!res.ok) return [];
    return res.json?.models || [];
  } catch {
    return [];
  }
}

async function fetchCodingPlanProviders() {
  const providers = await fetchCodingPlanProvidersOrNull();
  return providers || [];
}

// Same data, but distinguishes "fetch failed" (null) from "genuinely none"
// ([]). Real bug found 2026-10-12: refreshSubscriptionModels cleared the
// ENTIRE subscription model list on any transient /coding-plans failure --
// one blip silently deleted every Claude Code / Copilot / Codex entry and,
// if one of those was selected, silently reassigned the user to the local
// seed model. A failure must keep the last known list, exactly like the
// Ollama group's posture; only a successful fetch may rebuild it.
async function fetchCodingPlanProvidersOrNull() {
  try {
    const res = await window.catalase.httpRelay.request('/coding-plans');
    if (!res.ok) return null;
    return res.json?.providers || [];
  } catch {
    return null;
  }
}

// A CLI provider's live per-model list (today: opencode-cli, via `opencode
// models`) is NOT gated on sign-in the way its own docstring assumes --
// confirmed live (bug report, 2026-09-29): with the CLI merely installed and
// no account signed in, `opencode models` still prints its full built-in
// catalog (500+ entries, hundreds re-exporting OpenRouter's own list under an
// `openrouter/*` prefix). Every entry from this branch lands in the
// Subscription group, which renderTieredPopover always treats as Tier 1 (see
// ALWAYS_UNLOCKED_GROUPS below) -- so an installed-but-signed-out opencode
// silently reproduced the exact 100+-row flat-wall bug #80 already fixed for
// the direct OpenRouter path, just through a second, ungated door. There is
// no local signal this renderer can check to tell "signed in" apart from
// "installed" for this CLI (unlike claude-code-cli's `auth status --json`),
// so -- same mitigation already used for OpenRouter's own unconfigured
// state -- a list past this size collapses to one placeholder entry rather
// than expanding into individual rows nobody can usefully scan.
const CLI_MODEL_LIST_FLOOD_THRESHOLD = 20;

// Live per-provider model list via settings.discoverModels (backend
// POST /providers/models → the provider's own GET /models). The raw key
// never enters the renderer: the Electron main process reads it from
// safeStorage and posts it to the backend itself, so this sees model ids
// only. TTL-cached because both selector factories rebuild their groups
// every 30s — without the cache that would be a provider API call per
// selector per poll. Failed/empty results cache for a shorter window so a
// transient backend blip recovers quickly without hammering the provider.
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_FAILURE_TTL_MS = 2 * 60 * 1000;
const discoveryCache = new Map(); // "<providerSlot>:<accountId>" -> { at, models }

async function discoverProviderModelsLive(providerSlot, accountId) {
  const cacheKey = `${providerSlot}:${accountId}`;
  const hit = discoveryCache.get(cacheKey);
  if (hit && Date.now() - hit.at < (hit.models.length ? DISCOVERY_TTL_MS : DISCOVERY_FAILURE_TTL_MS)) {
    return hit.models;
  }
  let models = [];
  try {
    const res = await window.catalase?.settings?.discoverModels?.(providerSlot, { accountId });
    if (res?.ok && Array.isArray(res.models)) models = res.models;
  } catch {
    // fall through with []; a stale successful cache (below) still wins
  }
  if (!models.length && hit && hit.models.length) {
    return hit.models; // a failed refresh keeps the last known good list — same posture as the Ollama group
  }
  discoveryCache.set(cacheKey, { at: Date.now(), models });
  return models;
}

// BYOK providers whose Cloud (API Key) rows come from live discovery rather
// than the bundled baseline catalog. Rows appear only once that provider's
// key is configured — same gating posture as OpenRouter's expansion (never
// flood the picker with models nobody can use). Zhipu's pay-as-you-go slot
// is here so discovery can also surface GLM ids the baseline JSON predates.
const DISCOVERED_API_KEY_PROVIDERS = [
  { slot: 'zhipu', prefix: 'zhipu/', label: 'Zhipu AI' },
  { slot: 'groq', prefix: 'groq/', label: 'Groq' },
  { slot: 'xai', prefix: 'xai/', label: 'xAI (Grok)' },
];

// Rebuilds the discovered rows of the Cloud (API Key) group. Drops its own
// rows first (tagged `discoveredProvider`) so repeated calls never
// duplicate — the same ownership pattern applyOpenRouterModels uses.
async function applyDiscoveredApiKeyModels() {
  const apiKeyGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (API Key)');
  if (!apiKeyGroup) return;
  const rest = apiKeyGroup.models.filter((m) => !m.discoveredProvider);
  let accounts = {};
  try {
    accounts = (await window.catalase?.settings?.listKeyAccounts?.()) || {};
  } catch {
    accounts = {};
  }
  const discovered = [];
  for (const { slot, prefix, label } of DISCOVERED_API_KEY_PROVIDERS) {
    const configured = (accounts[slot] || []).filter((a) => a.configured);
    if (!configured.length) continue;
    for (const acc of configured) {
      const suffix = configured.length > 1 ? ` — ${acc.name}` : '';
      for (const modelId of await discoverProviderModelsLive(slot, acc.id)) {
        const fullId = `${prefix}${modelId}`;
        if (discovered.some((m) => m.id === fullId)) continue;
        discovered.push({
          id: fullId,
          label: `${modelId} (${label})${suffix}`,
          provider: slot,
          accountId: acc.id,
          discoveredProvider: slot,
        });
      }
    }
  }
  apiKeyGroup.models = [...rest, ...discovered];
}

// Builds the Subscription group's entries from GET /coding-plans + the
// renderer's own BYOK key store -- the exact same two data sources
// settingsPanel.js's renderCodingPlans() already cross-references to decide
// what to show as "connected" there. A provider that isn't actually usable
// (CLI not installed / signed in, or no key saved) gets no entry at all,
// rather than an entry that's guaranteed to fail if picked.
async function buildSubscriptionModels() {
  // null propagates "the fetch failed" up to refreshSubscriptionModels so it
  // can keep the last known list instead of wiping it (see
  // fetchCodingPlanProvidersOrNull).
  const providers = await fetchCodingPlanProvidersOrNull();
  if (providers === null) return null;
  if (!providers.length) return [];

  // v0.0.5-alpha: pull the full account list per provider so an api_key
  // coding plan (currently Zhipu's GLM coding plan) appears once per saved
  // account instead of once per provider. listKeyAccounts() returns the
  // multi-account shape; listKeys (legacy) would collapse everything to
  // just the first account, defeating the per-account picker.
  let accounts = {};
  try {
    accounts = (await window.catalase?.settings?.listKeyAccounts?.()) || {};
  } catch {
    accounts = {};
  }

  const models = [];
  for (const p of providers) {
    if (!p.implemented) continue;
    if (p.auth_kind === 'api_key') {
      const configured = (accounts[p.settings_provider] || []).filter((a) => a.configured);
      if (!configured.length) continue;
      const hardcoded = p.models || [];
      for (const acc of configured) {
        const suffix = configured.length > 1 ? ` — ${acc.name}` : '';
        for (const modelId of hardcoded) {
          models.push({
            id: `openai/${modelId}`,
            label: `${modelId.toUpperCase()} (${p.plan_name})${suffix}`,
            provider: p.settings_provider,
            accountId: acc.id,
            accountName: acc.name,
          });
        }
        // Live discovery: the hardcoded tuple above freezes at release time,
        // so any GLM id Zhipu ships afterwards (glm-4.7, glm-5-turbo, …) was
        // invisible until the next Catalase build — the exact gap next to
        // editors that fetch each provider's /models endpoint live. Ask the
        // provider what this account's key can actually use and append the
        // extras; on any failure the fallback above is what ships.
        for (const modelId of await discoverProviderModelsLive(p.settings_provider, acc.id)) {
          if (hardcoded.includes(modelId)) continue;
          models.push({
            id: `openai/${modelId}`,
            label: `${modelId.toUpperCase()} (${p.plan_name})${suffix}`,
            provider: p.settings_provider,
            accountId: acc.id,
            accountName: acc.name,
          });
        }
      }
    } else if (p.auth_kind === 'cli') {
      if (!p.installed) continue;
      // v0.0.6-alpha: expand Claude Code CLI aliases per named profile.
      // Each profile has its own sandboxed HOME; chatPanel.js looks up the
      // profile's homeDir via cliProfiles.getHomeDir(providerId, profileId)
      // and sends it as cli_profile_home on the WS payload so the backend
      // spawns `claude` with HOME/USERPROFILE pointing at that sandbox.
      if (p.id === 'claude-code-cli') {
        let profiles = [{ id: 'default', name: 'Default', isDefault: true }];
        try {
          const res = await window.catalase?.cliProfiles?.list?.('claude-code-cli');
          if (res?.ok && Array.isArray(res.result) && res.result.length) profiles = res.result;
        } catch { /* keep the default profile fallback */ }
        for (const { alias, label } of CLAUDE_CODE_CLI_ALIASES) {
          for (const profile of profiles) {
            const suffix = profiles.length > 1 ? ` — ${profile.name}` : '';
            models.push({
              id: `claude-code-cli:${alias}`,
              // Default and Work (and any other named profile) share the
              // same backend model id — the `cli_profile_home` payload is
              // what actually switches which sandbox the CLI reads from.
              // The DOM <option value> must still be unique so a native
              // click (and `previousValue` restoration across the 30s
              // refresh and backend-ready re-renders) targets the right
              // profile instead of silently collapsing onto whichever
              // option happens to share that value first.
              optionValue: `claude-code-cli:${alias}@@${profile.id}`,
              label: `${p.label} — ${label}${suffix}`,
              provider: null,
              cliProviderId: 'claude-code-cli',
              cliProfileId: profile.id,
              cliProfileName: profile.name,
            });
          }
        }
      } else if (p.models && p.models.length > CLI_MODEL_LIST_FLOOD_THRESHOLD) {
        models.push({ id: p.id, label: `${p.label} (${p.models.length} models)`, provider: null });
      } else if (p.models && p.models.length) {
        for (const modelId of p.models) {
          models.push({ id: `${p.id}:${modelId}`, label: `${p.label} — ${modelId}`, provider: null });
        }
      } else {
        models.push({ id: p.id, label: p.label, provider: null });
      }
    }
  }
  return models;
}

// Seed for the "Cloud (API Key)" group shown before the catalog fetch resolves.
// Replaced wholesale by refreshCatalogModels() on every backend-ready event.
// Kept minimal so a failed catalog fetch leaves the selector functional, not
// dominated by stale entries the user can't use.
const CLOUD_API_KEY_SEED = [
  { id: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5 (API Key)', provider: 'anthropic' },
  { id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (API Key)', provider: 'anthropic' },
  { id: 'openai/gpt-6-astra', label: 'GPT-6 Astra (API Key)', provider: 'openai' },
  { id: 'gemini/gemini-4-argon', label: 'Gemini 4 Argon (API Key)', provider: 'google' },
  { id: 'openrouter/auto', label: 'OpenRouter (auto-route, API Key)', provider: 'openrouter' },
];

const MODEL_GROUPS = [
  {
    // Populated at runtime from GET /models/catalog. The seed above is shown
    // until the first catalog fetch resolves so the selector is usable
    // immediately without waiting for the backend. refreshCatalogModels()
    // replaces these entries wholesale (not additively) to prevent stale seed
    // entries from surviving a successful fetch.
    label: 'Cloud (API Key)',
    models: [...CLOUD_API_KEY_SEED],
  },
  {
    // Subscription/coding-plan providers: the user is already paying a flat
    // monthly fee, so these cost $0 per request from Catalase's point of view
    // (cost_tracker prices them at zero and the meter says "subscription").
    // Previously a hand-maintained static array shown unconditionally
    // regardless of whether the provider was actually connected -- it had
    // already drifted stale (only 3 of Zhipu's 5 real models listed) and
    // offered CLI providers that weren't even signed in. Now populated
    // entirely by buildSubscriptionModels() below (empty until that first
    // resolves), driven by the same GET /coding-plans + BYOK-keys sources
    // settingsPanel.js's own "Coding Plans" section already uses to decide
    // what counts as connected.
    label: 'Cloud (Subscription)',
    models: [],
  },
  {
    label: 'Local (Ollama)',
    // Seed only, shown for the moment before GET /ollama/models resolves;
    // refreshInstalledModels() then REPLACES this with what Ollama actually
    // reports. Kept to the default model alone -- listing more here meant
    // advertising models the machine may not have installed, and selecting
    // one failed with a model-not-found error from Ollama.
    models: [
      { id: 'qwen2.5-coder:1.5b', label: 'Qwen2.5-Coder 1.5B', provider: null },
    ],
  },
];

// Powers the /model <query> chat slash command (chatPanel.js) -- flattens
// MODEL_GROUPS (already kept live by refreshInstalledModels/
// refreshSubscriptionModels, which mutate it in place) into one list and
// does a case-insensitive substring match against both the model's id and
// its display label, so "/model sonnet 4.6" or "/model glm" both work
// without needing the exact internal id. Returns [] for no matches, one
// entry for an exact/unique match, or several for an ambiguous query --
// the caller decides how to handle each case rather than this function
// guessing.
// Pack an <option> back into the { id, provider, cliProviderId,
// cliProfileId, cliProfileName, accountId, accountName } shape chatPanel
// expects. renderGroups mirrors every selection-relevant model field onto
// the option's dataset, so this is the one place that reads them back —
// the alternative of returning only { id, provider } dropped the CLI
// profile home-dir lookup in chatPanel and silently routed every Work
// profile selection through the Default profile's sandbox.
function optionToSelection(option) {
  if (!option) return { id: '', provider: null };
  return {
    id: option.dataset.modelId || option.value,
    provider: option.dataset.provider || null,
    cliProviderId: option.dataset.cliProviderId || null,
    cliProfileId: option.dataset.cliProfileId || null,
    cliProfileName: option.dataset.cliProfileName || null,
    accountId: option.dataset.accountId || null,
    accountName: option.dataset.accountName || null,
  };
}

export function findModelOptions(query) {
  const q = (query || '').trim().toLowerCase();
  const all = MODEL_GROUPS.flatMap((g) => g.models.map((m) => ({ ...m, group: g.label })));
  if (!q) return all;
  return all.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
}

// Returns true when the previously-selected value no longer exists and the
// select had to silently fall back to the default -- e.g. a coding-plan
// provider went from connected to not (key removed, CLI signed out) while
// it was the active selection. Setting selectEl.value programmatically does
// NOT fire a 'change' event, so the caller must know this happened in order
// to keep its own selectedModel state (chatPanel.js) in sync with what's
// actually shown, rather than silently drifting to point at a vanished id.
function renderGroups(selectEl, groups, previousValue) {
  selectEl.innerHTML = '';
  for (const group of groups) {
    if (!group.models.length) continue;
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.label;
    for (const model of group.models) {
      const option = document.createElement('option');
      option.value = model.optionValue || model.id;
      option.textContent = model.label;
      option.dataset.provider = model.provider || '';
      // The backend-facing id can differ from the DOM option value (CLI
      // coding-plan rows with sandboxed profiles share one id across
      // their per-profile rows). Everything downstream of a selection
      // reads these from the option via optionToSelection() so the
      // profile/account metadata survives a re-render that only has
      // selectEl.value to go on.
      option.dataset.modelId = model.id;
      if (model.accountId) option.dataset.accountId = model.accountId;
      if (model.accountName) option.dataset.accountName = model.accountName;
      if (model.cliProviderId) option.dataset.cliProviderId = model.cliProviderId;
      if (model.cliProfileId) option.dataset.cliProfileId = model.cliProfileId;
      if (model.cliProfileName) option.dataset.cliProfileName = model.cliProfileName;
      optgroup.appendChild(option);
    }
    selectEl.appendChild(optgroup);
  }
  // Preserve the current selection across a refresh when it still exists;
  // otherwise fall back to the dev-default local model.
  const values = Array.from(selectEl.options).map((o) => o.value);
  if (previousValue && values.includes(previousValue)) {
    selectEl.value = previousValue;
    return false;
  }
  // Explicit, cheapest-first fallback chain. Without one, a machine that
  // doesn't have the dev-default local model left selectEl.value untouched,
  // so the browser fell back to the FIRST option in the FIRST group -- and
  // catalog order puts the newest, heaviest, most expensive cloud model
  // there (gemini-4-argon). That silently billed users for a flagship model
  // they never chose. Never let list order decide the default.
  const preferred = [
    'qwen2.5-coder:1.5b',
    ...values.filter((v) => isLocalModelValue(v)),
    ...CHEAP_CLOUD_FALLBACKS,
  ];
  const pick = preferred.find((v) => values.includes(v));
  if (pick) selectEl.value = pick;
  else if (values.length) selectEl.value = values[0];
  return Boolean(previousValue);
}

// Marketplace installs happen in a different panel than the selector lives
// in (see main.js), so a completed install can't just call a function on
// this module's instance. It dispatches this event instead; any selector(s)
// listening refresh themselves. Simpler than threading a controller
// reference across panels for what is a one-way "something changed" signal.
export const OLLAMA_MODELS_CHANGED_EVENT = 'catalase:ollama-models-changed';

// Same one-way "something changed" pattern as OLLAMA_MODELS_CHANGED_EVENT
// above, for the Subscription group: settingsPanel.js dispatches this after
// a Claude Code CLI install/re-check, a coding-plan re-check, or a BYOK key
// save -- any of which can flip a provider between usable and not.
export const CODING_PLANS_CHANGED_EVENT = 'catalase:coding-plans-changed';

async function hasConfiguredKey(providerId) {
  try {
    const keys = (await window.catalase?.settings?.listKeys?.()) || {};
    return Boolean(keys[providerId]?.configured);
  } catch {
    return false;
  }
}

// Catalog fetch state (module-level, shared across selector instances).
// refreshCatalogModels() reads GET /models/catalog and rebuilds the
// Cloud (API Key) group wholesale from the returned entries. Only the non-local,
// non-subscription entries come from the catalog; Ollama and subscription groups
// still come from their own refresh paths.
let catalogFetched = false;
let catalogVersion = '';
export const MODEL_CATALOG_CHANGED_EVENT = 'catalase:model-catalog-changed';

async function fetchModelCatalog() {
  try {
    if (window.catalase?.httpRelay?.request) {
      // httpRelay.request resolves to { ok, status, json, text } — the
      // catalog body lives at .json, exactly like every sibling fetcher
      // here (fetchOpenRouterModels reads res.json?.models,
      // fetchCodingPlanProvidersOrNull reads res.json?.providers). This
      // function used to return the WRAPPER, so refreshCatalogModels read
      // data.models off { ok, status, json } — always undefined — and
      // early-returned, keeping the five-entry seed. That made the Cloud
      // (API Key) group seed-only on EVERY build, dev and installed
      // alike, even while GET /models/catalog answered 200 with all 30
      // models (found live 2026-11-27, alpha.5: backend healthy, group
      // still on seed).
      const resp = await window.catalase.httpRelay.request('/models/catalog');
      if (!resp?.ok) return null;
      return resp.json;
    }
    return await fetch('/api/models/catalog').then((r) => r.json());
  } catch {
    return null;
  }
}

async function refreshCatalogModels() {
  const data = await fetchModelCatalog();
  if (!data || !Array.isArray(data.models)) return;
  catalogFetched = true;
  catalogVersion = data.catalog_version || '';
  const apiKeyGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (API Key)');
  if (!apiKeyGroup) return;

  // v0.0.5-alpha: expand each catalog model into one row per saved account
  // for that model's provider. A provider with zero accounts still shows the
  // bare entry (so the picker tells the user "this model exists, add a key
  // to use it"); a provider with one account shows the bare label; two or
  // more accounts show "— <account name>" to disambiguate.
  let accounts = {};
  try {
    accounts = (await window.catalase?.settings?.listKeyAccounts?.()) || {};
  } catch {
    accounts = {};
  }

  const baseEntries = data.models
    .filter((m) => m.group === 'Cloud (API Key)')
    .map((m) => ({
      _base: m,
      id: m.id,
      label: m.flags?.includes('deprecated') ? `${m.display_name} (API Key) ⚠️` : `${m.display_name} (API Key)`,
      provider: m.provider || null,
      requiresEntitlement: m.requires_entitlement || null,
      flags: m.flags || [],
    }));
  if (!baseEntries.length) return; // keep seed on empty/failed catalog

  const expanded = [];
  for (const entry of baseEntries) {
    const provAccounts = (accounts[entry.provider] || []).filter((a) => a.configured);
    if (!provAccounts.length) {
      // No accounts yet — single entry, no accountId.
      expanded.push({ ...entry, _base: undefined });
      continue;
    }
    for (const acc of provAccounts) {
      const suffix = provAccounts.length > 1 ? ` — ${acc.name}` : '';
      expanded.push({
        ...entry,
        _base: undefined,
        label: `${entry.label}${suffix}`,
        accountId: acc.id,
        accountName: acc.name,
      });
    }
  }
  apiKeyGroup.models = expanded;
  await applyOpenRouterModels(); // the line above dropped the OpenRouter rows; put them back before anyone re-renders
  await applyDiscoveredApiKeyModels(); // same for the discovery-owned rows (Zhipu pay-as-you-go / Groq / xAI)
  window.dispatchEvent(new CustomEvent(MODEL_CATALOG_CHANGED_EVENT, { detail: { catalogVersion } }));
}

export function getCatalogVersion() {
  return catalogVersion;
}

// Shared by both selector factories below (module-level, like MODEL_GROUPS
// itself) -- OpenRouter's real catalog is read-only and identical
// regardless of which selector instance triggered the fetch, so there's no
// per-instance state to keep separate here the way Ollama tags/coding-plan
// providers might eventually need. Replaces the Cloud (API Key) group's
// single hardcoded 'openrouter/auto' entry with 'auto' PLUS every real
// fetched model, keeping 'auto' first and always present so a fetch
// failure (or the 24h cache simply not having resolved yet) never removes
// a user's known-working default.
//
// Gated on a real OpenRouter key being configured (found via live testing,
// screenshot-reported): OpenRouter's catalog alone is 100+ models, dumped
// into the SAME flat "Cloud (API Key)" group as every other provider's few
// entries regardless of whether the user has an OpenRouter key at all --
// so a user with zero keys configured saw a dropdown dominated almost
// entirely by models they cannot select, with no visual distinction from
// the handful that actually work. Fetching still happens unconditionally
// (so the moment a key IS added, the merge below has data ready instead of
// a user's first post-key-save render still showing only 'auto'), but the
// EXPANSION into individual model rows only happens once a key exists --
// see also renderTieredPopover's own tier split, which is the other half
// of this fix (collapsing/greying whatever's still unconfigured).
let openRouterModelsFetched = false;
let openRouterModelsCache = [];
// Model ids the user typed in themselves (picker footer), for any API
// provider: catalogs lag behind what providers serve, and aggregators such as
// OpenRouter carry hundreds of models, so the fetched list can never be the
// whole story. Stored as [{provider, id}]; the original format (a bare array
// of OpenRouter slugs) is migrated on read.
function loadCustomModels() {
  try {
    return normalizeStoredCustomModels(JSON.parse(localStorage.getItem(CUSTOM_MODELS_STORAGE_KEY) || '[]'));
  } catch {
    return [];
  }
}
function saveCustomModels(list) {
  try {
    localStorage.setItem(CUSTOM_MODELS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Blocked storage: the id still works for this session via the in-memory
    // group; it just will not be remembered after a restart.
  }
}

// Rebuilds the OpenRouter rows of the Cloud (API Key) group from the cached
// catalog + the user's own ids. Split out of refreshOpenRouterModels so that
// refreshCatalogModels (which replaces the whole group) can re-apply it
// immediately -- before this, saving a key or an account re-expanded the
// catalog and silently dropped every OpenRouter row until the next 30s poll,
// which read as "I can't select a model on OpenRouter".
async function applyOpenRouterModels() {
  const configured = await hasConfiguredKey('openrouter');
  const apiKeyGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (API Key)');
  if (!apiKeyGroup) return;
  const autoEntry =
    apiKeyGroup.models.find((m) => m.id === 'openrouter/auto') ||
    { id: 'openrouter/auto', label: 'OpenRouter (auto-route, API Key)', provider: 'openrouter' };
  // Drop everything this function owns (OpenRouter rows and every custom row)
  // and rebuild it, so repeated calls never accumulate duplicates.
  const rest = apiKeyGroup.models.filter((m) => m.provider !== 'openrouter' && !m.custom);
  const real =
    configured && openRouterModelsCache.length
      ? openRouterModelsCache
          .filter((m) => m.id !== 'auto') // OpenRouter's own catalog can itself list an 'auto' id -- the hardcoded entry above already covers that case
          .map((m) => ({ id: `openrouter/${m.id}`, label: `${m.name} (OpenRouter)`, provider: 'openrouter' }))
      : []; // no key (or not fetched yet): never 100+ rows nobody can use yet
  // A typed id that the catalog (or another row) already lists shows once,
  // as the catalog row.
  const taken = new Set([autoEntry.id, ...rest.map((m) => m.id), ...real.map((m) => m.id)]);
  const custom = loadCustomModels()
    .map((c) => ({
      id: fullCustomModelId(c.provider, c.id),
      label: `${c.id} (${customProvider(c.provider)?.label || c.provider}, custom)`,
      provider: c.provider,
      custom: true,
    }))
    .filter((m) => !taken.has(m.id));
  apiKeyGroup.models = [autoEntry, ...custom, ...rest, ...real];
}

async function refreshOpenRouterModels() {
  if (!openRouterModelsFetched) {
    const models = await fetchOpenRouterModels();
    if (models.length) {
      openRouterModelsFetched = true;
      openRouterModelsCache = models;
    }
  }
  if (!openRouterModelsCache.length) return; // nothing fetched yet -- keep the single 'auto' entry already present
  const configured = await hasConfiguredKey('openrouter');
  const apiKeyGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (API Key)');
  const autoEntry = apiKeyGroup.models.find((m) => m.id === 'openrouter/auto');
  const rest = apiKeyGroup.models.filter((m) => m.provider !== 'openrouter' || m.id === 'openrouter/auto');
  if (!configured) {
    // No key: keep just 'auto' (a real, selectable id litellm resolves on
    // its own) -- do not flood the group with 100+ rows nobody can use yet.
    apiKeyGroup.models = rest;
    if (autoEntry && !apiKeyGroup.models.includes(autoEntry)) apiKeyGroup.models.unshift(autoEntry);
    return;
  }
  const real = openRouterModelsCache
    .filter((m) => m.id !== 'auto') // OpenRouter's own catalog can itself list an 'auto' id -- the hardcoded entry above already covers that case
    .map((m) => ({ id: `openrouter/${m.id}`, label: `${m.name} (OpenRouter)`, provider: 'openrouter' }));
  apiKeyGroup.models = [...rest, ...real];
  if (autoEntry && !apiKeyGroup.models.includes(autoEntry)) apiKeyGroup.models.unshift(autoEntry);
}

// Per-task model routing (Settings > Model routing) needs the exact same
// grouped option list as the main selector, plus a leading "Use default"
// entry (an empty override means "fall back to tier classification / the
// hardcoded local default" -- see router.py's get_task_override). Builds a
// fresh <select> each call rather than sharing MODEL_GROUPS' live DOM node
// with the main selector, since several of these render at once in the
// Settings panel (one per task type).
export function createTaskModelSelector(container, { value = '', onChange } = {}) {
  const selectEl = document.createElement('select');
  selectEl.className = 'model-selector task-model-selector';

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = 'Use default';
  selectEl.appendChild(defaultOption);

  renderGroups(selectEl, MODEL_GROUPS, value || null);
  // Stored task overrides hold a backend model id (plain
  // `claude-code-cli:opus`, no @@<profile> suffix), so a direct
  // selectEl.value = value may miss a CLI row whose DOM value is
  // suffixed. Resolve via dataset.modelId as a fallback so the saved
  // selection still shows selected on reopen.
  if (value) {
    const opt = Array.from(selectEl.options).find((o) => o.value === value)
      || Array.from(selectEl.options).find((o) => (o.dataset.modelId || '') === value);
    if (opt) selectEl.value = opt.value;
  }
  container.appendChild(selectEl);

  selectEl.addEventListener('change', () => {
    // Task overrides persist a backend model id, not a DOM-only variant.
    // A CLI row's value may be suffixed with @@<profileId> to keep
    // per-profile rows distinct in the dropdown; strip that so routing
    // sees the plain `claude-code-cli:<alias>` the backend knows how to
    // dispatch on.
    const opt = selectEl.selectedOptions[0];
    const id = opt ? (opt.dataset.modelId || opt.value || null) : null;
    onChange && onChange(id || null);
  });

  refreshInstalledModels();
  refreshSubscriptionModels();
  // The Cloud (API Key) group starts as CLOUD_API_KEY_SEED: five entries,
  // one per provider. Only refreshCatalogModels() replaces it with the real
  // catalog (30 API-key models). This factory registered that function as a
  // CODING_PLANS_CHANGED_EVENT listener below but never called it at
  // construction, so unless a coding-plan event happened to fire, the group
  // stayed on the seed for the whole session -- the picker offered exactly
  // one model per provider (Opus 5.5, Sonnet 5.5, GPT-6 Astra, Gemini 4
  // Argon) and no way to choose Sonnet 4.6, GPT-5.5, Gemini 2.5 Flash or any
  // other shipped model. The main selector (createModelSelector) always got
  // this right; only this one was missing the call.
  refreshCatalogModelsAndRerender();
  refreshOpenRouterModels().then(() => {
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  });
  // The backend may not be up yet at construction; re-fetch when it is, the
  // same way createModelSelector does.
  runOnEveryBackendReady('task-model-catalog-refresh', refreshCatalogModelsAndRerender);
  window.addEventListener(OLLAMA_MODELS_CHANGED_EVENT, refreshInstalledModels);
  window.addEventListener(CODING_PLANS_CHANGED_EVENT, refreshSubscriptionModels);
  // Per-account rows in the Cloud (API Key) group — see twin listener in
  // createModelSelector for the same reasoning. Re-renders as well as
  // refetches: refreshCatalogModels alone only mutates MODEL_GROUPS, so
  // without a redraw this <select> kept showing the previous options.
  window.addEventListener(CODING_PLANS_CHANGED_EVENT, refreshCatalogModelsAndRerender);
  // A model installed/uninstalled or a coding-plan connected/disconnected
  // OUTSIDE this app's own Install/Delete buttons (a manual `ollama pull` in
  // a terminal, or simply already being installed from a much earlier
  // session that's never been closed) never fires the events above, so a
  // long-lived window can silently drift out of sync with what's actually
  // available for as long as it stays open. A cheap periodic poll plus a
  // refresh on window focus (the moment a user is most likely to have just
  // done exactly that) closes the gap without needing the user to notice or
  // manually refresh anything.
  // refreshOpenRouterModels is included in the periodic/focus refresh too --
  // it no-ops immediately once it has succeeded once (openRouterModelsFetched
  // gate), so this only matters while the very first fetch (at construction,
  // above) has not yet succeeded -- e.g. it failed or timed out -- letting a
  // long-lived window recover the real OpenRouter catalog instead of being
  // stuck on just 'openrouter/auto' for its whole session.
  const intervalId = setInterval(() => { refreshInstalledModels(); refreshSubscriptionModels(); refreshOpenRouterModelsAndRerender(); maybeRecoverCatalog(); refreshDiscoveredModelsAndRerender(); }, 30000);
  const focusListener = () => { refreshInstalledModels(); refreshSubscriptionModels(); refreshOpenRouterModelsAndRerender(); maybeRecoverCatalog(); refreshDiscoveredModelsAndRerender(); };
  window.addEventListener('focus', focusListener);

  // Only retries while the catalog has never loaded (e.g. the backend was
  // still starting at construction). Once it succeeds this is a no-op, so
  // the poll does not re-fetch 30 models every 30s forever.
  function maybeRecoverCatalog() {
    if (!catalogFetched) refreshCatalogModelsAndRerender();
  }

  async function refreshDiscoveredModelsAndRerender() {
    await applyDiscoveredApiKeyModels();
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  }

  async function refreshCatalogModelsAndRerender() {
    await refreshCatalogModels();
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  }

  async function refreshOpenRouterModelsAndRerender() {
    await refreshOpenRouterModels();
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  }

  async function refreshInstalledModels() {
    const tags = await fetchInstalledOllamaTags();
    if (!tags.length) return;
    const localGroup = MODEL_GROUPS.find((g) => g.label === 'Local (Ollama)');
    const next = tags.map((tag) => ({ id: tag, label: labelForOllamaTag(tag), provider: null }));
    if (localGroup.models.map((m) => m.id).join(' ') === next.map((m) => m.id).join(' ')) return;
    localGroup.models = next;
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  }

  async function refreshSubscriptionModels() {
    const models = await buildSubscriptionModels();
    // null means the /coding-plans fetch failed (vs. a genuine empty list) --
    // during a normal cold start this is true for the whole "backend still
    // starting" window. Settings' copy of this function was missing the
    // guard the main selector's own refreshSubscriptionModels already has
    // (see that one's comment for the full rationale): assigning null here
    // and then reading subscriptionGroup.models.length in renderGroups()
    // threw "Cannot read properties of null (reading 'length')" as an
    // unhandled rejection every time Settings' Model Routing rows rendered
    // during startup. Found live, 2026-10-14.
    if (models === null) return;
    const subscriptionGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (Subscription)');
    subscriptionGroup.models = models;
    const current = selectEl.value;
    renderGroups(selectEl, MODEL_GROUPS, current);
    if (current) selectEl.value = current;
  }

  return {
    // Same reasoning as the onChange handler above: a stored task
    // override is a backend model id, not a DOM-only variant, so strip
    // the @@<profileId> suffix on the way out.
    getValue: () => {
      const opt = selectEl.selectedOptions[0];
      return opt ? (opt.dataset.modelId || opt.value || null) : (selectEl.value || null);
    },
    // Callers that re-render this selector's container from scratch (e.g.
    // Settings' model-routing rows, rebuilt on every panel open) must call
    // this first, or the interval/listeners above leak for the life of the
    // window -- they hold no reference to the discarded <select> and are
    // never cleaned up on their own.
    destroy: () => {
      clearInterval(intervalId);
      window.removeEventListener(OLLAMA_MODELS_CHANGED_EVENT, refreshInstalledModels);
      window.removeEventListener(CODING_PLANS_CHANGED_EVENT, refreshSubscriptionModels);
      window.removeEventListener('focus', focusListener);
    },
  };
}

// Which group labels are "Tier 1" (usable right now, no setup needed) vs
// "Tier 2" (needs a key/CLI sign-in the user hasn't done yet). Local models
// are always usable; Cloud (Subscription) is pre-filtered to only-connected
// providers by buildSubscriptionModels() already, so every entry that
// SURVIVES into that group is also always usable. Only Cloud (API Key) can
// contain a genuine mix, since it's one static array covering several
// distinct providers -- split per-model there by whether that model's
// provider has a configured key.
const ALWAYS_UNLOCKED_GROUPS = new Set(['Local (Ollama)', 'Cloud (Subscription)']);

// Renders the tiered popover from the live MODEL_GROUPS + selectEl state.
// Pure function of current data -- called after every renderGroups() so the
// popover never drifts from the real <select> it mirrors. `configuredKeys`
// is a plain {providerId: bool} map fetched once per render pass (cheap,
// local IPC call) so per-model provider checks below don't each re-fetch.
function renderTieredPopover(popoverEl, groups, selectEl, configuredKeys, onPick, ui = {}) {
  popoverEl.innerHTML = '';
  const selectedId = selectEl.value;
  const query = ui.query || '';
  const totalRows = groups.reduce((n, g) => n + g.models.length, 0);

  // Search appears once the list is long enough to need it (a connected
  // OpenRouter key alone adds 300+ rows) -- and stays while a query is
  // active so a query with no hits can still be edited or cleared.
  if (ui.onQuery && (totalRows > 12 || query)) {
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'model-picker-search';
    search.placeholder = `Search ${totalRows} models…`;
    search.value = query;
    search.setAttribute('aria-label', 'Search models');
    search.addEventListener('input', () => ui.onQuery(search.value));
    search.addEventListener('click', (e) => e.stopPropagation());
    popoverEl.appendChild(search);
    if (ui.focusSearch) {
      queueMicrotask(() => {
        search.focus();
        search.setSelectionRange(search.value.length, search.value.length);
      });
    }
  }

  // "Model not listed?" -- any valid id is usable for any API provider, even
  // when the fetched catalog is stale, truncated or unreachable.
  function appendCustomFooter() {
    if (!ui.onAddCustom) return;
    const box = document.createElement('div');
    box.className = 'model-picker-custom';
    const hint = document.createElement('div');
    hint.className = 'model-picker-custom-hint';
    hint.textContent = 'Model not listed? Add a model id for an API provider:';
    const row = document.createElement('div');
    row.className = 'model-picker-custom-row';
    const providerSel = document.createElement('select');
    providerSel.className = 'model-picker-custom-provider';
    providerSel.setAttribute('aria-label', 'Provider for the custom model id');
    for (const p of CUSTOM_MODEL_PROVIDERS) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      providerSel.appendChild(opt);
    }
    providerSel.value = ui.provider || CUSTOM_MODEL_PROVIDERS[0].id;
    const input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('aria-label', 'Custom model id');
    const syncPlaceholder = () => { input.placeholder = customProvider(providerSel.value)?.placeholder || ''; };
    syncPlaceholder();
    providerSel.addEventListener('change', () => { syncPlaceholder(); ui.onProviderChange?.(providerSel.value); });
    providerSel.addEventListener('click', (e) => e.stopPropagation());
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = 'Add';
    const submit = () => ui.onAddCustom(input.value, providerSel.value);
    add.addEventListener('click', (e) => { e.stopPropagation(); submit(); });
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    row.appendChild(providerSel);
    row.appendChild(input);
    row.appendChild(add);
    box.appendChild(hint);
    box.appendChild(row);
    if (ui.error) {
      const err = document.createElement('div');
      err.className = 'model-picker-custom-error';
      err.textContent = ui.error;
      box.appendChild(err);
    }
    popoverEl.appendChild(box);
  }

  if (query) {
    groups = groups.map((g) => ({ ...g, models: filterModelsByQuery(g.models, query) }));
  }

  function isUnlocked(group, model) {
    if (ALWAYS_UNLOCKED_GROUPS.has(group.label)) return true;
    if (!model.provider) return true; // no distinct provider key gates this one (e.g. openrouter/auto)
    return Boolean(configuredKeys[model.provider]);
  }

  function makeRow(group, model) {
    const unlocked = isUnlocked(group, model);
    const isPaidAddon = Array.isArray(model.flags) && model.flags.includes('paid-addon');
    // CLI coding-plan rows with sandboxed profiles share a backend model id
    // but carry a distinct `optionValue` suffix (@@<profileId>) so the
    // underlying <select> can address them individually. The custom
    // picker popover must pick by that same option value — using the
    // plain model.id silently misses every suffixed row, leaving
    // selectEl.value pointing at nothing (the symptom was a reset to
    // the "Select a model" placeholder and a fallback to the local
    // Qwen model, found live right after the Work-profile fix).
    const rowValue = model.optionValue || model.id;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'model-picker-row' + (rowValue === selectedId ? ' is-selected' : '');
    row.disabled = !unlocked;
    row.title = unlocked ? '' : 'Add an API key in Settings to use this model';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'model-picker-btn-label';
    labelSpan.textContent = model.label;
    row.appendChild(labelSpan);
    if (isPaidAddon && unlocked) {
      const chip = document.createElement('span');
      chip.className = 'model-picker-row-entitlement-chip';
      chip.textContent = '⚡ credits';
      chip.title = 'Requires separate credit purchase — select to learn more';
      row.appendChild(chip);
    }
    if (model.custom && ui.onRemoveCustom) {
      const remove = document.createElement('span');
      remove.className = 'model-picker-row-remove';
      remove.textContent = '×';
      remove.title = 'Remove this custom model id';
      remove.addEventListener('click', (e) => {
        e.stopPropagation();
        ui.onRemoveCustom(model.id);
      });
      row.appendChild(remove);
    }
    if (!unlocked) {
      const lock = document.createElement('span');
      lock.className = 'model-picker-row-lock';
      lock.textContent = '🔒';
      row.appendChild(lock);
    }
    if (unlocked) {
      row.addEventListener('click', () => onPick(rowValue));
    }
    return row;
  }

  const tier1Models = []; // [{group, model}]
  const tier2Models = [];
  for (const group of groups) {
    for (const model of group.models) {
      (isUnlocked(group, model) ? tier1Models : tier2Models).push({ group, model });
    }
  }

  if (!tier1Models.length && !tier2Models.length) {
    const empty = document.createElement('div');
    empty.className = 'model-picker-empty';
    empty.textContent = query ? `No models match "${query}".` : 'No models available yet.';
    popoverEl.appendChild(empty);
    appendCustomFooter();
    return;
  }

  // Tier 1: grouped exactly like the old flat select's optgroups, just
  // rendered as a real listbox instead of native <optgroup>s.
  let lastGroupLabel = null;
  for (const { group, model } of tier1Models) {
    if (group.label !== lastGroupLabel) {
      const groupLabel = document.createElement('div');
      groupLabel.className = 'model-picker-group-label';
      groupLabel.textContent = group.label;
      popoverEl.appendChild(groupLabel);
      lastGroupLabel = group.label;
    }
    popoverEl.appendChild(makeRow(group, model));
  }

  // Tier 2: collapsed by default (found via live testing: an unconfigured
  // OpenRouter key alone contributes 0 rows here now per the gating fix
  // above, but a BYOK provider like OpenAI/Google with no key still has a
  // handful of always-listed entries -- those are exactly what this tier
  // is for) -- a single collapsible header, not one header per provider,
  // since the point is hiding clutter, not organizing it further.
  if (tier2Models.length) {
    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'model-picker-tier-header';
    header.setAttribute('aria-expanded', 'false');
    const headerLabel = document.createElement('span');
    headerLabel.textContent = `Needs setup (${tier2Models.length})`;
    const caret = document.createElement('span');
    caret.className = 'model-picker-tier-header-caret';
    caret.textContent = '▾';
    header.appendChild(headerLabel);
    header.appendChild(caret);
    popoverEl.appendChild(header);

    const tier2Body = document.createElement('div');
    tier2Body.hidden = !query;
    if (query) header.setAttribute('aria-expanded', 'true');
    let lastTier2Group = null;
    for (const { group, model } of tier2Models) {
      if (group.label !== lastTier2Group) {
        const groupLabel = document.createElement('div');
        groupLabel.className = 'model-picker-group-label';
        groupLabel.textContent = group.label;
        tier2Body.appendChild(groupLabel);
        lastTier2Group = group.label;
      }
      tier2Body.appendChild(makeRow(group, model));
    }
    const hint = document.createElement('div');
    hint.className = 'model-picker-unlock-hint';
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'model-picker-unlock-link';
    link.textContent = 'Add an API key in Settings →';
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('settings-toggle')?.click();
    });
    hint.appendChild(link);
    tier2Body.appendChild(hint);
    popoverEl.appendChild(tier2Body);

    header.addEventListener('click', () => {
      const expanded = header.getAttribute('aria-expanded') === 'true';
      header.setAttribute('aria-expanded', String(!expanded));
      tier2Body.hidden = expanded;
    });
  }
  // Icon legend (user-reported 2026-11-27: the row icons had no visible
  // meaning anywhere). Shown only when at least one such row exists, so a
  // user with every key configured sees no legend noise. Rows themselves
  // already carry hover tooltips; this is the at-a-glance version.
  if (tier2Models.length || groups.some((g) => g.models.some((m) => Array.isArray(m.flags) && m.flags.includes('paid-addon')))) {
    const legend = document.createElement('div');
    legend.className = 'model-picker-legend';
    legend.textContent = '🔒 needs an API key in Settings · ⚡ needs separate credits';
    popoverEl.appendChild(legend);
  }
  appendCustomFooter();
}

export function createModelSelector(container, { onChange } = {}) {
  // A bare <select> with no visible label reads as unlabeled chrome to a
  // first-time user -- reported live: every panel/box should have a
  // visible name so the tool is self-explanatory without a separate guide.
  //
  // Tiered popover (found via live testing, screenshot-reported: a fully
  // merged OpenRouter catalog made this a 100+-row flat dropdown with no
  // visual distinction between models the user can actually use and ones
  // needing a key they haven't added): the real <select> stays in the DOM
  // as the actual form control -- every existing caller (getSelected,
  // setSelectedById, the /model slash command, native change events) keeps
  // working unmodified against it -- but it's visually hidden, replaced by
  // a button that opens a custom popover listbox built from the exact same
  // MODEL_GROUPS data, split into an always-visible Tier 1 (usable now) and
  // a collapsed, greyed-out Tier 2 (needs a key/sign-in), matching the
  // tiered-pricing-page pattern this was modeled after.
  container.innerHTML = `
    <label class="model-selector-label" for="model-selector">Model</label>
    <div class="model-picker">
      <select id="model-selector" class="model-selector-select-native model-picker-select-native"></select>
      <button type="button" class="model-picker-btn" aria-haspopup="listbox" aria-expanded="false">
        <span class="model-picker-btn-label"></span>
        <span class="model-picker-btn-caret">▾</span>
      </button>
      <div class="model-picker-popover" role="listbox" hidden></div>
    </div>
  `;
  const selectEl = container.querySelector('#model-selector');
  const pickerBtn = container.querySelector('.model-picker-btn');
  const pickerBtnLabel = pickerBtn.querySelector('.model-picker-btn-label');
  const popoverEl = container.querySelector('.model-picker-popover');
  let configuredKeys = {};

  async function refreshConfiguredKeys() {
    try {
      const keys = (await window.catalase?.settings?.listKeys?.()) || {};
      configuredKeys = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, Boolean(v?.configured)]));
    } catch {
      configuredKeys = {};
    }
  }

  function syncPickerUi() {
    const option = selectEl.selectedOptions[0];
    pickerBtnLabel.textContent = option ? option.textContent : 'Select a model';
    renderTieredPopover(popoverEl, MODEL_GROUPS, selectEl, configuredKeys, (id) => {
      selectEl.value = id;
      notifySelectionChanged();
      closePopover();
    }, pickerUi);
  }

  let pickerQuery = '';
  let pickerError = '';
  let pickerProvider = CUSTOM_MODEL_PROVIDERS[0].id;
  let focusSearchNext = false;
  const pickerUi = {
    get query() { return pickerQuery; },
    get error() { return pickerError; },
    get focusSearch() { const f = focusSearchNext; focusSearchNext = false; return f; },
    onQuery(q) {
      pickerQuery = q;
      focusSearchNext = true;
      syncPickerUi();
    },
    get provider() { return pickerProvider; },
    onProviderChange(id) { pickerProvider = id; },
    async onAddCustom(raw, providerId) {
      pickerProvider = providerId;
      const result = addCustomModel(loadCustomModels(), raw, providerId);
      if (result.error) {
        pickerError = result.error;
        syncPickerUi();
        return;
      }
      saveCustomModels(result.list);
      await applyOpenRouterModels();
      await refreshConfiguredKeys();
      const fullId = fullCustomModelId(providerId, result.entry.id);
      renderGroups(selectEl, MODEL_GROUPS, selectEl.value);
      if (configuredKeys[providerId]) {
        pickerError = '';
        pickerQuery = '';
        selectEl.value = fullId;
        notifySelectionChanged();
        closePopover();
      } else {
        pickerError = `Added. Save a ${customProvider(providerId)?.label || providerId} API key in Settings to use it.`;
      }
      syncPickerUi();
    },
    async onRemoveCustom(fullId) {
      saveCustomModels(removeCustomModel(loadCustomModels(), fullId));
      await applyOpenRouterModels();
      const fellBack = renderGroups(selectEl, MODEL_GROUPS, selectEl.value);
      if (fellBack) notifySelectionChanged();
      syncPickerUi();
    },
  };

  function openPopover() {
    popoverEl.hidden = false;
    pickerBtn.setAttribute('aria-expanded', 'true');
  }
  function closePopover() {
    popoverEl.hidden = true;
    pickerBtn.setAttribute('aria-expanded', 'false');
  }
  pickerBtn.addEventListener('click', () => {
    if (popoverEl.hidden) { openPopover(); } else { closePopover(); }
  });
  document.addEventListener('click', (e) => {
    if (!popoverEl.hidden && !container.contains(e.target)) closePopover();
  });
  pickerBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });

  // Track which paid-addon model IDs the user has already seen the modal for
  // this session so it only fires on first selection per model.
  const entitlementModalShownFor = new Set();

  async function maybeShowEntitlementModal(modelId) {
    if (entitlementModalShownFor.has(modelId)) return;
    const apiGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (API Key)');
    const modelEntry = apiGroup?.models.find((m) => m.id === modelId);
    if (!modelEntry?.requiresEntitlement) return;
    entitlementModalShownFor.add(modelId);

    // Probe entitlement (best-effort — don't block the select)
    let statusData = null;
    try {
      const relay = window.catalase?.httpRelay;
      if (relay) {
        // Fetch the anthropic key to pass through (optional — stub returns null anyway)
        const apiKey = await window.catalase?.settings?.getKeyForRequest?.('anthropic').catch(() => null);
        const qs = apiKey ? `?slug=${encodeURIComponent(modelEntry.requiresEntitlement)}&api_key=${encodeURIComponent(apiKey)}` : `?slug=${encodeURIComponent(modelEntry.requiresEntitlement)}`;
        const resp = await relay.request(`/entitlements/status${qs}`);
        if (resp?.ok !== false) statusData = resp;
      }
    } catch { /* non-fatal */ }

    // If entitled (confirmed), no modal needed.
    if (statusData?.entitled === true) return;

    const purchaseUrl = statusData?.purchase_url || 'https://console.anthropic.com/settings/billing';
    const balanceLine = statusData?.balance != null ? `\nYour balance: ${statusData.unit === 'usd' ? '$' : ''}${statusData.balance}` : '';

    // Build modal overlay
    const overlay = document.createElement('div');
    overlay.className = 'entitlement-modal-overlay';
    overlay.innerHTML = `
      <div class="entitlement-modal">
        <h3 class="entitlement-modal-title">⚡ Extra credits required</h3>
        <p class="entitlement-modal-body">
          <strong>${modelEntry.label.replace(' (API Key)', '').replace(' ⚠️', '')}</strong> requires separate credits in addition to your API key.${balanceLine}
        </p>
        <div class="entitlement-modal-actions">
          <button type="button" class="entitlement-modal-purchase">Purchase credits</button>
          <button type="button" class="entitlement-modal-anyway">Use anyway</button>
          <button type="button" class="entitlement-modal-cancel">Pick another model</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.entitlement-modal-purchase').addEventListener('click', () => {
      window.catalase?.openExternal?.(purchaseUrl);
      overlay.remove();
    });
    overlay.querySelector('.entitlement-modal-anyway').addEventListener('click', () => {
      overlay.remove();
    });
    overlay.querySelector('.entitlement-modal-cancel').addEventListener('click', () => {
      // Revert selection to whatever was previously selected (before this model).
      const values = Array.from(selectEl.options).map((o) => o.value);
      const fallback = values.find((v) => v !== modelId) || '';
      selectEl.value = fallback;
      const option = selectEl.selectedOptions[0];
      if (option) onChange && onChange(optionToSelection(option));
      overlay.remove();
      syncPickerUi();
    });
  }

  // Seed from the last explicit choice so a restart doesn't silently
  // re-default (and, before the fallback chain existed, land on the
  // newest/most expensive cloud model in catalog order).
  renderGroups(selectEl, MODEL_GROUPS, loadSelectedModel());
  refreshConfiguredKeys().then(syncPickerUi);

  selectEl.addEventListener('change', () => {
    const option = selectEl.selectedOptions[0];
    saveSelectedModel(option ? option.value : null);
    onChange && onChange(optionToSelection(option));
    syncPickerUi();
    // The entitlement modal matches on `model.id` (the backend-facing id)
    // in MODEL_GROUPS, so pass the canonical id — a CLI-profile row's
    // suffixed DOM value would never match a Cloud (API Key) entry
    // anyway, but keeping it canonical is the right contract.
    maybeShowEntitlementModal(option.dataset.modelId || option.value);
  });

  // Fill in whatever is actually installed/connected (Ollama tags,
  // coding-plan providers), then re-render. Async and best-effort: the
  // static list above already makes the selector usable immediately, this
  // just extends it.
  //
  // Startup race (found live, 2026-10-06, user-reported: "I did not see all
  // models in the load, GLM & Gemma4 were missing" -- confirmed reproducible
  // even on a healthy connection, not a symptom of the WebSocket relay
  // issue): this selector is constructed synchronously at app launch,
  // before the backend's HTTP server is guaranteed ready. The very first
  // refreshInstalledModels()/refreshSubscriptionModels() call can hit a
  // backend that isn't listening yet, fail, and silently keep whatever's
  // in the static seed list (both functions early-return on an empty/failed
  // fetch, by design -- a real model should never flicker OUT of the list
  // on one transient blip). With nothing else to retry it, the dropdown
  // was then stuck on the seed list for the full 30s until the periodic
  // poll, UNTIL something else happened to dispatch OLLAMA_MODELS_CHANGED_
  // EVENT/CODING_PLANS_CHANGED_EVENT -- which opening Settings or
  // Marketplace both do, exactly matching "it shows up after I click on
  // Marketplace & Settings". A short, bounded early retry closes this
  // specific startup gap without changing the steady-state 30s poll at all.
  refreshInstalledModels();
  refreshSubscriptionModels();
  // The 2s retry below was aimed at a startup race ("I did not see all models
  // in the load") but 2s is hopeless against a ~37s cold start -- it always
  // fired into a backend that wasn't listening, which is why the dropdown
  // showed only its hardcoded seed entry. Keep it (it still helps the fast
  // warm-start case) and ADD a real readiness-driven refresh so the list
  // populates the instant the backend is actually usable, rather than waiting
  // out the 30s poll. The 30s poll and focus listener stay as-is: they cover
  // out-of-band changes (a manual `ollama pull`) that readiness says nothing
  // about.
  setTimeout(() => { refreshInstalledModels(); refreshSubscriptionModels(); }, 2000);
  runOnEveryBackendReady('model-refresh', () => {
    refreshInstalledModels();
    refreshSubscriptionModels();
    refreshOpenRouterModelsAndRerender();
    refreshCatalogModels().then(() => {
      const previousValue = selectEl.value;
      const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
      if (fellBack) notifySelectionChanged();
      else refreshConfiguredKeys().then(syncPickerUi);
    });
  });
  // Kick off a catalog fetch immediately (backend may already be ready on
  // a hot reload or if startup was fast).
  refreshCatalogModels().then(() => {
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  });
  refreshOpenRouterModels().then(() => {
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  });
  window.addEventListener(OLLAMA_MODELS_CHANGED_EVENT, refreshInstalledModels);
  window.addEventListener(CODING_PLANS_CHANGED_EVENT, refreshSubscriptionModels);
  // Account add/delete/rename also needs the Cloud (API Key) group to
  // re-expand per account. settingsPanel.js dispatches CODING_PLANS_CHANGED_EVENT
  // on every account mutation, so piggyback on that signal rather than
  // adding a second event id.
  window.addEventListener(CODING_PLANS_CHANGED_EVENT, refreshCatalogModels);
  const catalogChangedListener = () => {
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  };
  window.addEventListener(MODEL_CATALOG_CHANGED_EVENT, catalogChangedListener);
  // Same staleness gap as createTaskModelSelector above: a model
  // installed/uninstalled or a coding-plan connected/disconnected outside
  // this app's own Install/Delete buttons (a manual `ollama pull` in a
  // terminal, or simply already being installed from a much earlier,
  // still-open session) never fires the events above. Live-confirmed via
  // Playwright: a fresh launch correctly showed a model that a long-running
  // session's dropdown had silently missed. A cheap periodic poll plus a
  // refresh-on-focus closes the gap.
  // refreshOpenRouterModels is included in the periodic/focus refresh too --
  // it no-ops immediately once it has succeeded once (openRouterModelsFetched
  // gate), so this only matters while the very first fetch (at construction,
  // above) has not yet succeeded -- e.g. it failed or timed out -- letting a
  // long-lived window recover the real OpenRouter catalog instead of being
  // stuck on just 'openrouter/auto' for its whole session.
  const intervalId = setInterval(() => { refreshInstalledModels(); refreshSubscriptionModels(); refreshOpenRouterModelsAndRerender(); maybeRecoverCatalog(); refreshDiscoveredModelsAndRerender(); }, 30000);
  const focusListener = () => { refreshInstalledModels(); refreshSubscriptionModels(); refreshOpenRouterModelsAndRerender(); maybeRecoverCatalog(); refreshDiscoveredModelsAndRerender(); };
  window.addEventListener('focus', focusListener);

  async function refreshOpenRouterModelsAndRerender() {
    await refreshOpenRouterModels();
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  }

  // Twin of createTaskModelSelector's recovery (commit "Load the model
  // catalog in the task model selector"): without this, a first
  // refreshCatalogModels() that fired while the backend was still cold-
  // starting (~37s) left this picker on the five-entry CLOUD_API_KEY_SEED
  // for the whole session -- the main selector had the construction-time
  // call and the backend-ready hook but NO retry in its own periodic poll,
  // so the failure latched (found by RCA of a live "Search 18 models…"
  // screenshot: exactly the 5 seed rows + subscription + local, no catalog).
  function maybeRecoverCatalog() {
    if (!catalogFetched) refreshCatalogModelsAndRerender();
  }

  async function refreshCatalogModelsAndRerender() {
    await refreshCatalogModels();
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  }

  async function refreshDiscoveredModelsAndRerender() {
    await applyDiscoveredApiKeyModels();
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  }

  // Until GET /ollama/models has succeeded at least once, the Local group is

  // only a hardcoded seed -- surface that on the control itself rather than
  // letting it read as a verified list. Latched: cleared permanently on the
  // first successful fetch.
  let modelsVerified = false;
  function markModelsUnverified() {
    if (modelsVerified) return;
    selectEl.title = 'Still loading the model list from the AI backend…';
    selectEl.classList.add('model-selector-unverified');
  }
  function markModelsVerified() {
    if (modelsVerified) return;
    modelsVerified = true;
    selectEl.title = '';
    selectEl.classList.remove('model-selector-unverified');
  }

  async function refreshInstalledModels() {
    const tags = await fetchInstalledOllamaTags();
    // No tags means the fetch failed or Ollama is down -- keep whatever is
    // already listed rather than emptying the dropdown on a transient blip.
    //
    // That posture is right, but it used to be SILENT, which is how the
    // hardcoded seed entry ('Qwen2.5-Coder 1.5B') ended up presented as a
    // real, selectable, auto-selected model on a machine that may not have
    // it installed at all -- the "models don't load" symptom. The list is
    // still never emptied on a blip; it is just no longer passed off as
    // authoritative until a fetch has genuinely succeeded once.
    if (!tags.length) {
      markModelsUnverified();
      return;
    }
    markModelsVerified();

    const localGroup = MODEL_GROUPS.find((g) => g.label === 'Local (Ollama)');
    // Rebuilt wholesale from what Ollama actually reports, exactly like the
    // subscription group below and for the same reason: this list used to be
    // additive, so the hardcoded seed entries survived forever even when the
    // model wasn't installed. Picking one then failed with a model-not-found
    // error from Ollama -- the dropdown was offering models the machine did
    // not have. Only what `ollama list` reports can actually be run.
    const next = tags.map((tag) => ({ id: tag, label: labelForOllamaTag(tag), provider: null }));

    const before = localGroup.models.map((m) => m.id).join(' ');
    const after = next.map((m) => m.id).join(' ');
    if (before === after) return;

    localGroup.models = next;
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  }

  async function refreshSubscriptionModels() {
    const models = await buildSubscriptionModels();
    const subscriptionGroup = MODEL_GROUPS.find((g) => g.label === 'Cloud (Subscription)');
    // Rebuilt wholesale rather than merged: unlike Ollama tags (which only
    // ever grow), a provider can become UN-connected (key removed, CLI
    // signed out) between refreshes, and a stale entry for it must not
    // survive that -- selecting it would just fail. BUT only on a fetch that
    // actually succeeded: a transient failure returning [] used to wipe the
    // whole list (and silently swap the user's selection to the local seed).
    // See fetchCodingPlanProvidersOrNull for the failure/empty distinction.
    if (models === null) return; // fetch failed -- keep the last known list
    subscriptionGroup.models = models;
    const previousValue = selectEl.value;
    const fellBack = renderGroups(selectEl, MODEL_GROUPS, previousValue);
    if (fellBack) notifySelectionChanged();
    else refreshConfiguredKeys().then(syncPickerUi);
  }

  // Setting selectEl.value programmatically (inside renderGroups' fallback
  // path) does not fire a native 'change' event, so a silent fallback would
  // otherwise leave the caller's own selectedModel state (chatPanel.js)
  // pointing at an id that no longer exists in the dropdown at all.
  function notifySelectionChanged() {
    const option = selectEl.selectedOptions[0];
    if (option) onChange && onChange(optionToSelection(option));
    syncPickerUi();
  }

  return {
    getSelected: () => {
      const option = selectEl.selectedOptions[0];
      return optionToSelection(option);
    },
    // Powers the /model <query> chat slash command -- the one gap this
    // module had (only getSelected() existed, no programmatic setter).
    // Setting selectEl.value directly does not fire a native 'change'
    // event, so notifySelectionChanged() (already used for the same
    // reason by the fallback-selection path above) does the onChange call
    // manually, keeping chatPanel.js's own selectedModel state in sync
    // exactly as if the user had picked it from the dropdown. Returns
    // false (no-op) if the id doesn't exist in the current option list.
    setSelectedById: (id) => {
      // Try the raw option value first (covers every non-CLI-profile row),
      // then fall back to matching dataset.modelId so a /model slash command
      // like `/model opus` still works for CLI rows whose DOM value is
      // suffixed with @@<profileId> (defaults to the first option whose
      // backend id matches — same ambiguity as the dropdown itself).
      const options = Array.from(selectEl.options);
      const direct = options.find((o) => o.value === id);
      const target = direct || options.find((o) => (o.dataset.modelId || o.value) === id);
      if (!target) return false;
      selectEl.value = target.value;
      notifySelectionChanged();
      return true;
    },
    refreshInstalledModels,
    refreshSubscriptionModels,
    destroy: () => {
      clearInterval(intervalId);
      window.removeEventListener(OLLAMA_MODELS_CHANGED_EVENT, refreshInstalledModels);
      window.removeEventListener(CODING_PLANS_CHANGED_EVENT, refreshSubscriptionModels);
      window.removeEventListener(MODEL_CATALOG_CHANGED_EVENT, catalogChangedListener);
      window.removeEventListener('focus', focusListener);
    },
  };
}
