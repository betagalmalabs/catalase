# Catalase — Open-Source Launch Strategy (gating, email capture, open-core boundaries)

Working strategy for the GitHub launch. Supersedes earlier "Feature Gating &
Login Strategy" drafts; grounded in a code-level audit (2026-09-28).

## The deciding constraint

A login gate is only real if the gated thing requires a server Catalase
controls. Everything that runs entirely on the user's machine can't be
meaningfully gated in an open-source project — a forker deletes the check in
one commit, while compliant users eat the friction.

**Audit result:** Catalase has **no Catalase-controlled server that anything
depends on** — the one exception is the crash-reporter's "Email me when this
is fixed" affordance (`apps/desktop/renderer/src/toast.js`), which already
POSTs to `https://portal.catalase.dev/api/crash-reports`. That endpoint does
not resolve yet and the path is opt-in/consent-gated (see below), but the
code is real and already targets a Catalase-owned domain, so it is not
covered by the "third-party vendor API" claim that follows. Every external
endpoint in `packages/ai-backend/` — the audited surface for that claim — is
a third-party vendor API (HuggingFace, OpenRouter, Z.ai, bigmodel.cn). Zero
telemetry exists — the error log (`apps/desktop/main/errorLog.js`) is local
by design and documents itself as "not telemetry." The features earlier
drafts proposed to gate are all purely local today:

| Earlier draft's claim | Reality |
|---|---|
| "Model Marketplace … naturally server-side" | Fit-ranking is a local function: `system_profile.detect_hardware()` + `classify_fit()` applied in `marketplace.py`. The "curated ranking" is a static `CATALOG` tuple. |
| "Budget cap needs aggregate usage data" | `cost_tracker.py` is fully local. |
| Cloud snapshots / hosted watchdog / MCP registry / managed Git | Don't exist. Net-new engineering. |

**Consequence:** the three-tier model (open core / free account / paid) is the
right *target state* but not the *launch state*. Gating local features at
launch would read as "open source in name only" and stop nobody.

## Decisions

1. **Open core.** Client code is Apache-2.0 in this repo. All future
   Catalase-hosted services stay closed-source server-side. The "Catalase"
   name and logo are trademarked and excluded from the code license
   (see `LICENSE` additional notice + `TRADEMARKS.md`).
2. **Soft opt-in email capture at launch; gating follows server dependencies
   as they're built** — never before.

## Email capture at launch (all opt-in, never blocking)

Highest-intent first:

1. **Crash-reporter opt-in.** The error dialog offers "Email me when this is
   fixed" (optional email + consent). People reporting bugs want contact —
   this is the honest version of "turn black-box testing into a two-way
   channel." This is the one Catalase-controlled server dependency already
   wired at launch: `toast.js` POSTs to `portal.catalase.dev` (not yet live)
   on explicit Send click only; nothing is sent without explicit consent;
   degrades silently offline.
2. **Onboarding signup step** — skippable "get release notes + model updates."
3. **Settings → About newsletter checkbox** — persistent, quiet.

## First gated features (build order — each gates only when its server exists)

1. **Cloud-assisted project snapshots** — server-written snapshots obsolete
   the local-only B2 timing-bug class for real.
2. **Hosted MCP server registry** — one-click verified installs; the local
   JSON config stays open.
3. **Cross-device cost/usage dashboard** — the real aggregate data that turns
   the never-tested budget-cap risk into monitored behavior.
4. **Managed/pooled API keys** — first paid-tier candidate (metered, org
   seats, priority routing).

## Open-core boundaries

**Cannot be taken by a fork:** the "Catalase" name/logo (trademark, not
copyright); all hosted services (live only on Catalase's servers, never in the
repo); access credentials for Catalase-hosted services.

**Can be taken by a fork (by design):** every line of client code — Electron
shell, renderer, the Python ai-backend (the installer's `ai-backend.exe`
is built from this repo's source), and the VS Code extension
(`apps/vscode-extension/`). A fork may rebrand its own UI text; it may
not distribute a modified build under the "Catalase" name.

## What's customizable / contribution surfaces

- **Theming:** all colors are CSS custom properties + `data-theme` switching in
  `apps/desktop/renderer/index.html` — full re-skin without JS.
- **Providers:** `CODING_PLAN_PROVIDERS` registry in
  `packages/ai-backend/coding_plan_providers.py` — one dataclass entry per
  provider.
- **Model catalog:** `CATALOG` tuple in `marketplace.py`; dynamic discovery
  via `model_discovery.py` (HuggingFace) and `openrouter_discovery.py`.
- **Custom slash commands:** user-configurable in the chat panel today.
- **MCP servers:** local JSON config, user-extensible.
- **Community agents:** the planned Marketplace tab (TODO.md Phase 4) — the
  headline contribution surface post-launch.
- **Capability allowlists:** effort/thinking model prefixes in
  `litellm_adapter.py` — one line per new model family.
