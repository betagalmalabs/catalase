# Changelog

All notable changes to Catalase. Versions are listed newest first and follow the scheme in
[release/VERSIONING.md](release/VERSIONING.md). Catalase is alpha software.

Sources: `release/README.md` and `release/VERSIONING.md`. The repository has no git tags and no
`changelog.html` yet, so nothing here is reconstructed from either.

## [0.0.6-alpha.2] - 2026-11-14

Channel: alpha. Windows x64 installer, `Catalase-Setup-0.0.6-alpha.2.exe`.

### Added
- **Release channels.** Updates follow the channel the build came from (alpha, beta or stable).
  Settings > About > Release channel overrides it. Downgrades are never installed.
- **Strict versioning**, `MAJOR.MINOR.PATCH[-CHANNEL.N][+BUILD]`, enforced by `check-version-sync.js`.
- **Help > Documentation** opens the user guide at catalase.dev/docs.html. The app previously had no link to the docs.

### Fixed
- An unexecuted plan is no longer retired by an unrelated turn.
- A successful plan run no longer leaves the button stuck at "Executing plan...".
- Any rebuild now bumps the `-CHANNEL.N` counter, so a rebuilt version is never invisible to the updater.

## [0.0.6-alpha] - 2026-11-13

The same-version rebuild of this release was invisible to electron-updater, which led to the
versioning rule above. Its installer is superseded by 0.0.6-alpha.2.

### Fixed
- **Execute plan did nothing** when the backend socket was closed, no folder was open, or the plan card
  was rebuilt from restored history. The button now says why it cannot run and re-arms after 4 seconds.
  A finished turn retires leftover plan buttons so a plan cannot run twice.
- **Crash when a turn ended on an unhandled backend exception** (critical). The renderer threw a `TypeError`
  on `data.total_cost` and stayed stuck on a live spinner. A bare `done` event now resets the UI to idle.
- **Stale `BACKEND_VERSION`** (`0.0.2-alpha`) caused a version warning and an unnecessary backend restart on
  every packaged launch. It is now kept in sync and checked by `check-version-sync.js`.

## 0.0.1-alpha to 0.0.5-alpha series

Earlier releases are referenced by `release/README.md` (archive folder) but their notes are not in this
repository, so they are not summarized here.

[0.0.6-alpha.2]: https://github.com/betagalmalabs/catalase/releases/tag/v0.0.6-alpha.2
[0.0.6-alpha]: https://github.com/betagalmalabs/catalase/releases/tag/v0.0.6-alpha
