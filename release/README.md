# Catalase — Release Folder

## Current release: 1.0.0-alpha.6

**Released:** 2026-11-27  
**Channel:** alpha (feed `alpha.yml`) — see `VERSIONING.md`  
**Installer:** `Catalase-Setup-1.0.0-alpha.6.exe` (~246 MB, Windows x64)  
**SHA-256:** `489f8916797764dce595c625edf9c9c5b5ebe5adcd60afee63924349b39d31ad`

A fresh copy of the Windows installer is kept in this folder alongside the checksums;
registered users download it from the [download page](https://catalase.dev/download.html).

---

## Install

1. Download `Catalase-Setup-1.0.0-alpha.6.exe` from the [download page](https://catalase.dev/download.html) (free registration)
2. Verify the checksum against `SHA256SUMS.txt`
3. Run the installer — it places Catalase in `%LOCALAPPDATA%\Programs\Catalase`
4. On first launch, Ollama must be running (`ollama serve`) with at least one model pulled

Verify SHA-256 (PowerShell):
```powershell
(Get-FileHash "Catalase-Setup-1.0.0-alpha.6.exe" -Algorithm SHA256).Hash
```

---

## What's in this release

See [`RELEASE_NOTES_1.0.0-alpha.6.md`](RELEASE_NOTES_1.0.0-alpha.6.md) and
[`FEATURE_SUMMARY_1.0.0-alpha.6.md`](FEATURE_SUMMARY_1.0.0-alpha.6.md) for the full
detail. Headlines:

**Fixed: the renderer discarded the catalog response (the last RCA layer)**

`fetchModelCatalog()` returned httpRelay's raw response wrapper instead of its `.json`
body, so the pickers read `data.models` off `{ ok, status, json }` — always undefined —
and kept the five-entry placeholder seed **on every build**, even while the backend
answered 200 with all 30 models. This is why the full Claude list (Sonnet 4.6, Haiku
4.5, Opus 4.7, Sonnet/Opus/Haiku 5.x, Fable 5.x) never appeared in the picker despite
being present in the backend, the bundled baseline and the hosted catalase.dev catalog.
With this fix the Cloud (API Key) group shows the complete curated catalog.

**Also new**

- **Icon legend** in the picker: "🔒 needs an API key in Settings · ⚡ needs separate
  credits" appears whenever such rows exist — the row icons previously had no visible
  meaning anywhere (user-reported).
- **Sweep hardening**: `sweep-ModelCatalog.js` T18 asserts the picker's Cloud (API Key)
  group actually populates in the DOM — the UI-level check whose absence let the last
  two bugs ship. T18 verified for this build: **30 rows live, seed is 5**.

**Carried from alpha.5**

Packaged backend serves the catalog (freeze now bundles the baseline); live
per-provider discovery (Zhipu, Z.ai Coding Plan, Groq, xAI) with safeStorage-respecting
key handling; hosted catalog at `catalase.dev/models/catalog.json` (24h ETag cache,
baseline wins collisions); chat/task picker catalog recovery.

---

## Test results (this build)

| Suite | Result |
|---|---|
| Backend `pytest` | **849 passed, 0 skipped** |
| Backend `ruff check` | **clean** (full repo) |
| `test-main-process.js` | **88 passed** |
| `test-prompt-detector.js` (`test:unit`) | **21 passed** |
| `sweep-ModelCatalog.js` | **T18 PASS: 30 rows in the live picker DOM** (plus T1–T16; sweep re-run skipped its dev-mode preflight on a second invocation — first run is the recorded evidence) |
| `check-version-sync.js` | **OK**: 1.0.0-alpha.6 |
| `check-contrast.js` | **OK** (includes the new legend style) |
| Post-freeze smoke | **carried over**: the frozen backend exe is byte-identical to alpha.5's smoke-tested build (no backend change in this release) |

---

## Known limitations

- Windows installer released; Linux buildable in Docker (see `CONTRIBUTING.md`)
- Local models need Ollama or llama.cpp installed and running
- Anthropic/OpenAI/Google model lists come from the curated catalog (remotely
  updateable via catalase.dev); live per-provider discovery currently covers Zhipu,
  Z.ai Coding Plan, Groq and xAI
- Unsigned installer — Windows SmartScreen will warn on first run; click "More info → Run anyway"

---

## Files in this folder

| File | Description |
|---|---|
| `Catalase-Setup-1.0.0-alpha.6.exe` (+ `.blockmap`) | Current Windows installer and updater delta map |
| `SHA256SUMS.txt` | SHA-256 checksums, full history |
| `alpha.yml` | Electron auto-updater feed for the alpha channel |
| `VERSIONING.md` | Version scheme and release-channel rules |
| `RELEASE_NOTES_1.0.0-alpha.6.md`, `FEATURE_SUMMARY_1.0.0-alpha.6.md` | This release's notes |
| `desktop-windows.ps1` | Build the Windows installer; output lands in `release\out\windows` (`-OutDir` to change) |
| `desktop-portable.ps1` | Build the Windows portable app |
| `backend-windows.ps1`, `backend-portable.ps1` | Freeze the AI backend on Windows |
| `desktop-linux.sh`, `backend-linux.sh` | Linux AppImage, `.deb` and `.rpm`, and the Linux backend freeze |
| `desktop-mac.sh`, `backend-mac.sh` | macOS build scripts (macOS builds are not released yet) |
| `make-checksums.ps1`, `make-checksums.sh` | Write `SHA256SUMS.txt` for a folder of installers |
| `archive/` | Installers, notes and guides from every superseded release |

---

## Build from source

From the repo root:

```powershell
# Windows installer: freezes the AI backend and builds the desktop app (release\out\windows)
.\release\desktop-windows.ps1

# Windows portable
.\release\desktop-portable.ps1
```

Or straight from `apps/desktop`: `npm run dist:win`.

Prerequisites: Python 3.12, Node.js 24.x.  
See `docs/RELEASING.md` for signing, CI workflow, the hosted model catalog runbook, the
mandatory post-freeze smoke step, and Linux/macOS builds.

---

## Checksums

See `SHA256SUMS.txt` for the full history. Current release line:

```
489f8916797764dce595c625edf9c9c5b5ebe5adcd60afee63924349b39d31ad *Catalase-Setup-1.0.0-alpha.6.exe
```
