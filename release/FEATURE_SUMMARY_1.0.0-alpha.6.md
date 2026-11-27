# Catalase 1.0.0-alpha.6 — Feature Summary

**Release date:** 2026-11-27 · **Channel:** alpha · **Supersedes:** 1.0.0-alpha.5

**One fix, one UX addition.** The renderer now actually consumes the model catalog the
backend has served all along, and the picker's row icons are explained in the UI.

- **Catalog unwrapping fix** (`fetchModelCatalog`): read the body from
  `httpRelay`'s `.json` like every sibling fetcher. This was the final layer of the
  model-picker RCA — with it, the full Cloud (API Key) group (30 models, including the
  complete Claude family: Sonnet 4.6, Haiku 4.5, Opus 4.7, Sonnet/Opus/Haiku 5.x,
  Fable 5.x) appears in the picker and `/model` list. Verified by a new DOM-level
  sweep assertion (T18: 30 rows live, seed is 5).
- **Icon legend** in the picker: "🔒 needs an API key in Settings · ⚡ needs separate
  credits", shown whenever such rows exist — previously the icons were undocumented.
- **Sweep hardening**: T18 (UI populates) added; T17 no longer fails on the legitimate
  `context_window: null` of OpenRouter's auto-router.

Everything else is unchanged from alpha.5: packaged backend serves the catalog (the
alpha.5 freeze fix), live per-provider discovery (Zhipu / Z.ai Coding Plan / Groq /
xAI), hosted catalog at catalase.dev (24h ETag cache), chat/task picker recovery.
