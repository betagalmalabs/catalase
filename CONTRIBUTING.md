# Contributing to Catalase

## Repo layout

- `apps/desktop/` — Electron + React + TypeScript shell. A lightweight, from-scratch editor shell (not a vscode fork) built around Monaco, xterm.js/node-pty for the terminal, and a native file tree/git panel. See "Why not fork vscode" below.
- `packages/ai-backend/` — Python 3.12+ FastAPI sidecar process. Owns all AI orchestration: task classification, hybrid routing, cost tracking, repo-map, VCM, AirLLM queue, humanizer, PMP memory store. Communicates with the Electron renderer over a single WebSocket at `ws://localhost:7432`.
- `apps/vscode-extension/` — Thin VS Code extension client. Connects to the same `packages/ai-backend` WebSocket API as `apps/desktop`, so it does not bundle or start a backend of its own. Same Apache-2.0 license as the rest of the repo (see `LICENSE` in this subtree).

## Why not fork vscode

An earlier iteration of this plan forked `microsoft/vscode` directly, reasoning that it's MIT-licensed and already ships the non-AI MVP (Monaco, LSP, terminal, git panel). In practice, the current upstream snapshot turned out to be far heavier and more entangled than that assumption held:

- It bundles the proprietary, subscription-gated GitHub Copilot Chat extension (`extensions/copilot`, ~1,150 npm packages on its own).
- It has grown a first-party `src/vs/platform/agentHost/` layer wired directly to proprietary Claude/Codex/Copilot SDKs as **core platform code**, not a removable extension — deleting those dependencies breaks compilation of platform-level files, not just an optional feature.
- Total dev checkout footprint: ~6GB, dominated by the above rather than by the actual editor (Monaco/LSP/terminal are comparatively small).

None of that is compatible with Catalase's "free forever, no vendor lock-in, lightweight" goals, so the fork strategy was abandoned in favor of building a small Electron+Monaco shell directly — more upfront build work, but a fully understood, lightweight, MIT-only dependency tree with no proprietary coupling to strip out later. This mirrors the repo layout in the original product specification.

## Local development

### apps/desktop (Electron shell)
```
cd apps/desktop
npm install
npm run dev
```

### packages/ai-backend (Python sidecar)
```
cd packages/ai-backend
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt
.venv/Scripts/python -m pytest tests/ -v
.venv/Scripts/python main.py   # runs FastAPI on ws://localhost:7432
```

**Windows note:** keep the repo on a path with no spaces (e.g. `D:\CatalaseIDE`) — several native-module toolchains (node-gyp, electron-builder) break on quoted paths containing spaces on Windows.

**`ELECTRON_RUN_AS_NODE` gotcha:** if you launch Electron from a shell/CI environment that has `ELECTRON_RUN_AS_NODE=1` set (some sandboxed dev environments set this globally), the Electron binary runs `main.js` as plain Node instead of the real Electron runtime — `require('electron')` then returns a path string instead of the `{ app, BrowserWindow, ... }` API, and `app.whenReady()` throws `Cannot read properties of undefined`. `npm run dev` clears the variable for its own invocation via `cross-env`; if you invoke `electron .` directly, unset it first (`env -u ELECTRON_RUN_AS_NODE electron .` on POSIX shells, or clear it in PowerShell).

## Testing

```
cd packages/ai-backend && .venv/Scripts/python -m pytest -q     # ~434 tests
cd apps/desktop && CI=true npm run test:smoke                   # real Electron UI
```

The one-off area sweeps (`sweep-<Area>-<scenario>.js`) that used to live in
`apps/desktop/scripts/` were archived before 1.0.0-alpha.1 and can still be
read in git history. End-to-end coverage now comes from the black-box Playwright
suite that the release workflow runs against the built installer (see
`docs/RELEASING.md`).

The smoke test drives the actual app (real clicks, real WebSocket, real git) and
needs the ai-backend running on `127.0.0.1:7432` plus Ollama with
`qwen2.5-coder:1.5b` pulled.

**The smoke test runs against `renderer/dist/`, not source.** Run
`npm run build:renderer` after editing anything under `renderer/src/` or
`renderer/index.html`, or the test silently exercises the previous bundle and
reports passes/failures for code you didn't write.

## Building installers

### Windows
```
cd packages/ai-backend && .venv/Scripts/python build_ai_backend.py   # -> dist/ai-backend.exe
cd apps/desktop && npm run dist:win                                  # -> dist/Catalase Setup <ver>.exe
```

### Linux — must be built in Docker, not on Windows
Two independent reasons, both discovered the hard way:

1. **AppImage cannot be packaged on Windows.** The appimage tool ships no Windows
   `mksquashfs`; electron-builder falls back to the macOS binary and dies with
   `ENOENT`.
2. **PyInstaller freezes are glibc-version-locked.** A binary only starts on a
   target whose glibc is >= the build machine's, so the freeze must happen on an
   appropriately old base image.

```
# 1. Freeze the Python backend for Linux (bookworm = glibc 2.36)
cd packages/ai-backend
docker build -f Dockerfile.build-linux -t catalase-ai-backend-linux-build .
docker create --name x catalase-ai-backend-linux-build
docker cp x:/build/dist/ai-backend ./dist-linux/ai-backend
docker rm x

# 2. Package AppImage + .deb (build context is the REPO ROOT, not apps/desktop —
#    package.json's linux.extraResources reaches up to ../../packages/...)
cd ../..
docker build -f apps/desktop/Dockerfile.build-linux -t catalase-desktop-linux-build .
docker create --name y catalase-desktop-linux-build
docker cp y:/repo/apps/desktop/dist/. ./release/
docker rm y
```

**Do not bump `Dockerfile.build-linux`'s base image casually.** It is pinned to
`python:3.12-bookworm` (glibc 2.36), which covers Ubuntu 22.04+, Debian 12+, and
current Fedora. The unpinned `python:3.12-slim` tag has moved to Debian trixie
(glibc 2.38) and produced binaries that died at startup on Debian 12 and Ubuntu
22.04 LTS with `libm.so.6: version 'GLIBC_2.38' not found`.

### Verifying a Linux artifact

Inspecting `.deb` contents is **not** verification — it cannot catch a startup
failure, and a broken binary once passed exactly that check. Actually run it:

```
docker run --rm -v "$PWD/packages/ai-backend/dist-linux:/src:ro" python:3.12-slim \
  sh -c "cp /src/ai-backend /tmp/b && chmod +x /tmp/b && (/tmp/b > /tmp/log 2>&1 &) && sleep 35 && \
  python -c \"import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:7432/health').read())\""
```

### Not covered

- **macOS** — deferred; needs real Apple hardware, not buildable on Windows.
- **macOS code signing / notarization** — no Apple Developer account.
- **Windows code signing** — wired but off until a signing identity exists
  (`CATALASE_SIGNING`, see [docs/RELEASING.md](docs/RELEASING.md)). Until then
  installers show "unknown publisher" / SmartScreen warnings. Expected and
  disclosed, not a bug.

## Good first contributions (registry-driven, low-risk surfaces)

Most of Catalase's extension points are data registries — adding to one is a
one-entry change with no branching code:

- **A new model provider** — one `CodingPlanProvider` dataclass entry in
  `packages/ai-backend/coding_plan_providers.py` (set `executable` +
  `model_flag` for CLI providers that accept a per-model override; `models`
  for API-key providers). Detection, dispatch, and the model-selector dropdown
  pick it up automatically.
- **A new catalog model** — one `CatalogModel(...)` entry in
  `packages/ai-backend/marketplace.py`'s `CATALOG` tuple. Verify the exact
  Ollama tag exists on ollama.com/library first; RAM/VRAM numbers should come
  from the vendor's published requirements.
- **A theme** — every color in the UI is a CSS custom property
  (`--bg-*`, `--text-*`, `--accent`, ...) in `apps/desktop/renderer/index.html`,
  switched via `data-theme`. A new theme is a new variable block, no JS.
- **A community agent / custom command** — custom slash commands are
  user-configurable today (chat panel); the community-agent Marketplace tab is
  the planned contribution surface (see `ROADMAP.md`, "Marketplace: Community Agents").

## License

Apache License 2.0. See `LICENSE` at the repo root. Note the license's
trademark exclusion (Section 6) and the additional notice at the bottom of the
`LICENSE` file: the "Catalase" name and logo are **not** covered by the code
license — see `TRADEMARKS.md` before redistributing a build.
