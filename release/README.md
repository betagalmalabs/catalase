# Catalase — Release Folder

## Current release: 0.0.6-alpha.2

**Released:** 2026-11-14  
**Channel:** alpha (feed `alpha.yml`) — see `VERSIONING.md`  
**Installer:** `Catalase-Setup-0.0.6-alpha.2.exe` (512 MB, Windows x64)  
**SHA-256:** `194f3518e4f0c5cd543d6f9d022ae98ec170317826e08549cab7195f32c69aa5`

Installers are attached to the [GitHub release](https://github.com/betagalmalabs/catalase/releases); they are not stored in this folder.

---

## Install

1. Download `Catalase-Setup-0.0.6-alpha.2.exe` from the GitHub release
2. Verify the checksum against `SHA256SUMS.txt`
3. Run the installer — it places Catalase in `%LOCALAPPDATA%\Programs\Catalase`
4. On first launch, Ollama must be running (`ollama serve`) with at least one model pulled

Verify SHA-256 (PowerShell):
```powershell
(Get-FileHash "Catalase-Setup-0.0.6-alpha.2.exe" -Algorithm SHA256).Hash
```

---

## What's in this release

### New in 0.0.6-alpha.2

**Release channels**  
Updates follow the channel the build came from — alpha, beta or stable.
**Settings → About → Release channel** overrides it. Downgrades are never installed.

**Strict versioning**  
`MAJOR.MINOR.PATCH[-CHANNEL.N][+BUILD]`, enforced by `check-version-sync.js`. Any
rebuild bumps the counter, so a rebuilt version is never invisible to the updater
again — which is exactly what happened with the same-version 0.0.6-alpha rebuild.

**Help → Documentation**  
Opens the user guide at catalase.dev/docs.html. The app previously had no link to
the docs anywhere.

**Plan-button state fixes**  
An unexecuted plan is no longer retired by an unrelated turn, and a successful run
no longer leaves the button stuck at "Executing plan…".

### Bug fixes carried from 0.0.6-alpha

**"Execute plan" silent no-op**  
Clicking **Execute plan** did nothing at all — no send, no message, button
unchanged — whenever the backend socket was closed, no folder was open, or the
plan card had been rebuilt from restored history. The button now says why it
cannot run and re-arms after 4 seconds, and a finished turn retires leftover
plan buttons so the same plan cannot be executed twice.

**`done` event null-safety crash (critical)**  
When a backend turn ended due to an unhandled exception, the renderer threw
`TypeError: Cannot read properties of undefined (reading 'toFixed')` and left
the UI stuck with a live spinner. Both call sites in `chatPanel.js` now guard
`data.total_cost` with `?? 0` and `model`/`tier` with `|| '?'`, so a bare
`done` event processes cleanly and resets the UI to idle.

**Backend version sync**  
`BACKEND_VERSION` in `main.py` was stale at `0.0.2-alpha`, causing a stale-
version warning and an unnecessary backend restart on every packaged launch.
Now kept in sync and enforced by `check-version-sync.js`.

### Full feature set

All features from prior alpha releases are present and regression-tested:

| Feature | Description |
|---|---|
| AI chat (plain & agent) | Local Ollama models; Work profile routes to Work sandbox |
| Context injection | Enter while busy injects context mid-turn — no Inject/Queue buttons |
| Stop button | Surgical `cancel_turn`, not a socket close |
| Long-path fallback | Agent turns no longer crash on Windows `WinError 206` (paths > 260 chars) |
| Marketplace install guard | Extension install completes only on `status:"success"` from stream |
| Claude Code CLI account management | Inline sign-in flow; tombstone-on-lock for locked profiles |
| Model selector | Per-session model picker with Work-profile routing |
| Settings panel | Model management, profile switching, appearance |

---

## Test results

Re-run against the 0.0.6-alpha.2 source:

| Suite | Result |
|---|---|
| `test-main-process.js` | **81 passed, 0 failed** |
| `playwright-0-0-6-alpha-regression.js` | **5/5 PASS** |
| `playwright-0-0-5-1-runtime-health.js` | **HEALTH OK** — 0 console errors, 0 page errors |
| `check-version-sync.js` | **OK**: 0.0.6-alpha.2 (label 0.0.06-Alpha.2) |

These suites passed on the earlier 0.0.6-alpha build and were not re-run for alpha.2:
`playwright-0-0-5-1-inject-and-stop.js` (3/3), `playwright-0-0-5-1-agent-inject.js` (2/2),
`playwright-0-0-5-1-work-profile-and-inject-layout.js` (14/14, 5 deferred).

No automated test covers the Execute-plan reason codes or the Help → Documentation item;
both were verified manually.

---

## Known limitations

- Windows only (Linux/macOS builds available from source)
- Requires Ollama running locally — no cloud model support in this release
- Unsigned installer — Windows SmartScreen will warn on first run; click "More info → Run anyway"
- Claude Code CLI profile tests deferred: Claude Code CLI is not bundled; install it separately from [claude.ai/code](https://claude.ai/code)

---

## Files in this folder

| File | Description |
|---|---|
| `SHA256SUMS.txt` | SHA-256 checksums for all releases |
| `alpha.yml` | Electron auto-updater feed for the alpha channel |
| `VERSIONING.md` | Version scheme and release-channel rules |
| `desktop-windows.ps1` | Build the Windows installer |
| `desktop-portable.ps1` | Build the Windows portable app |
| `backend-windows.ps1`, `backend-portable.ps1` | Freeze the AI backend on Windows |
| `desktop-linux.sh`, `backend-linux.sh` | Linux AppImage and `.deb`, and the Linux backend freeze |
| `desktop-mac.sh`, `backend-mac.sh` | macOS scripts (macOS builds are not released yet) |
| `make-checksums.ps1`, `make-checksums.sh` | Write `SHA256SUMS.txt` for a folder of installers |

---

## Build from source

Run from the repo root:

```powershell
# Windows installer
.\release\desktop-windows.ps1

# Windows portable
.\release\desktop-portable.ps1
```

Prerequisites: Python 3.12, Node.js 24.x.  
See `docs/RELEASING.md` for signing, CI workflow, and Linux/macOS builds.

---

## Checksums

See `SHA256SUMS.txt` for the full history. Current release line:

```
bba322fb87bc8c0e212868948e866ffc01d35b5bbd26497477cf4425ccaddb49  Catalase-Setup-0.0.6-alpha.exe
```
