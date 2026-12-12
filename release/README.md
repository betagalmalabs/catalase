# Catalase — Release Folder

The scripts, release notes and versioning rules for building and publishing Catalase. The installers
themselves are **not** kept in the repository: a release workflow builds them, checks them and publishes
them through the download gate (see [How a release is made](#how-a-release-is-made)).

## Current version: 1.0.0-alpha.8

**Channel:** alpha (feed `alpha.yml`), see [`VERSIONING.md`](VERSIONING.md)  
**Notes:** [`RELEASE_NOTES_1.0.0-alpha.8.md`](RELEASE_NOTES_1.0.0-alpha.8.md)  
**Downloads:** the [download page](https://catalase.dev/download.html) (free registration)  
**Checksums:** `SHA256SUMS.txt` attached to the matching [GitHub release](https://github.com/betagalmalabs/catalase/releases)

Headlines of 1.0.0-alpha.8:

- **Claude Code (Pro/Max) no longer fails with `[UNKNOWN_ERROR]` on large output.** Catalase reads CLI output
  lines of up to 10 MiB instead of 64 KiB, and reports anything still larger as `CLI_OUTPUT_TOO_LARGE`.
- **One file-name rule for every platform:** `Catalase-<version>-<os>-<arch>[-setup|-portable].<ext>`. The Linux
  AppImage no longer uses the builder's `x86_64`.
- **A stricter release pipeline.** Builds are staged in a private bucket and reach the gate only after every
  file matches the checksum its build recorded; third-party actions are pinned; a pull request that touches the
  packaging files runs a full dry run. The black-box UI tests run on the built Windows installer before anything
  is staged, and an Electron smoke test runs in CI.
- **macOS builds (Apple silicon and Intel)** are part of the workflow, off until `CATALASE_BUILD_MAC` is
  set to `true`. Each architecture is built on its own runner and published on its own: a failed Mac build is
  left out and the rest of the release goes ahead, unless `CATALASE_MAC_REQUIRED` is `true`.

Earlier notes: [1.0.0-alpha.7](RELEASE_NOTES_1.0.0-alpha.7.md) (image attachments in every chat mode),
[1.0.0-alpha.6](RELEASE_NOTES_1.0.0-alpha.6.md) (the full model catalog in the picker).

---

## Install

1. Download the installer for your system from the [download page](https://catalase.dev/download.html).
2. Compare its SHA-256 with `SHA256SUMS.txt` on the matching GitHub release.
3. Run it. Windows installs per user under `%LOCALAPPDATA%\Programs\catalase`.
4. For local models, have Ollama running (`ollama serve`) with a model pulled, or set up llama.cpp.

Verify SHA-256 on Windows (PowerShell), Linux and macOS:

```powershell
(Get-FileHash "Catalase-1.0.0-alpha.8-win-x64-setup.exe" -Algorithm SHA256).Hash
```
```bash
sha256sum Catalase-1.0.0-alpha.8-linux-x64.AppImage     # macOS: shasum -a 256 <file>
```

Files per release: `win-x64-setup.exe`, `win-x64-portable.exe`, `linux-x64.AppImage`, `.deb`, `.rpm`, and,
when the macOS build is on, `mac-arm64.dmg` and `mac-x64.dmg`.

---

## How a release is made

Pushing a tag such as `v1.0.0-alpha.8` runs `.github/workflows/release.yml`:

1. **CI** (`ci.yml`) runs the backend lint and tests, the desktop main-process and unit tests, the version check and,
   on Windows, the Electron smoke test. A separate check confirms the tag matches the version in `package.json`.
2. **Build jobs** (Windows, Linux and, if enabled, macOS Apple silicon and Intel) build the installers. They hold
   the signing keys and a staging-bucket token only. The Windows job also installs the new installer on the
   runner and runs the UI tests against it. The Mac builds run on GitHub's `macos-15` (Apple silicon) and
   `macos-15-intel` (Intel) runners, or on your own Mac when `CATALASE_MAC_RUNNER_ARM64` or
   `CATALASE_MAC_RUNNER_X64` names one.
3. **Staging:** each build uploads its files to a private staging bucket with a SHA-256 digest of the file list.
4. **Gate:** the only job that can write to the release bucket. It re-checks every file against its digest,
   then publishes each platform on its own. Alpha releases publish at once; a stable release waits for a
   reviewer's approval. A platform whose build failed is reported and left out; set `CATALASE_MAC_REQUIRED` to
   `true` for a stable release so that a missing Mac build stops it.
5. **GitHub release** is drafted with the notes and the checksums. Installers are not attached to it.

A pull request, a branch push or a manual run without a tag is a **dry run**: it builds and checks, and
publishes nothing. Do one before every tag.

The checks that guard a release; a failure in the release workflow stops it before anything is staged:

| Check | Where |
|---|---|
| Version numbers agree (`package.json`, label, tag) | `npm run check:version` in `apps/desktop`, in `ci.yml` and the release workflow |
| Installer file names follow the rule | the release workflow, after each build and again before publishing |
| Electron smoke test: the app starts, the window renders, the renderer is isolated | `ci.yml`, run locally with `npm run test:smoke` in `apps/desktop` |
| UI tests (Playwright) on the installed Windows app | the Windows build job, from [`e2e/`](e2e) with `npm run test:ci` |
| No personal paths or other private data in the repository | `pii-gate.yml` on every pull request and push to `main` (`scripts/pii-gate`) |
| Every cloud model in the catalog has a price for the cost meter | the backend tests in `ci.yml` (`tests/test_pricing_file.py`) |

Setup, secrets, dry runs, signing and the macOS runners are in [`docs/RELEASING.md`](../docs/RELEASING.md).

### Between releases

Two workflows run on a schedule and are not part of a release:

- `scheduled-checks.yml` opens an issue when the cost-meter price table
  (`packages/ai-backend/data/pricing.json`) is more than 90 days old, and runs the provider adapter suite against
  the pinned LiteLLM to catch provider API drift.
- `pricing-refresh.yml` runs every Monday. It compares the price table with LiteLLM's published prices, never
  accepts a single change of more than 10x, lists new models from the major providers, and opens a pull request
  for a person to review. It needs the repository setting that lets GitHub Actions create pull requests. How it
  works, and how to add a model, is in [`scripts/pricing/README.md`](../scripts/pricing/README.md).

The price table is bundled into the frozen backend, so a refreshed table reaches users with the next release.

---

## Known limitations

- Windows and Linux installers are released; macOS builds are new and only appear on releases that switched
  the macOS build on. The Intel build has passed on GitHub's runner; the Apple silicon build has failed there on
  runner capacity ("Internal server error"), so build it on your own Mac (`CATALASE_MAC_RUNNER_ARM64`)
- Installers are not code-signed or notarized: Windows SmartScreen and macOS Gatekeeper warn on first launch (macOS:
  right-click the app and choose *Open*). macOS builds do not update themselves yet, and neither do the `.deb` and `.rpm`
- Cost-meter prices are a table shipped inside each build; a price change at a provider reaches users with the
  next release
- Local models need Ollama or llama.cpp installed and running
- Anthropic, OpenAI and Google model lists come from the curated catalog (updatable remotely via catalase.dev);
  live per-provider discovery covers Zhipu, Z.ai Coding Plan, Groq and xAI

---

## Files in this folder

| File | Description |
|---|---|
| `RELEASE_NOTES_<version>.md` | The notes for each release |
| `VERSIONING.md` | Version scheme and release-channel rules |
| `alpha.yml`, `SHA256SUMS.txt` | Update feed and checksums from earlier releases, kept for history |
| `desktop-windows.ps1`, `desktop-portable.ps1` | Build the Windows installer and the portable app (output in `release\out\windows`) |
| `backend-windows.ps1`, `backend-portable.ps1` | Freeze the AI backend on Windows |
| `desktop-linux.sh`, `backend-linux.sh` | Linux AppImage, `.deb` and `.rpm`, and the Linux backend freeze |
| `desktop-mac.sh`, `backend-mac.sh`, `build-release-mac.sh` | macOS build scripts; `build-release-mac.sh --arch arm64\|x64\|both` builds and checks the installers |
| `mac-runner-setup.sh` | Check a Mac, or install it as a self-hosted GitHub runner, for the macOS builds |
| `mac-keychain.sh` | Import the Apple signing certificate into a temporary keychain on a CI Mac |
| `stage.sh`, `manifest-digest.sh`, `publish-r2.sh` | Upload a build to the staging bucket, compute its digest, and publish it from the gate |
| `render-cask.sh` | Render the Homebrew cask for the macOS installers |
| `make-checksums.ps1`, `make-checksums.sh` | Write `SHA256SUMS.txt` for a folder of installers |
| `e2e/` | The Playwright UI test suite and the install and uninstall scripts it uses |

---

## Build from source

From the repo root:

```powershell
# Windows installer: freezes the AI backend and builds the desktop app (release\out\windows)
.\release\desktop-windows.ps1

# Windows portable
.\release\desktop-portable.ps1
```

```bash
# macOS, on a Mac of the same CPU as the installer you want (arm64 or x64)
bash release/build-release-mac.sh --arch arm64
```

Or straight from `apps/desktop`: `npm run dist:win`.

Prerequisites: Python 3.12, Node.js 24.x. The frozen AI backend cannot be cross-compiled, so each installer
is built on its own platform and CPU.  
See [`docs/RELEASING.md`](../docs/RELEASING.md) for signing, the CI workflow, the hosted model catalog runbook,
the mandatory post-freeze smoke step, and Linux and macOS builds.
