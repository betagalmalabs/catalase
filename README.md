# Catalase

An AI code editor that runs models on your machine by default, and uses a cloud model only when you tell it to.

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

Download the installer for your platform from the [Releases page](https://github.com/betagalmalabs-cyber/Catalase-Build/releases).

| Platform | File |
|---|---|
| Windows | `Catalase-Setup-<version>.exe` |
| Linux (portable, updates itself) | `Catalase-<version>.AppImage` |
| Linux (Debian/Ubuntu) | `.deb` package |

macOS is not available yet: it needs a macOS build machine.

**The "unknown publisher" warning is expected.** Catalase is not code-signed. On Windows, SmartScreen shows a warning: choose *More info*, then *Run anyway*. On Linux you may see an unverified-source warning. Download only from the Releases page and compare the file's SHA-256 with the checksum published there. If that trade-off does not suit your environment, build from source.

Full steps, including updates, are in [docs/INSTALLING.md](docs/INSTALLING.md).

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

Agent mode lets the model read files, write files and run commands in the open project. Choose how much it may do without asking:

| Mode | Behaviour |
|---|---|
| **Manual** | Every action needs your approval |
| **Auto** | Low-risk actions run; risky ones still ask |
| **Edit Automatically** | Everything runs immediately |
| **Plan** | The model proposes a plan; nothing runs until you approve it |

You can change the mode while a task is running, and undo any file write with one action.

## When something doesn't work

| Symptom | What to check |
|---|---|
| No suggestions | Is Ollama running (`curl localhost:11434/api/tags`)? Is the model pulled (`ollama list`)? Suggestions fail silently by design, because they fire on every typing pause |
| "Model not found" | `ollama pull <name>`, or install it from the Marketplace |
| A model shows "Not recommended" | Your machine's total RAM is below the model's minimum. "Will run, slower" means it fits but memory is tight right now; closing other apps helps |
| Chat says the backend is unreachable | The AI backend did not start. Restart Catalase; if it persists, launch it from a terminal to see its output |
| A key tests as invalid but you are sure it is right | On a coding plan, check you saved it in the coding-plan row |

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

- [ROADMAP.md](ROADMAP.md): what has shipped, what is being built, and what comes next.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to build, test and contribute.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [TRADEMARKS.md](TRADEMARKS.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
