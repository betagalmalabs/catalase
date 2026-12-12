<div align="center">

<img src="docs/media/logo/icon-512.png" width="220" alt="Catalase logo" />

# Catalase

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) [![release](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fgate.catalase.dev%2Fversion.json&query=%24.version&label=release)](https://catalase.dev/download.html) [![CI](https://img.shields.io/github/actions/workflow/status/betagalmalabs/catalase/ci.yml?branch=main&event=push&label=CI)](https://github.com/betagalmalabs/catalase/actions/workflows/ci.yml)

</div>

An AI code editor that runs models on your machine by default, and reaches a cloud model only when you tell it to.

Website and user guide: <a href="https://catalase.dev" target="_blank" rel="noopener">catalase.dev</a>. Downloads: <a href="https://catalase.dev/download.html" target="_blank" rel="noopener">catalase.dev/download.html</a>

> **Note on links.** GitHub's README renderer strips `target="_blank"` for security, so links on this page open in the same tab. To keep the GitHub tab open, Ctrl/Cmd+click (or middle-click) any link, or read this README on <a href="https://catalase.dev" target="_blank" rel="noopener">catalase.dev</a> where links open in a new tab as intended.

### Why Catalase

- **One dropdown, every model — no config file to edit.** Switch between a local Ollama model, llama.cpp, a Claude Pro subscription, a GLM Coding Plan, a BYOK Anthropic / OpenAI / Google / Zhipu / Groq / xAI / OpenRouter key, or Amazon Q — all from the picker in the chat bar, or with `/model <name>` in chat. No `settings.json`, no backend restart, no shell env vars: pick it and keep typing.
- **Local-first by design.** Autocomplete runs against Ollama on localhost; chat runs against Ollama or llama.cpp. The inline-completion code path has no network client wired to a cloud provider — it *cannot* leak, by construction.
- **Keychain-sealed keys, never in a dotfile.** API keys are encrypted at rest with the OS keychain (Windows Credential Manager / macOS Keychain / Linux libsecret). The raw key never enters the renderer process or a config file on disk.
- **Use the subscription you already pay for.** Claude Pro/Max, GLM Coding Plan, GitHub Copilot, ChatGPT Plus, Google AI Pro, Qwen, Amazon Q and opencode plans are driven through the vendor's own signed-in CLI — no second credential, no re-auth.
- **A spend meter you can actually trust.** Live cost per token, a hard session cap, and an auto-fallback that silently switches to a local model instead of running up your bill. Flip Local-only mode and the backend refuses to call any cloud endpoint at all.
- **Full agent loop, with an undo button.** Reads files, writes files, runs shell commands, under the permission level you pick. Every file write is one-click reversible.
- **Marketplace that respects your RAM.** Each open-weights model is labelled "Recommended", "Will run, slower" or "Not enough RAM" based on *your* machine's live free memory — not a static table.

Catalase is alpha software. Expect rough edges, and please report them.

<div align="center">
<img src="docs/media/gifs/demo-autocomplete.gif" width="820" alt="Catalase suggesting code from a model running on the same machine, accepted with Tab" />
</div>

## What it does

| Area | What you get |
|---|---|
| Editor | Monaco-based editor with tabs, a diff viewer, Python diagnostics and hover, an integrated terminal, a file tree and a git panel |
| Inline suggestions | Ghost-text completion from a local model as you type |
| Chat | Streaming answers with clickable `file.py:42` references, `@` file mentions, image attachments and side questions (`/btw`) |
| Agent mode | The model reads files, writes files and runs commands inside your project, under the permission level you choose. Every file write can be undone, and Rewind returns the files and the conversation to an earlier message. Tools from MCP servers you configure are added to its own |
| Models | Local models through Ollama or llama.cpp, cloud models through your own API keys, and subscription plans through the vendor's own CLI. Switch at any time from one dropdown |
| Marketplace | A catalog of open models, each labelled by whether it fits your machine's RAM and VRAM right now |
| Memory | Conversation history per project, `/remember` notes that are fed back into later prompts, and a `CATALASE.md` (or `CLAUDE.md`) at the project root that is read at the start of every turn |
| Git help | Generated commit messages, pull-request descriptions and plain-language diff explanations |
| Cost and privacy | A cost meter, a session budget cap, and a local-only mode enforced by the backend |

A VS Code extension in `apps/vscode-extension` brings the same chat to VS Code.

## Install

Download the official installers from the <a href="https://catalase.dev/download.html" target="_blank" rel="noopener">download page</a>. They and their updates are free for registered users: register with your name and email there. **There is no account to run Catalase; registration is for official downloads and updates.** Building it from source needs no registration at all (see [Build from source](#build-from-source)).

| Platform | File |
|---|---|
| Windows (installer) | `Catalase-<version>-win-x64-setup.exe` |
| Windows (portable, no install) | `Catalase-<version>-win-x64-portable.exe` |
| macOS, Apple silicon (M1 and later) | `Catalase-<version>-mac-arm64.dmg` |
| macOS, Intel | `Catalase-<version>-mac-x64.dmg` |
| Linux (portable, updates itself) | `Catalase-<version>-linux-x64.AppImage` |
| Linux (Debian/Ubuntu) | `Catalase-<version>-linux-x64.deb` |
| Linux (Fedora/RHEL/openSUSE) | `Catalase-<version>-linux-x64.rpm` |

**macOS is new and early.** The release workflow builds a `.dmg` for Apple silicon and one for Intel, each on a matching Mac, and publishes them with the other installers when the macOS build is switched on for a release. If the download page does not list a Mac file for the release you want, [build from source](#build-from-source). The Mac builds are not code-signed or notarized yet, so macOS Gatekeeper blocks the first launch: right-click the app and choose *Open*, or use *Open Anyway* in System Settings > Privacy & Security. They do not update themselves yet; install a newer `.dmg` over the old one.

**The "unknown publisher" warning is expected.** Catalase is not code-signed. On Windows, SmartScreen shows a warning: choose *More info*, then *Run anyway*. On Linux you may see an unverified-source warning. Download only from the [download page](https://catalase.dev/download.html) and compare the file's SHA-256 with the `SHA256SUMS.txt` attached to the matching GitHub release (releases carry the release notes and checksums only; the installers are not attached). If that trade-off does not suit your environment, build from source.

### Installing on Linux

**`.deb` (Debian, Ubuntu and derivatives).** Installing with `apt` pulls in the libraries Catalase needs:

```bash
sudo apt install ./Catalase-<version>-linux-x64.deb
```

The app appears in your application menu as Catalase. To remove it: `sudo apt remove catalase-desktop`.

**`.rpm` (Fedora, RHEL, openSUSE and derivatives).** Installing with `dnf` pulls in the libraries Catalase needs. On Fedora this is the recommended download: it installs unpacked on disk, and starts much faster than the AppImage, which on Fedora with the COSMIC desktop took over a minute to open a window.

```bash
sudo dnf install ./Catalase-<version>-linux-x64.rpm
```

The app appears in your application menu as Catalase. To remove it: `sudo dnf remove catalase-desktop`.

**AppImage (any distro, updates itself).** An AppImage needs FUSE 2 to mount itself. Install it once:

```bash
# Ubuntu 22.04 and Debian 12 or older
sudo apt install libfuse2
# Ubuntu 24.04 and newer, Debian 13
sudo apt install libfuse2t64
```

Other distros call the package `fuse2` or `fuse-libs` (Fedora: `sudo dnf install fuse-libs`; Arch: `sudo pacman -S fuse2`). Then:

```bash
chmod +x Catalase-<version>-linux-x64.AppImage
./Catalase-<version>-linux-x64.AppImage
```

To add it to your menu, use a launcher tool such as AppImageLauncher, or write a `.desktop` file that points at the AppImage. If FUSE is not an option (a container, WSL), run it unpacked: `./Catalase-<version>-linux-x64.AppImage --appimage-extract-and-run`. On Ubuntu 24.04 the app can fail to start because of the kernel's user-namespace restriction; running the AppImage with `--no-sandbox` is the workaround.

Full steps, including updates, are in [docs/INSTALLING.md](docs/INSTALLING.md).

## Minimum system requirements

| Resource | Minimum (CPU-only, 1.5B local model) | Recommended (7B local or cloud-heavy) |
|---|---|---|
| OS | Windows 10/11 (x64), Ubuntu 22.04+ / Debian 12+ / Fedora 38+, macOS 13+ (Apple silicon or Intel) | same |
| CPU | 4 physical cores, AVX2 | 8+ physical cores |
| RAM | **8 GB** free (installs + runs `qwen2.5-coder:1.5b`) | **16 GB+** free for 7B–8B models; 32 GB for 13B+ |
| Disk | **4 GB** for the app + **1–20 GB** per local model | SSD, 50 GB free |
| GPU | None — CPU inference works | Discrete NVIDIA (CUDA) or Apple Silicon (Metal) for 50–200 ms ghost text |
| Network | Online only for the initial Ollama model pull and any cloud/subscription calls | same |

Catalase itself idles at roughly 300–450 MB RSS; the AI backend adds another ~250 MB. The rest of the memory budget is whatever model you load.

## Quickstart

Three steps from a fresh install to your first agent change. Every step shows both the UI path and the slash-command path — use whichever you like.

### 1. Open a folder

**UI:** click **Open Folder** in the left sidebar, or **File → Open Folder…** → pick a project.

The project is indexed so chat can resolve `file.py:42` references to real locations.

### 2. Pick a model

Pull one local model once:

```bash
ollama pull qwen2.5-coder:1.5b
```

<p align="center">
  <img src="docs/media/gifs/demo-model-switch.gif" width="760" alt="The Catalase model picker: one dropdown lists Local (Ollama), Cloud (Subscription), and Cloud (API Key) groups — click any entry to switch instantly" />
</p>

**UI path:** click the model name in the chat bar → the picker opens with three groups (**Local**, **Cloud – Subscription**, **Cloud – API Key**) → click any row. No restart, no config edit.

**Slash-command path:**

```
/model                       → lists every model the picker knows about, grouped
/model qwen                  → switches to the first match (e.g. qwen2.5-coder:1.5b)
/model claude-sonnet-4.6     → switches to Claude Sonnet 4.6
/model glm-4.6               → switches to GLM 4.6 via your Z.ai Coding Plan
```

Set the mode and permission level the same way:

| UI control | Slash command |
|---|---|
| Mode dropdown → **Agent** / **Chat** / **Plan** | *(UI only)* |
| Permission dropdown → **Ask before every change** | *(UI only)* |
| **Reasoning effort** dropdown (where supported) | `/effort low` · `/effort medium` · `/effort high` |

### 3. Run your first agent task

Start with a task that only reads, then writes one new file. The agent's tools are `read_file`, `write_file`, `list_directory` and `run_shell_command`; it has no web access of its own.

```
You      Read the project and write a one-page overview of what each
         top-level folder is for, in OVERVIEW.md.

Catalase planning …
  list_directory  .
  read_file       README.md
  read_file       package.json
  …
  write_file      OVERVIEW.md
  [Accept]  [Reject]

You      (click Accept)
  write_file ok                                [Undo]
```

Then try a code task:

```
You      Add a docstring to parse_args() in cli.py

Catalase Reading cli.py …
  write_file                                   cli.py
  + """Parse command-line arguments."""
  [Accept]  [Reject]
```

Nothing is written until you click **Accept**, and **Undo** restores the file after a write.

### Slash commands you'll actually use

All of these are built in — type `/help` in chat to see the live list for your build.

| Command | What it does |
|---|---|
| `/model [name]` | Switch model, or list every model the picker knows |
| `/effort low\|medium\|high` | Reasoning-effort level for models that support it |
| `/remember <fact>` | Pin a project convention so later turns see it |
| `/btw <question>` | Side question that doesn't enter the main transcript |
| `/clear` (also `/reset`, `/new`) | Fresh conversation, project memory kept |
| `/resume` / `/continue` | Open the Conversations panel to pick a past session |
| `/fork` | Branch the latest message into a new conversation |
| `/rewind` (also `/checkpoint`, `/undo`) | Revert files + conversation to the latest message |
| `/usage` | Session cost breakdown by model |
| `/mcp` | List configured MCP servers and their status |
| `/config` (also `/settings`) | Open Settings |
| `/diff` | Open the Source Control diff view |
| `/help` | Show the above list, including your workspace's custom commands |

**Your own commands.** Put a Markdown file at `.catalase/commands/<name>.md` in your project; `/<name> some text` then sends that file's text to the model, with `$ARGUMENTS` in it replaced by what you typed after the name. `/help` lists them.

## Set up, in about three minutes

### 1. Install Ollama and pull a model

Catalase needs a local model for autocomplete and offline chat. Ollama is the default way to run one. (Chat, but not autocomplete, can also run on [llama.cpp instead](#using-llamacpp-instead-of-ollama).)

**Windows and macOS.** Download the installer from <a href="https://ollama.com/download" target="_blank" rel="noopener">ollama.com/download</a> and run it. Ollama then runs in the background (system tray or menu bar). In a new terminal:

```bash
ollama --version
ollama pull qwen2.5-coder:1.5b
```

**Linux (Debian, Ubuntu, Fedora and other systemd distributions).** Use Ollama's install script:

```bash
# 1. Tools the script needs (Debian/Ubuntu). Fedora: sudo dnf install curl zstd
sudo apt update
sudo apt install -y curl zstd

# 2. Install Ollama. This puts the program in /usr/local/bin, creates an "ollama" user
#    and a systemd service, and starts it now and at every boot
curl -fsSL https://ollama.com/install.sh | sh

# 3. Check that the service is running and answering
systemctl status ollama --no-pager
curl http://localhost:11434          # prints: Ollama is running
ollama --version

# 4. Pull the default model, then confirm it is there
ollama pull qwen2.5-coder:1.5b
ollama list
```

Notes for Linux:

- **No systemd** (a container, WSL without systemd, some minimal installs): run `ollama serve` in a terminal and leave it open. Catalase's **Start Ollama** button runs exactly that for you when Ollama is installed but stopped.
- **Service not running:** `sudo systemctl enable --now ollama` starts it and keeps it across reboots. Read its log with `journalctl -u ollama -e --no-pager`. If the log says the address is already in use, another `ollama serve` is holding port 11434; stop it with `pkill ollama` and start the service again.
- **GPU:** with an NVIDIA card, install the vendor driver first and check that `nvidia-smi` works; Ollama uses the GPU automatically. Without a supported GPU it runs on the CPU, which is fine for the 1.5B default. AMD GPUs need Ollama's ROCm support, which the install script offers when it detects one; see Ollama's Linux documentation for your card.
- **Where models are stored:** the service keeps them in `/usr/share/ollama/.ollama/models`. A copy of `ollama serve` that you start yourself uses `~/.ollama/models`. Catalase's llama.cpp backend reads both folders.
- **Other package sources:** some distributions package Ollama themselves (for example Arch's `ollama` package). The official script above works on any systemd distribution and is the route these steps assume.

`qwen2.5-coder:1.5b` is the default: about 1 GB, and it runs on a laptop without a GPU. For better completions on a bigger machine, open the **Marketplace** and pick a model marked as a good fit for your hardware.

If Catalase finds no Ollama, the first-run banner says "not installed" with a **Download Ollama** button, or "not running" with a **Start Ollama** button. Click **Re-check** after you fix it.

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

## Local inference engines Catalase supports

Catalase can serve local models through either of two inference engines, and detects both automatically:

| Engine | Use case | Pros | Cons |
|---|---|---|---|
| **Ollama** (default) | Easiest setup, broadest model tag library | One-click install, background service, auto-updates, one-line `ollama pull`; GPU detection (CUDA/Metal/ROCm) is automatic | A second long-running process; `~/.ollama/models` is its own format sitting next to any HF caches you already have |
| **llama.cpp** (via `llama-cpp-python`) | Lean installs, bare-metal control, direct `.gguf` files | **Preferred when**: you already have `.gguf` files in `~/.cache/huggingface/hub`, want zero extra daemons, need a custom build (Vulkan, HIP, specific CUDA arch), want the newest llama.cpp quant formats (Q6_K_XL, IQ4_XS) the moment they land, or run on a machine where you can't install a system service (locked-down corporate laptop, air-gapped box). Lower idle memory, no background service, reads your existing HF cache with no copying. | One-time pip install; no inline autocomplete (chat + agent only); tool-calling depends on the model following the format |
| **Not supported today** | — | — | LM Studio (uses its own OpenAI-compatible server — can be reached via a custom `OPENAI_API_BASE`, but there's no first-class row), vLLM, TGI, mlx-lm, koboldcpp |

**Why llama.cpp is often the better pick** once you're past day one:
1. **Zero daemons.** No `ollama serve` in the background eating RAM between prompts.
2. **Your existing model cache just works.** `.gguf` files in Hugging Face's cache, llama.cpp's own cache, or Ollama's folder are all picked up — no re-download, no symlinks.
3. **Bleeding-edge quants.** Ollama ships new quantisation support on its own cadence; `pip install -U llama-cpp-python` is always current with upstream llama.cpp.
4. **Portable interpreter you control.** On an air-gapped or policy-locked machine you can ship a venv, `whl` and `.gguf` files and run offline.
5. **Custom hardware builds.** Vulkan, ROCm (AMD), Intel oneAPI or a specific `CMAKE_ARGS` combo: build once, point Catalase at that Python, done.

**Pick Ollama** if you want a one-click install, `ollama pull <any-tag-from-the-library>`, and don't want to touch Python. It's also the only engine that powers inline ghost-text autocomplete today.

## Using llama.cpp instead of Ollama

Ollama is the default. If you would rather not install it, Catalase can run local models through <a href="https://github.com/ggml-org/llama.cpp" target="_blank" rel="noopener">llama.cpp</a> instead, using the `llama-cpp-python` package. It reads the `.gguf` files directly. Nothing else needs to be running.

The installer ships without llama.cpp (it keeps the download small), so there is a one-time setup. You need a Python 3 on your machine (llama-cpp-python supports 3.8 and newer). The newer your Python, the more likely pip has no prebuilt package for it yet and compiles one, which needs a compiler (see below); 3.12 is the safest choice.

**1. Install the `llama-cpp-python` wheel.** Either click **Settings > Local inference backend > Install llama-cpp-python** (it uses the interpreter in the box above it), or install it yourself so you can see any errors:

```powershell
# Windows (PowerShell or Command Prompt)
python -m pip install llama-cpp-python
```

```bash
# Linux other than Debian/Ubuntu (Fedora, Arch, ...)
python3 -m pip install llama-cpp-python
```

On **Ubuntu and Debian** do not install into the system Python and do not rely on the one-click button with `/usr/bin/python3`; use a virtual environment as described in [Ubuntu and Debian](#ubuntu-and-debian-one-click-install-fails-or-pip-refuses) below.

```bash
# macOS on Apple Silicon (M1 to M4). Use an arm64 Python, not an Intel/Rosetta one.
python3 -m pip install llama-cpp-python
# To force the GPU (Metal) build instead of whatever pip picks:
CMAKE_ARGS="-DGGML_METAL=on" python3 -m pip install --no-cache-dir llama-cpp-python
```

If pip finds no prebuilt wheel for your Python version it compiles llama.cpp from source, which needs a C/C++ compiler and CMake (Visual Studio Build Tools on Windows, `build-essential cmake` on Linux, Xcode command line tools on macOS). That can take several minutes. A prebuilt CPU wheel is faster to get if one exists:

```bash
python -m pip install llama-cpp-python --only-binary=:all: --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu
```

**2. Tell Catalase which Python has it.** Open **Settings > Local inference backend**, paste the full path to that Python program into **External Python interpreter**, and click **Save & Verify**. It runs the interpreter and checks that `import llama_cpp` works; "Configured and working" in green means it passed.

Find the path with:

```powershell
# Windows
where python
# or ask Python itself
python -c "import sys; print(sys.executable)"
```

```bash
# Linux and macOS
which python3
python3 -c "import sys; print(sys.executable)"
```

Typical paths: `C:\Users\<you>\AppData\Local\Programs\Python\Python312\python.exe` (Windows), `/home/<you>/.catalase-llama/bin/python` (Linux, a virtual environment you created; see [Ubuntu and Debian](#ubuntu-and-debian-one-click-install-fails-or-pip-refuses). The system `/usr/bin/python3` only works if `llama-cpp-python` is already installed in it), `/opt/homebrew/bin/python3` (macOS, Homebrew). It must be the **program** (`python.exe`, `python3`), not a folder. If you paste the `Location:` line from `pip show llama-cpp-python` (a `site-packages` folder), Catalase finds the owning interpreter for you. A virtual environment works: point at its `python.exe` or `bin/python`.

**3. Choose the backend.** In the same panel, **Backend for local models** has three options:

| Choice | Behavior |
|---|---|
| **Auto** (default) | Uses Ollama whenever it is running. If it is not, uses llama.cpp. |
| **Ollama** | Always Ollama. |
| **llama.cpp** | Always llama.cpp. Use this if you have no Ollama at all. |

**4. Get a model.** Catalase lists every `.gguf` it finds in these places, so models you already have work with no copying:

- the Hugging Face cache: `~/.cache/huggingface/hub` (Windows: `C:\Users\<you>\.cache\huggingface\hub`), or `HF_HOME` / `HF_HUB_CACHE` if you set them. Anything downloaded with `llama-server -hf`, `huggingface-cli` or other llama.cpp apps lands here. They appear as `hf.co/<org>/<repo>:<quant>`.
- llama.cpp's own cache (`LLAMA_CACHE`, `%LOCALAPPDATA%\llama.cpp`, `~/.cache/llama.cpp`, `~/Library/Caches/llama.cpp`)
- Ollama's models folder, if you ever used it (`~/.ollama/models`, `OLLAMA_MODELS`, or on Linux the service's `/usr/share/ollama/.ollama/models`)
- `~/.catalase/ollama-models`, where Catalase puts models it downloads itself

With no models at all, click **Install** on the first-run banner or in the **Marketplace**. With llama.cpp selected (or Auto with Ollama not running), Catalase downloads the file directly from the Ollama model library. No Ollama is needed. Downloads resume if interrupted and are checked against their checksum. Embedding models, vision projector files (`mmproj`) and draft models are not listed as chat models.

With llama.cpp, Chat mode and Agent mode both work. Agent mode gives the model the tool list in its prompt and reads the tool calls out of its reply, so it depends on the model following that format. Instruction-tuned coder models such as Qwen2.5-Coder and Qwen3 do; small or chat-only models may answer in text instead of calling tools. Agent tasks use an 8,192-token context window, so very long tasks can run out (start a new conversation). Inline autocomplete (ghost text) still needs Ollama.

### Troubleshooting llama.cpp

Work through these in order. Each step tells you which layer is broken: the Python, the package, the model file, or Catalase.

**Where the logs are.** Catalase writes the backend log to `ai-backend.log` in its logs folder: `%APPDATA%\Catalase\logs` (Windows), `~/.config/Catalase/logs` (Linux), `~/Library/Application Support/Catalase/logs` (macOS). Running from source (`npm run dev`) may use `catalase-desktop` in place of `Catalase`. The backend settings live in `~/.catalase/llamacpp_config.json`.

| Symptom | Likely cause and fix |
|---|---|
| "Could not run '...': Access is denied" | The box has a folder, not the Python program. Enter the full path to `python.exe` (see step 2). |
| "No file found at ..." | The path is wrong or the Python was uninstalled. Re-run `where python` / `which python3`. |
| On Ubuntu/Debian the Install button fails or says "enter or pick an interpreter path" | Use a venv; see [Ubuntu and Debian](#ubuntu-and-debian-one-click-install-fails-or-pip-refuses). |
| Verify says llama_cpp is not importable | The package is installed in a different Python than the one you entered. Use the commands below to check. |
| pip fails with a compiler or CMake error | No prebuilt wheel for your Python. Install the compiler tools, or install Python 3.12 and use that interpreter. |
| llama.cpp selected but "no models yet" | No `.gguf` was found in the folders listed in step 4. Run the model listing check below. |
| Chat prints an error starting `[catalase]` | The message names the cause: not set up, model missing, or not enough free RAM for that model. Pick a smaller one. |
| Works for a while, then slows to a crawl | The model is larger than free RAM and the OS is swapping. Use a smaller model or a smaller quantization (Q4_K_M). |

**Windows (PowerShell or Command Prompt).** Run these in a normal terminal:

```powershell
# 1. Which Python are you using, and is it 64-bit?
where python
python -c "import sys, struct; print(sys.executable, sys.version.split()[0], struct.calcsize('P')*8, 'bit')"

# 2. Is the package in THAT Python? (use the exact path you pasted into Catalase)
& "C:\Users\<you>\AppData\Local\Programs\Python\Python312\python.exe" -c "import llama_cpp; print(llama_cpp.__version__)"
& "C:\Users\<you>\AppData\Local\Programs\Python\Python312\python.exe" -m pip show llama-cpp-python

# 3. Load a real model end to end (replace the path with one of your .gguf files)
& "C:\Users\<you>\AppData\Local\Programs\Python\Python312\python.exe" -c "from llama_cpp import Llama; m=Llama(model_path=r'C:\path\to\model.gguf', n_ctx=2048, verbose=True); print(m('Hello', max_tokens=16)['choices'][0]['text'])"

# 4. Are your models where Catalase looks?
dir "$env:USERPROFILE\.cache\huggingface\hub" 
Get-ChildItem "$env:USERPROFILE\.cache\huggingface\hub" -Recurse -Filter *.gguf | Select-Object FullName, Length

# 5. Backend log (last 50 lines)
Get-Content "$env:APPDATA\Catalase\logs\ai-backend.log" -Tail 50
```

If step 2 fails with `ImportError: DLL load failed`, install the [Microsoft Visual C++ Redistributable](https://aka.ms/vs/17/release/vc_redist.x64.exe) and retry. If step 1 shows 32 bit, install the 64-bit Python.

**Linux (bash).**

```bash
# 1. Which Python, and which version?
which python3
python3 -c "import sys; print(sys.executable, sys.version.split()[0])"

# 2. Is the package in THAT Python?
/path/to/python3 -c "import llama_cpp; print(llama_cpp.__version__)"
/path/to/python3 -m pip show llama-cpp-python

# 3. Load a real model end to end
/path/to/python3 -c "from llama_cpp import Llama; m=Llama(model_path='/path/to/model.gguf', n_ctx=2048, verbose=True); print(m('Hello', max_tokens=16)['choices'][0]['text'])"

# 4. Are your models where Catalase looks?
find ~/.cache/huggingface/hub ~/.cache/llama.cpp ~/.catalase/ollama-models -name '*.gguf' -size +50M 2>/dev/null

# 5. Free memory, and the backend log
free -h
tail -n 50 ~/.config/Catalase/logs/ai-backend.log
```

Build failures on Debian/Ubuntu: `sudo apt install build-essential cmake python3-dev`. `externally-managed-environment` means use a venv (see the Ubuntu and Debian section above) and enter the venv's `bin/python` in Catalase. `GLIBC` or `libstdc++` errors at import mean the wheel was built for a newer system; build from source with `pip install --no-binary llama-cpp-python llama-cpp-python`.

**macOS on Apple Silicon (Terminal).**

```bash
# 1. Is this Python native arm64? It must print "arm64", not "x86_64".
which python3
python3 -c "import platform, sys; print(platform.machine(), sys.version.split()[0])"
uname -m          # arm64 on Apple Silicon; if python3 says x86_64 it is running under Rosetta

# 2. Is the package in THAT Python, and is Metal on?
/path/to/python3 -c "import llama_cpp; print(llama_cpp.__version__, llama_cpp.llama_supports_gpu_offload())"
/path/to/python3 -m pip show llama-cpp-python

# 3. Load a real model end to end (look for "ggml_metal_init" in the output)
/path/to/python3 -c "from llama_cpp import Llama; m=Llama(model_path='/path/to/model.gguf', n_ctx=2048, n_gpu_layers=-1, verbose=True); print(m('Hello', max_tokens=16)['choices'][0]['text'])"

# 4. Are your models where Catalase looks?
find ~/.cache/huggingface/hub ~/Library/Caches/llama.cpp ~/.catalase/ollama-models -name '*.gguf' -size +50M 2>/dev/null

# 5. Memory pressure, and the backend log
vm_stat | head -5
tail -n 50 "$HOME/Library/Application Support/Catalase/logs/ai-backend.log"
```

If step 1 says `x86_64`, install an arm64 Python (Homebrew at `/opt/homebrew/bin/python3`, or python.org's "universal2" installer) and reinstall the package there; an Intel Python builds an Intel wheel with no Metal. If the compile fails, run `xcode-select --install` first. If step 2 prints `False` for GPU offload, reinstall with `CMAKE_ARGS="-DGGML_METAL=on" pip install --no-cache-dir --force-reinstall llama-cpp-python`. If step 3 works but Catalase does not, the model is probably too big for free unified memory: close other apps or pick a smaller quantization.

**If step 3 works in a terminal but not in Catalase**, the problem is the path or the selection, not llama.cpp. Re-check the exact interpreter path in Settings, confirm the backend choice is not set to **Ollama**, and look at the last lines of `ai-backend.log`.

#### Ubuntu and Debian: one-click install fails, or pip refuses

On a stock Ubuntu or Debian desktop, **Settings > Local inference backend > Install llama-cpp-python** fails for these reasons, and the fix is the same: use your own virtual environment.

| What you see | Why |
|---|---|
| "enter or pick an interpreter path above first" | The button installs into the interpreter in the **External Python interpreter** box and does nothing until that box is filled. "Detected on PATH: /usr/bin/python3" is only a suggestion; it is never applied for you. |
| `error: externally-managed-environment` (in the install output or a terminal) | The system Python is marked as managed by `apt` (PEP 668), so pip refuses to install into it. The button runs `pip` against whatever interpreter you gave it, so `/usr/bin/python3` fails. Do not work around it with `sudo pip` or `--break-system-packages`; that can break system tools. |
| `No module named venv` or `ensurepip is not available` | `python3-venv` is not installed on a fresh system. |
| A long build, then `cmake`, `gcc` or `Python.h` errors | pip found no prebuilt wheel for your Python version (common when a new Ubuntu release ships a newer Python than the package has wheels for) and is compiling llama.cpp from source, which needs a compiler. |

Fix, in a terminal:

```bash
# 1. Tools: venv support, pip, and a compiler in case there is no prebuilt wheel
sudo apt update
sudo apt install -y python3-venv python3-pip python3-dev build-essential cmake

# 2. A private environment for llama.cpp
python3 -m venv ~/.catalase-llama
~/.catalase-llama/bin/python -m pip install --upgrade pip

# 3. Install the package there. Run it in a terminal the first time so you can see any build error
~/.catalase-llama/bin/python -m pip install llama-cpp-python

# 4. Print the full path to give Catalase (the box does not expand "~")
echo ~/.catalase-llama/bin/python

# 5. Check it
~/.catalase-llama/bin/python -c "import llama_cpp; print(llama_cpp.__version__)"
```

Then open **Settings > Local inference backend**, paste the path from step 4 (for example `/home/<you>/.catalase-llama/bin/python`) into **External Python interpreter**, and click **Save & Verify**. The status line should read "verified — llama.cpp is now usable via this interpreter", and the panel then shows "Configured and working" in green.

`python3 -m venv ~/.catalase-llama` creates the folder itself, so there is no need to `mkdir` or `cd` first. Use the same folder name (note the leading dot) in the `venv` command, the `pip` command and the path you paste into Catalase; a mismatch such as `~/catalase-llama` for one and `~/.catalase-llama` for another gives "No such file or directory" for `bin/pip`.

Once that venv path is in the box, the **Install llama-cpp-python** button also works: pip is allowed to install inside a venv. It installs, verifies and saves the path in one step ("installed and verified — llama.cpp is now usable via this interpreter"). The install can take several minutes if it has to compile. If it ends in an error, run step 3 in a terminal to see the full build output. Updating later is `~/.catalase-llama/bin/python -m pip install --upgrade llama-cpp-python`.

## Using a cloud model

<div align="center">
<img src="docs/media/gifs/demo-model-switch.gif" width="820" alt="The model picker showing local Ollama models and cloud subscription plans in one grouped list" />
</div>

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

Settings → **API Keys & Accounts**. Anthropic, OpenAI, Google, Zhipu, Groq, xAI and OpenRouter are supported, and each can hold several named accounts. **Test** checks the key against the real API before you rely on it.

Keys are encrypted at rest with your operating system's keychain and never written to a config file.

Z.ai Coding Plan keys are served from a different host than pay-as-you-go keys, so they have their own row in Settings. A key saved in the wrong row reports "no balance" even though it is valid.

## Keeping control of spend

- **Cost meter:** always visible, updated after every response, with a per-model breakdown from `/usage`. It prices what the model writes (output tokens), so treat it as a floor on real spend, and Agent mode is not metered yet. Rates are kept in [`packages/ai-backend/data/pricing.json`](packages/ai-backend/data/pricing.json); a weekly job checks them against published prices and opens a pull request for review.
- **Session cap:** Settings → Budget. You get a warning at 80%; at 100% Catalase switches to a local model.
- **Local-only mode:** Settings → Privacy. Forces every chat request to a local model. It is enforced by the backend, not only the interface.

## Agent mode

<div align="center">
<img src="docs/media/gifs/demo-agent-mode.gif" width="820" alt="Agent mode proposing a plan, then writing a file after the user clicks Accept" />
</div>

Agent mode lets the model read files, write files and run commands in the open project. Pick **Agent** from the mode dropdown (**Chat** only answers and never touches your files; **Plan** writes a plan first), then choose how much it may do without asking:

| Setting | Behaviour |
|---|---|
| **Ask before every change** | Every action needs your approval |
| **Ask only for risky changes** | Low-risk actions run; risky ones still ask |
| **Don't ask — make changes right away** | Everything runs immediately |
| **Plan** (mode) | The model proposes a plan; nothing runs until you click **Execute plan** |

You can change the mode while a task is running, and undo any file write with one action. **Rewind** (hover a message, or `/rewind`) puts back every file the agent wrote after that message and trims the conversation to match; it does not reverse shell commands. Put your project's conventions, build and test commands in `CATALASE.md` at the project root and the agent sees them on every turn. MCP servers listed in `.catalase/mcp_servers.json` add their tools to the agent's (see [example 02](examples/02-mcp-setup/)).

## Examples

The [`examples/`](examples/) folder has hands-on walkthroughs, each with the exact prompt to paste and a short demo. The first three are short, runnable starters; the rest are step-by-step guides written for a first-time reader.

| # | Walkthrough |
|---|---|
| 01 | [Fix a bug](examples/01-fix-a-bug/) — a seeded bug and a test suite, for a real edit-run-verify loop |
| 02 | [MCP setup](examples/02-mcp-setup/) — connect a local MCP server and see its tools in the agent |
| 03 | [Named accounts](examples/03-named-accounts/) — keep Work and Personal accounts for one provider |
| 04 | [Understand a new codebase offline](examples/04-local-chat/) — Chat mode on a local model |
| 05 | [Explain a confusing file with Claude](examples/05-code-explain/) — use a subscription you already pay for |
| 06 | [Refactor under a $1 cap](examples/06-budget-aware-agent/) — a session budget that switches to local |
| 07 | [Add a feature via Plan mode](examples/07-plan-then-execute/) — review a plan before anything runs |
| 08 | [Build a web service with the agent](examples/08-ai-agent-codebase/) — a full read/write/run loop |
| 09 | [Review private code in local-only mode](examples/09-own-your-data/) — chat requests stay on your machine |
| 10 | [Plan on the cloud, build on local](examples/10-multi-model-workflow/) — mix models on one job |
| 11 | [Automate a GTA 6 clip pipeline](examples/11-gta6-clipping-setup/) — a local vision model, no API key |
| 12 | [Give the agent a custom DB tool](examples/12-mcp-server/) — an MCP server it can query |
| 13 | [Ask about code in VS Code](examples/13-vscode-extension/) — the extension's chat and Explain Selection |

## When something doesn't work

| Symptom | What to check |
|---|---|
| No suggestions | Is Ollama running (`curl localhost:11434/api/tags`)? Is the model pulled (`ollama list`)? Suggestions fail silently by design, because they fire on every typing pause |
| `ollama: command not found`, or the banner says "not installed" | Ollama is not installed or not on your PATH. Install it as in [Install Ollama and pull a model](#1-install-ollama-and-pull-a-model), open a new terminal, and click **Re-check** in Catalase |
| The banner says "not running" (Linux) | `systemctl status ollama`; start it with `sudo systemctl enable --now ollama`, or run `ollama serve`. Read the log with `journalctl -u ollama -e --no-pager` |
| "Model not found" | `ollama pull <name>`, or install it from the Marketplace |
| llama.cpp setup, interpreter or model problems | See [Troubleshooting llama.cpp](#troubleshooting-llamacpp) |
| A model shows "Not recommended" | Your machine's total RAM is below the model's minimum. "Will run, slower" means it fits but memory is tight right now; closing other apps helps |
| Chat says the backend is unreachable | The AI backend did not start. Restart Catalase; if it persists, launch it from a terminal to see its output |
| A key tests as invalid but you are sure it is right | On a coding plan, check you saved it in the coding-plan row |

## Known limits

Catalase is alpha software. The most important gaps are below; the full list, with workarounds, is at [catalase.dev/limits.html](https://catalase.dev/limits.html).

| Limit | Why / status |
|---|---|
| macOS builds are new | Apple silicon and Intel `.dmg` files are built by the release workflow, not code-signed or notarized, and do not update themselves. They are not on every release; build from source if one is missing. |
| Unsigned installer | Alpha builds are not code-signed, so SmartScreen (Windows) and Gatekeeper (macOS) warn on first run. Verify the SHA-256 first. |
| `.deb` and `.rpm` cannot self-update | The Windows installer and AppImage can. Reinstall a newer package, or use the AppImage. |
| Python-only code intelligence, no debugger | Diagnostics and go-to-definition use pyright. Other languages get highlighting and AI suggestions only. |
| Git is push-only | No pull, fetch, merge, stash or conflict UI. |
| Create PR needs GitHub and `gh` | GitHub only (via the GitHub CLI). Pre-push checks are tested; PR creation was not run against a live repo. |
| llama.cpp needs a one-time setup | The installer does not bundle it. Install `llama-cpp-python` and point Settings at that Python (see [Using llama.cpp instead of Ollama](#using-llamacpp-instead-of-ollama)). Chat and Agent mode use it (Agent tool calling is prompt-based, so model quality matters); inline autocomplete still needs Ollama. |
| Some cloud paths unverified | Paid API-key calls, budget-cap behavior at real spend, subscription CLIs and local-only mode are not verified end to end. The cost meter counts output tokens only and skips Agent mode, so it can read lower than your bill. |
| Some actions cannot be cancelled | Ollama pull, CLI install, Test Key and MCP connect. |
| Approval modes and Undo not verified end to end | Start a session branch before a large task so changes are easy to discard. |
| MCP is configured by file only | Edit `.catalase/mcp_servers.json`; there is no management screen. Only stdio servers work. Two same-named tools on one server break. |
| Agent features not present | No multi-agent runs, per-task worktrees, skills, hooks, plugins, headless mode or SDK, or web search tool. The agent has four tools (read, write, list, shell) plus any from your MCP servers. |
| Conversation gaps | Rewind restores files the agent wrote, not the effects of shell commands. The permission mode is not remembered after a restart. No permanent delete, context compaction or session export. |
| No automatic backend restart | After a crash, restart Catalase (files and conversations are kept). Status may read Connected after a dropped stream. |


## Build from source

Catalase has two parts: an Electron desktop app and a Python AI backend that the app talks to over a local WebSocket.

```bash
# AI backend (Python 3.12+), inside a virtual environment
cd packages/ai-backend
python3 -m venv .venv             # Windows: python -m venv .venv
source .venv/bin/activate         # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python main.py                    # serves ws://localhost:7432

# Desktop app (Node.js 24+), in a second terminal
cd apps/desktop
npm install
npm run dev
```

On Windows, keep the repository on a path with no spaces. [CONTRIBUTING.md](CONTRIBUTING.md) covers the repository layout, running the tests and building installers.

## Project

- <a href="https://catalase.dev" target="_blank" rel="noopener">catalase.dev</a>: the website, with the user guide, downloads and the full list of known limits.
- [ROADMAP.md](ROADMAP.md): what has shipped, what is being built, and what comes next.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to build, test and contribute.
- [docs/RELEASING.md](docs/RELEASING.md): how a release is built, tested, gated and published, including the macOS builds and the Playwright end-to-end suite in [`release/e2e`](release/e2e).
- [release/](release): the release scripts, per-version release notes and the versioning rules.
- [scripts/pricing/](scripts/pricing): how the cost-meter price table is refreshed, and how to add a model.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [TRADEMARKS.md](TRADEMARKS.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
