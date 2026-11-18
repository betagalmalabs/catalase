# Catalase

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) [![GitHub release](https://img.shields.io/github/v/release/betagalmalabs/catalase?include_prereleases&sort=semver&display_name=tag&label=release)](https://github.com/betagalmalabs/catalase/releases) [![CI](https://img.shields.io/github/actions/workflow/status/betagalmalabs/catalase/ci.yml?branch=main&event=push&label=CI)](https://github.com/betagalmalabs/catalase/actions/workflows/ci.yml)

An AI code editor that runs models on your machine by default, and uses a cloud model only when you tell it to.

Website, user guide and downloads: **[catalase.dev](https://catalase.dev)**

- **Local-first.** Autocomplete and chat run against Ollama on localhost. Inline completion never touches a cloud provider: that code path has no network client for one.
- **Use the subscription you already pay for.** Claude Pro/Max, GLM Coding Plan, Copilot, ChatGPT Plus, Gemini, Qwen, Amazon Q, opencode.
- **You see the cost.** A live meter and a hard session cap that switches to a local model instead of quietly spending more.

Catalase is alpha software (0.0.6-alpha.2). Expect rough edges, and please report them.

## What it does

| Area | What you get |
|---|---|
| Editor | Monaco-based editor with tabs, a diff viewer, Python diagnostics and hover, an integrated terminal, a file tree and a git panel |
| Inline suggestions | Ghost-text completion from a local model as you type |
| Chat | Streaming answers with clickable `file.py:42` references, `@` file mentions, image attachments and side questions (`/btw`) |
| Agent mode | The model reads files, writes files and runs commands inside your project, under the permission level you choose. Every file write can be undone |
| Models | Local models through Ollama, cloud models through your own API keys, and subscription plans through the vendor's own CLI. Switch at any time from one dropdown |
| Marketplace | A catalog of open models, each labelled by whether it fits your machine's RAM and VRAM right now |
| Memory | Conversation history per project, and `/remember` notes that are fed back into later prompts |
| Git help | Generated commit messages, pull-request descriptions and plain-language diff explanations |
| Cost and privacy | A cost meter, a session budget cap, and a local-only mode enforced by the backend |

A VS Code extension in `apps/vscode-extension` brings the same chat to VS Code.

## Install

Download the installer for your platform from the [Releases page](https://github.com/betagalmalabs/catalase/releases).

| Platform | File |
|---|---|
| Windows | `Catalase-Setup-<version>.exe` |
| Linux (portable, updates itself) | `Catalase-<version>.AppImage` |
| Linux (Debian/Ubuntu) | `.deb` package |

macOS is not available yet: it needs a macOS build machine.

**The "unknown publisher" warning is expected.** Catalase is not code-signed. On Windows, SmartScreen shows a warning: choose *More info*, then *Run anyway*. On Linux you may see an unverified-source warning. Download only from the Releases page and compare the file's SHA-256 with the checksum published there. If that trade-off does not suit your environment, build from source.

Full steps, including updates, are in [docs/INSTALLING.md](docs/INSTALLING.md).

## Quickstart

Three steps from a fresh install to your first agent change. The labels below match the app.

### 1. Open a folder

```
File > Open Folder...   ->   demo-project/
```

### 2. Pick a model

```
$ ollama pull qwen2.5-coder:1.5b
Chat panel:  mode = Agent   permissions = Ask before every change   model = qwen2.5-coder:1.5b
```

### 3. Run your first agent task

```
You      Add a docstring to parse_args() in cli.py
Catalase Reading cli.py ...
  write_file                                   cli.py
  + """Parse command-line arguments."""
  [Accept]  [Reject]
You      (click Accept)
  write_file ok                                [Undo]
You      (click Undo)
  [Undone ✓]      cli.py is back to how it was
```

Nothing is written until you click **Accept**, and **Undo** restores the file after a write.

## Set up, in about three minutes

### 1. Install Ollama and pull a model

Catalase needs a local model for autocomplete and offline chat.

```bash
# https://ollama.com/download
ollama pull qwen2.5-coder:1.5b
```

`qwen2.5-coder:1.5b` is the default: about 1 GB, and it runs on a laptop without a GPU. For better completions on a bigger machine, open the **Marketplace** and pick a model marked as a good fit for your hardware.

### 2. Open Catalase and open a folder

Choose **Open Folder** in the sidebar. Catalase indexes the project so chat can resolve `file.py:42` references to real locations.

### 3. Start typing

Ghost-text suggestions appear as you type.

| Key | Action |
|---|---|
| `Tab` | Accept |
| `Esc` | Dismiss |
| `Alt+]` / `Alt+[` | Next / previous suggestion |

Speed depends on your hardware, and Settings → Editor tells you which case you are in:

| Hardware | Expect |
|---|---|
| Discrete GPU | 50–200 ms, feels instant |
| Integrated GPU | 300–800 ms, a brief pause |
| CPU only | 500 ms–3 s, behind your typing |

If it feels slow on CPU, pull a smaller model or turn suggestions off in Settings → Editor.

## Using a cloud model

### A subscription you already have

Settings → **Coding Plans (Subscription)**. Catalase runs the vendor's own CLI, which you sign into yourself. No credential passes through Catalase, and none is stored by it.

| Plan | CLI |
|---|---|
| Claude Pro/Max | `npm install -g @anthropic-ai/claude-code` |
| GitHub Copilot | `npm install -g @github/copilot` |
| ChatGPT Plus/Pro | `npm install -g @openai/codex` |
| Google AI Pro/Ultra | `npm install -g @google/gemini-cli` |
| Alibaba Coding Plan | `npm install -g @qwen-code/qwen-code` |
| Amazon Q Developer | [AWS installer](https://aws.amazon.com/q/developer/) |
| opencode (bring your own plan) | `npm install -g opencode-ai` |

Sign in once in a terminal, then pick the model from the selector. These show **$0.00 (subscription)** in the cost meter. That is not a claim the usage is free: billing happens on the vendor's side, and Catalase has no basis to meter it.

Cursor and Windsurf are not listed. Their subscriptions are tied to their own editors, with no CLI another tool can drive.

### An API key

Settings → **API Keys & Accounts**. Anthropic, OpenAI, Google, Zhipu and OpenRouter are supported, and each can hold several named accounts. **Test** checks the key against the real API before you rely on it.

Keys are encrypted at rest with your operating system's keychain and never written to a config file.

Z.ai Coding Plan keys are served from a different host than pay-as-you-go keys, so they have their own row in Settings. A key saved in the wrong row reports "no balance" even though it is valid.

## Keeping control of spend

- **Cost meter:** always visible, updated after every response.
- **Session cap:** Settings → Budget. You get a warning at 80%; at 100% Catalase switches to a local model.
- **Local-only mode:** Settings → Privacy. Forces every chat request to a local model. It is enforced by the backend, not only the interface.

## Agent mode

Agent mode lets the model read files, write files and run commands in the open project. Pick **Agent** from the mode dropdown (**Chat** only answers and never touches your files; **Plan** writes a plan first), then choose how much it may do without asking:

| Setting | Behaviour |
|---|---|
| **Ask before every change** | Every action needs your approval |
| **Ask only for risky changes** | Low-risk actions run; risky ones still ask |
| **Don't ask — make changes right away** | Everything runs immediately |
| **Plan** (mode) | The model proposes a plan; nothing runs until you click **Execute plan** |

You can change the mode while a task is running, and undo any file write with one action.

## When something doesn't work

| Symptom | What to check |
|---|---|
| No suggestions | Is Ollama running (`curl localhost:11434/api/tags`)? Is the model pulled (`ollama list`)? Suggestions fail silently by design, because they fire on every typing pause |
| "Model not found" | `ollama pull <name>`, or install it from the Marketplace |
| A model shows "Not recommended" | Your machine's total RAM is below the model's minimum. "Will run, slower" means it fits but memory is tight right now; closing other apps helps |
| Chat says the backend is unreachable | The AI backend did not start. Restart Catalase; if it persists, launch it from a terminal to see its output |
| A key tests as invalid but you are sure it is right | On a coding plan, check you saved it in the coding-plan row |

## Known limits

Catalase is alpha software (0.0.6-alpha.2). The most important gaps are below; the full list, with workarounds, is at [catalase.dev/limits.html](https://catalase.dev/limits.html).

| Limit | Why / status |
|---|---|
| No macOS build | Windows and Linux (AppImage, .deb) only. A macOS packaging script exists but is untested; build from source. |
| Unsigned installer | Alpha builds are not code-signed, so SmartScreen warns on first run. Verify the SHA-256 first. |
| `.deb` cannot self-update | The Windows installer and AppImage can. Reinstall a newer `.deb`, or use the AppImage. |
| Python-only code intelligence, no debugger | Diagnostics and go-to-definition use pyright. Other languages get highlighting and AI suggestions only. |
| Git is push-only | No pull, fetch, merge, stash or conflict UI. |
| Create PR needs GitHub and `gh` | GitHub only (via the GitHub CLI). Pre-push checks are tested; PR creation was not run against a live repo. |
| llama.cpp is not used for chat yet | It installs from Settings, but chat still routes through Ollama. Model discovery covers Hugging Face GGUF only. |
| Some cloud paths unverified | Paid API-key calls, budget-cap behavior at real spend, subscription CLIs and local-only mode are not verified end to end. |
| Some actions cannot be cancelled | Ollama pull, CLI install, Test Key and MCP connect. |
| Approval modes and Undo not verified end to end | Start a session branch before a large task so changes are easy to discard. |
| MCP is configured by file only | Edit `.catalase/mcp_servers.json`; there is no management screen. Two same-named tools on one server break. |
| Agent features not present | No multi-agent runs, per-task worktrees, skills, hooks, plugins, headless mode or SDK, or web search tool. |
| Conversation gaps | Rewind and Fork work on chat turns only, not Agent turns. No permanent delete, context compaction or session export. |
| No automatic backend restart | After a crash, restart Catalase (files and conversations are kept). Status may read Connected after a dropped stream. |


## Build from source

Catalase has two parts: an Electron desktop app and a Python AI backend that the app talks to over a local WebSocket.

```bash
# AI backend (Python 3.12+), inside a virtual environment
cd packages/ai-backend
pip install -r requirements.txt
python main.py                    # serves ws://localhost:7432

# Desktop app (Node.js 24+), in a second terminal
cd apps/desktop
npm install
npm run dev
```

On Windows, keep the repository on a path with no spaces. [CONTRIBUTING.md](CONTRIBUTING.md) covers the repository layout, running the tests and building installers.

## Project

- [catalase.dev](https://catalase.dev): the website, with the user guide, downloads and the full list of known limits.
- [ROADMAP.md](ROADMAP.md): what has shipped, what is being built, and what comes next.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to build, test and contribute.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [TRADEMARKS.md](TRADEMARKS.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
