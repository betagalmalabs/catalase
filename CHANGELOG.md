# Changelog

Newest first. Each entry lists only what the project's release notes credit to that version. Catalase is
pre-1.0 and in alpha, so some entries are bug fixes rather than features. Version rules are in
[release/VERSIONING.md](release/VERSIONING.md); known gaps are on [catalase.dev/limits.html](https://catalase.dev/limits.html).

## 0.0.6-alpha.2 (2026-11-14)

Current release. Supersedes 0.0.1 through 0.0.6-alpha. Windows installer; Linux AppImage and `.deb`.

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

The Windows installer and the Linux AppImage can update themselves. A `.deb` package cannot; reinstall a
newer one to upgrade.
