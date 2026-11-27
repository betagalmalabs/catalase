# AGENTS.md

Catalase: local-first AI code editor (Electron + Monaco shell, Python FastAPI backend). Apache-2.0, alpha.

## Build & test
Keep the repo on a path with no spaces (Windows native toolchains break otherwise).
- Desktop dev: `cd apps/desktop && npm install && npm run dev`
- Renderer build: `npm run build:renderer` (smoke tests run against `renderer/dist/`, not source; rebuild after any `renderer/src` or `renderer/index.html` edit)
- Backend setup: `cd packages/ai-backend && python -m venv .venv && .venv/Scripts/pip install -r requirements.txt`
- Backend run: `.venv/Scripts/python main.py` (ws://localhost:7432)
- Backend tests: `.venv/Scripts/python -m pytest -q` (~830 tests)
- Desktop smoke: `cd apps/desktop && CI=true npm run test:smoke` (needs backend on 127.0.0.1:7432 and Ollama with `qwen2.5-coder:1.5b`)
- Other desktop checks: `npm run test:unit`, `test:main`, `check:version`, `check:contrast`
- Area sweeps (`sweep-<Area>-<scenario>.js`) and the `_verify_*` scripts were archived out of `apps/desktop/scripts/` before 1.0.0-alpha.1; they remain in git history. End-to-end coverage now comes from the black-box Playwright suite run by the release workflow (see `docs/RELEASING.md`).
- Installers: `npm run dist:win`; Linux must be built in Docker (see CONTRIBUTING.md). Do not bump the `python:3.12-bookworm` base image.
- If launching Electron directly, unset `ELECTRON_RUN_AS_NODE` first.

## Directory map
- `apps/desktop/` Electron + React/TS editor shell (`main/`, `renderer/`, `scripts/`, `installer/`)
- `apps/vscode-extension/` thin VS Code client for the same backend WebSocket
- `packages/ai-backend/` Python sidecar: routing, cost tracking, repo-map, memory; `tests/` inside
- `docs/` INSTALLING, RELEASING, OPEN_SOURCE_STRATEGY, STYLE_GUIDE
- `release/` per-platform packaging scripts, updater feeds (`alpha.yml`), checksums
- Root: README, CONTRIBUTING, ROADMAP, SECURITY, TRADEMARKS, LICENSE

## Lint rules
- Python: ruff, config in `packages/ai-backend/ruff.toml` (py312, line-length 120)
- Selected: E, F, I, SIM, TRY, RUF. Ignored: E501, TRY003, TRY300, TRY301, TRY004
- Tests are exempt from TRY. Run `ruff check .` inside `packages/ai-backend`.
- No JS/TS linter is configured; match surrounding style.

## Style
UI visual language (neoPOP, color tokens, elevation) is in `docs/STYLE_GUIDE.md`. All UI colors are CSS custom properties in `apps/desktop/renderer/index.html`; add themes as variable blocks, not JS.

## Extension points (one-entry changes)
- Provider: `CodingPlanProvider` in `packages/ai-backend/coding_plan_providers.py`
- Model: `CatalogModel(...)` in `packages/ai-backend/marketplace.py`

## PR checklist
- [ ] `ruff check` clean and backend pytest passes
- [ ] Desktop smoke passes after `npm run build:renderer` (if UI touched)
- [ ] `npm run check:version` passes if versions changed (package.json, `BACKEND_VERSION`, tag must match)
- [ ] UI changes follow `docs/STYLE_GUIDE.md`; `npm run check:contrast` passes
- [ ] No secrets, tokens or absolute local paths committed
- [ ] Docs updated (README/CONTRIBUTING/docs) when behavior changes
- [ ] "Catalase" name/logo use respects `TRADEMARKS.md`
