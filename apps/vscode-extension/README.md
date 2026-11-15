# Catalase for VS Code

Catalase's AI chat and agent tools inside stock VS Code — connects to the
same `ai-backend` WebSocket API the Catalase desktop IDE uses, so
switching between the two never means switching how Catalase itself
works.

## Requirements

This extension is a thin client. It does **not** bundle or start the AI
backend — you need `packages/ai-backend` running separately:

```bash
cd packages/ai-backend
python -m uvicorn main:app --host 127.0.0.1 --port 7432
```

(See the repo root README for full backend setup — Python 3.12, `pip
install -r requirements.txt`, optionally Ollama running locally for
offline/local models.)

## Features

- **Chat panel** — a sidebar view (Catalase icon in the Activity Bar)
  connected to `ai-backend`'s WebSocket, streaming responses token by
  token, same protocol as the desktop app's chat panel.
- **Explain Selection** — right-click selected code → "Catalase: Explain
  Selection" sends the selection plus a `filename:L10-L25` reference to
  the model, same prompt shape as the desktop app's Monaco context-menu
  action.

## Settings

| Setting | Default | Description |
|---|---|---|
| `catalase.backendUrl` | `ws://127.0.0.1:7432/` | WebSocket URL of `ai-backend`. |
| `catalase.backendHttpUrl` | `http://127.0.0.1:7432` | HTTP base URL of `ai-backend` (non-WebSocket endpoints). |
| `catalase.defaultModel` | `qwen2.5-coder:1.5b` | Model id sent with each chat request — same string convention as the desktop app (litellm-style: bare Ollama tag for local, `anthropic/claude-sonnet-5` etc. for cloud). |

## Scope of this first pass

This is an MVP slice of the desktop app's AI Chat Panel, not a full port:

- **Not yet included**: agent mode / tool-calling permission modes,
  @-mentions, Plan mode, `/remember` and `/btw` slash commands, cost
  meter, model-switcher dropdown (edit `catalase.defaultModel` in
  Settings instead), session restore. These exist in the desktop app
  (`apps/desktop`) and are candidates for a follow-up pass here.
- **BYOK**: cloud models need an API key. This extension does not yet
  have its own key-management UI — it relies on `ai-backend`'s BYOK
  settings store the desktop app writes to, so run the desktop app once
  to configure a key, or set the relevant provider's env var when
  starting `ai-backend`.

## Installing

Build a `.vsix` and install it into any VS Code (this doesn't publish to
the Marketplace — it's a local, sideloaded install):

```bash
npm install
npm run dist:vsix   # produces catalase-vscode-<version>.vsix
```

Then in VS Code: Extensions panel → `...` menu → "Install from VSIX..." →
pick the file. Or from the command line: `code --install-extension
catalase-vscode-0.0.1.vsix`.

## Development

```bash
npm install
npm run build       # bundles src/extension.ts -> dist/extension.js
npm run test:unit   # real end-to-end test against a running ai-backend
```

Press F5 in VS Code (with this folder open) to launch an Extension
Development Host for manual testing.
