# Catalase 1.0.0-alpha.6 — Release Notes

**Release date:** 2026-11-27
**Supersedes:** 1.0.0-alpha.5
**Channel:** alpha — feed `alpha.yml`

## Summary

Fixes the last layer of the model-picker RCA: the renderer discarded the catalog
response even when the backend served it correctly. Also documents the picker's row
icons in the UI itself. Everything from alpha.5 (including the packaged-backend fix) is
included.

## The bug, in full

`main/httpRelay.js` resolves `request()` to `{ ok, status, json, text }` — the parsed
body lives at **`.json`**. `fetchModelCatalog()` in the renderer returned the raw
wrapper instead of `.json`, so `refreshCatalogModels()` read `data.models` off the
wrapper — always `undefined` — and early-returned, keeping the five-entry seed. This
made the Cloud (API Key) group seed-only on **every** build, dev and installed alike,
even while `GET /models/catalog` answered HTTP 200 with all 30 models.

Every sibling fetcher unwrapped correctly (`fetchOpenRouterModels` → `res.json?.models`,
`fetchCodingPlanProvidersOrNull` → `res.json?.providers`); this was the only one that
didn't. It is why the full Claude catalog (Sonnet 4.6, Haiku 4.5, Opus 4.7, …) never
appeared in the picker despite being present in the backend, the bundled baseline, and
the hosted catalase.dev catalog.

## Fixes

- `fetchModelCatalog()` now unwraps `.json` like every sibling fetcher.
- `sweep-ModelCatalog.js` gains **T18**: a real DOM assertion that the chat picker's
  Cloud (API Key) optgroup populates beyond the seed (>10 rows). T1–T17 verified the
  backend and the data; only a UI-level assertion could have caught this split — the
  same verification gap that let the alpha.2–alpha.4 freeze bug ship.
- T17 corrected: `openrouter/auto` legitimately ships `context_window: null` (it's an
  auto-router) and no longer fails the sweep.
- The picker's row icons are now explained in the UI: a legend line ("🔒 needs an API
  key in Settings · ⚡ needs separate credits") appears at the bottom of the picker
  whenever a locked or credits-gated row exists. Previously the icons had no visible
  meaning anywhere (user-reported).

## Verification for this build

`sweep-ModelCatalog.js` T18 **PASS: 30 rows** in the live picker DOM (seed is 5) —
run against the real app with the real backend. Backend suite 849 passed, ruff clean,
`test:unit` 21/21, `test:main` 88/88, `check:version` OK, `check:contrast` OK. The
frozen backend exe is byte-identical to alpha.5's smoke-tested build (no backend change
in this release).
