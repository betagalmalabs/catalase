# Changelog

Newest first. Each entry lists only what the project's release notes credit to that version. Catalase is
pre-1.0 and in alpha, so some entries are bug fixes rather than features. Version rules are in
[release/VERSIONING.md](release/VERSIONING.md); known gaps are on [catalase.dev/limits.html](https://catalase.dev/limits.html).

## 1.0.0-alpha.8 (2026-12-07)

Current release. Supersedes 1.0.0-alpha.7. Windows installer; Linux AppImage, `.deb` and `.rpm`.

### Fixed in 1.0.0-alpha.8

- **Claude Code (Pro/Max) ended a turn with `[UNKNOWN_ERROR]` after reading a large file.** The CLI sends a tool
  result as one line of output, and Catalase could read a line of at most 64 KiB, so a bigger one raised an
  error that surfaced as "Something went wrong talking to 'claude-code-cli:sonnet'". It now reads lines of up to
  10 MiB; a line beyond that is skipped with a note instead of ending the turn. Both plain chat and agent turns
  are fixed, on every Claude Code model.

### Changed in 1.0.0-alpha.8

- **A too-large output line has its own error.** It is reported as `CLI_OUTPUT_TOO_LARGE`, with a hint to ask for a
  smaller file or range, instead of `UNKNOWN_ERROR`.
- **The Linux AppImage follows the file-name rule.** It is `Catalase-<version>-linux-x64.AppImage`; the builder's
  default had used `x86_64`. The release workflow checks names before building and before publishing.
- **Hardened release pipeline.** Builds are staged in a separate bucket and published to the gate only after
  every file matches the checksum its build recorded; build actions are pinned to exact versions; packaging
  changes get a dry run in a pull request. An optional macOS build (Apple silicon and Intel) is in the workflow
  and off until it has been tried.
- **Repository.** Demo GIFs, documents and screenshots no longer contain personal paths, and a pre-commit and CI
  check keeps them out.

## 1.0.0-alpha.7 (2026-12-02)

Supersedes 1.0.0-alpha.6. Windows installer; Linux AppImage, `.deb` and `.rpm`.

### Fixed in 1.0.0-alpha.7

- **Image attachments did not work in Agent or Plan mode.** The attach button was disabled and the agent
  request carried no images. Images now reach cloud vision models and Claude Code (Pro/Max) in every mode;
  local models and the other coding-plan CLIs report that they cannot accept images, as in Chat mode.

### Changed in 1.0.0-alpha.7

- **One file-name rule for every OS.** Release files are now `Catalase-<version>-<os>-<arch>[-setup|-portable].<ext>`,
  for example `Catalase-1.0.0-alpha.7-win-x64-setup.exe` and `Catalase-1.0.0-alpha.7-linux-x64.deb`. The Windows
  installer was `Catalase-Setup-<version>.exe`, and the `.deb`/`.rpm` used `amd64`/`x86_64`. The first update from
  alpha.6 downloads the full installer instead of a delta, because the old and new file names differ.

## 1.0.0-alpha.6 (2026-11-27)

Supersedes 1.0.0-alpha.5 and every earlier alpha. Windows installer; Linux AppImage, `.deb` and `.rpm`.
It includes everything from 1.0.0-alpha.1 (2026-11-20) through 1.0.0-alpha.5, listed below.

### Fixed in 1.0.0-alpha.6

- **The full Cloud (API Key) model list never appeared in the picker.** The backend served
  all 30 models, but the renderer's `fetchModelCatalog()` returned the response wrapper instead
  of its `.json` body, so the picker kept the five-entry starter list on every build. It now
  unwraps the body like the other fetchers, and the whole catalogue, including the Claude
  family, shows in the picker and the `/model` list.
- **The picker's row icons are explained.** A legend line ("needs an API key in Settings",
  "needs separate credits") appears at the bottom of the picker whenever a locked or
  credits-gated row is shown. The icons had no visible meaning before.
- A new sweep check (T18) asserts that the chat picker's Cloud group fills beyond the starter
  rows, and T17 no longer fails on OpenRouter's auto-router, which legitimately has no context window.

### Local models and model selection

- **Ollama missing, stopped or empty no longer dead-ends the app.** A new
  `GET /ollama/status` reports `not_installed`, `not_running`, `no_models` or
  `ready`. The first-run wizard and a dismissible banner now offer the matching
  fix: download Ollama, start it, or install one hardware-appropriate model
  right there (with progress), or switch to a cloud API key.
- **Oversized or failing model downloads now explain themselves.** Pulls are
  preflighted for free disk and RAM before any download starts, a pull with no
  progress for 2 minutes is stopped and reported, and Ollama errors (out of
  memory, disk full, unknown model, daemon down or crashed) are translated into
  plain advice in both the Marketplace/wizard and chat. A RAM-only refusal can
  be overridden with `force=true`; a full disk cannot.
- **llama.cpp can now run local models when Ollama is not running.** Settings >
  Local inference backend has a new Auto / Ollama / llama.cpp choice. llama.cpp
  runs the GGUF files Ollama has already downloaded (read straight from its
  models folder, no daemon needed) using each model's own chat template. Auto
  uses Ollama whenever it is running and falls back to llama.cpp only when it
  is not and llama.cpp is set up; Ollama stays the default path. The model
  picker and the first-run status reflect it. Inline completion still needs
  Ollama.
- **llama.cpp works without Ollama installed.** With llama.cpp set up and no
  Ollama, Marketplace Install and the first-run banner download the model's
  GGUF straight from the Ollama model registry into `~/.catalase/ollama-models`
  (resumable, sha256-verified, same RAM/disk checks). Only Ollama-library
  models work this way. Catalase never writes to or deletes from Ollama's own
  models folder.
- **llama.cpp finds models downloaded by other tools.** GGUFs in the Hugging Face
  cache (`~/.cache/huggingface/hub`, `HF_HOME`) and llama.cpp's own cache
  (`LLAMA_CACHE`) are listed as `hf.co/<org>/<repo>:<quant>` and run directly.
  Vision projector files are skipped and split models count once.
- **Hugging Face model names (`hf.co/...:quant`) are treated as local models.** They
  contain slashes and were being sent to a cloud provider, which failed with a
  generic error. Plan mode's plan now runs on llama.cpp too; agent tasks that
  need tool calling now run on llama.cpp too: the tools are described in the
  prompt and calls are read from the model's reply (best with Qwen-style coder
  models). Agent turns use an 8,192-token context.
- **llama.cpp worker can no longer freeze a chat.** Its error output was never read, so
  a model that logged heavily filled the OS pipe and deadlocked the worker. It is now
  drained, replies have timeouts (a stuck worker is stopped with a clear message), and
  long replies are read whole. Verifying an interpreter that exits instantly no longer
  fails with a raw "Connection lost".
- **OpenRouter model selection fixed.** The fetched catalog was truncated to the
  first 100 of 300+ models and its rows vanished whenever a key or account was
  saved. The full catalog is now listed (alphabetical, searchable), rows survive
  refreshes, and any model id can be added by hand from the picker, for
  OpenRouter, Anthropic, OpenAI, Google (Gemini) or Z.ai / GLM.
- **Marketplace blocks models that cannot fit in RAM.** Install is disabled
  ("Not enough RAM") when the machine's total RAM is below the model's minimum,
  and the backend refuses the install even if asked to force it.


### Changed
- Version reset to the 1.0.0 line at 1.0.0-alpha.1; this release is 1.0.0-alpha.6 (display label 1.0.0-Alpha.6). The `.deb` now ships the AI backend and a full set of icon sizes.
- Settings now opens with only "Stay updated" and "About" expanded and the other sections collapsed. Sections you open or close are remembered.

### Fixed (found testing on Ubuntu 26.04)

- **Known issue: slow AppImage start-up on Fedora 45 / COSMIC.** Window creation
  took about 85 s because Electron's files are read through the AppImage's FUSE
  mount; the same build run from an extracted copy was fine. The workaround is in
  `docs/INSTALLING.md`. Linux releases now also include a native `.rpm` (Fedora, RHEL,
  openSUSE), which installs unpacked on disk and avoids the problem; the AppImage stays
  for every other distro. An AppImage built with the newer runtime can be tried with
  `CATALASE_APPIMAGE_TOOLSET=1.0.3` (off by default; the toolset is beta).
- **Linux builds ship Electron 45.5.0** (Windows stays on 45.0.0). The 45.x patch
  releases include Linux and Wayland fixes, such as a crash creating a window on
  Wayland when GTK cannot initialise. The version is set in
  `apps/desktop/electron-builder.config.js` (`LINUX_ELECTRON_VERSION`), because one
  lockfile can hold only one Electron.
- **No more Electron deprecation warning for `safeStorage`.** API keys and the
  update token are now encrypted and decrypted with the async `safeStorage`
  methods (the sync ones are deprecated and will be removed). Existing key files
  still read. Key saves now run one at a time so two quick saves cannot drop
  each other's change.
- **No more `could not chmod bundled binary: EPERM` on launch.** The `.deb`
  installs the backend root-owned and already executable, so Catalase only calls
  `chmod` when the file is not executable, and says what to do if that fails.
- **A busy backend is no longer restarted as if it were hung.** If `/health`
  stops answering but the backend (on Linux, including its child process) is
  still using CPU, Catalase waits instead of killing it and losing the request
  in flight; a backend that is silent and idle is still restarted after about a
  minute, and one that is silent but spinning after about five. The restart log
  line now says why the probe failed and includes the end of the backend's log.
- **Restarting or quitting a stuck backend now ends its child process too.** The
  Linux backend is a launcher plus a server process; only the launcher was
  killed, leaving the server running.
- **Catalase can no longer stay alive after you close it.** Quit now has a time
  limit on shutdown work and forces the process out if it is still running a few
  seconds after quitting, logging which resources were still open.
- **Clearer message when the bundled backend cannot be made executable on a read-only AppImage.** It now says the AppImage must be rebuilt instead of suggesting `sudo chmod`.
- **Start-up timing is logged** (`[startup] ... at N ms` for each stage, `[ai-backend] port check took N ms`, `[ai-backend] spawned N ms after app start`, and a note when the main process is unresponsive for over 2 s in the first 3 minutes), so a slow launch shows where the time went.

## 0.0.6-alpha.2 (2026-11-14)

Supersedes 0.0.1 through 0.0.6-alpha. Windows installer; Linux AppImage and `.deb`.

### Added
- **Release channels.** Updates follow the channel the build came from (alpha, beta or stable).
  Settings > About > Release channel overrides it. Downgrades are never installed.
- **Strict versioning.** `MAJOR.MINOR.PATCH[-CHANNEL.N][+BUILD]`, checked by `check-version-sync.js`.
  Every rebuild bumps the counter; a same-version rebuild was previously invisible to the updater.
- **Help > Documentation** opens the user guide in your browser.

### Fixed
- A plan button could be disabled by an unrelated chat turn or error before it had been used.
- A plan button could stay stuck at "Executing plan..." after a successful run.

## 0.0.6-alpha (2026-11-13)

Superseded by 0.0.6-alpha.2. Consolidates 0.0.5-alpha.1 into a tested build.

### Fixed
- **"Execute plan" did nothing** when the backend connection was closed, no folder was open, or the plan
  card had been rebuilt from restored history. It now says why it cannot run and re-arms after four
  seconds. A finished turn retires leftover plan buttons, so a plan cannot run twice.
- **Crash when a turn ended on an unhandled error.** The renderer assumed a cost value that was absent,
  leaving the interface on a spinner after the turn had finished.
- **Stale backend version string** (`BACKEND_VERSION`, `0.0.2-alpha`) caused a warning and an unnecessary
  backend restart on every packaged launch. Versions are now kept in sync across the desktop app, the AI
  backend and the documentation.

## 0.0.5-alpha.1

Superseded. Its changes ship unchanged in 0.0.6-alpha.2.

### Changed
- **Context injection.** Pressing Enter while a turn is running injects your message into that turn as
  context, instead of separate Inject or Queue buttons.
- **Stop button** cancels the current turn rather than closing the underlying connection.
- **Work profile routing.** Coding-plan entries carry per-profile metadata, so a Work profile routes to the
  Work sandbox rather than the default one.
- **Claude Code CLI account management.** Inline sign-in, with a tombstone written when a profile is locked.

### Fixed
- Agent turns no longer crash on Windows when a path exceeds the 260-character limit.
- A Marketplace install is only treated as successful when the install stream reports success.

## 0.0.1 to 0.0.5-alpha

Superseded builds, not published for download. Notes recorded for this range:

- In-app sign-in replaced a flow that opened a separate console window and did not work reliably.
- Fixed a repeating freeze caused by profile cleanup running on the main process loop.
- Fixed a profile deletion failure that left a locked profile undeleted.

## Updating

The Windows installer and the Linux AppImage can update themselves. The `.deb` and `.rpm` packages cannot; install a
newer one to upgrade.
