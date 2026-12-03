# Catalase versioning and release channels

Hybrid SemVer 2.0 + pre-release counter + build metadata, with one update feed per channel.

```
MAJOR.MINOR.PATCH[-CHANNEL.N][+BUILD]
1.0.0-alpha.6+20261120.8bdf0a7
```

| Part | Rule |
|---|---|
| `MAJOR.MINOR.PATCH` | SemVer. Pre-1.0, breaking changes bump MINOR. No leading zeros. |
| `-CHANNEL.N` | `alpha`, `beta` or `rc`, **with a counter**. Absent = stable. Ordering is standard SemVer: `0.0.6-alpha.1 < 0.0.6-alpha.2 < 0.0.6-beta.1 < 0.0.6`. |
| `+BUILD` | `YYYYMMDD.<shortsha>`. Display only (Settings > About), written by `scripts/write-build-info.js`. Never in `package.json`, filenames or feeds. |

## Immutability rule

A published version string is never reused. **Any rebuild, even a one-line fix, bumps `-CHANNEL.N`.**
Same-version rebuilds are invisible to electron-updater (it compares versions only) and leave
installs on the buggy build. This is what happened with the 0.0.6-alpha rebuild of 2026-11-13.

## Channels

| Channel | Versions | Feed file | Audience |
|---|---|---|---|
| alpha | `-alpha.N` | `alpha.yml` | developers, early testers |
| beta | `-beta.N`, `-rc.N` | `beta.yml` | wider testing |
| stable | none | `latest.yml` | everyone |

- A build follows its own channel by default. Settings > About > Release channel overrides it
  (`updates.channel` preference: `alpha`, `beta`, `stable`, or unset).
- `allowDowngrade` is off, so moving to a lower channel never installs an older version.
- Promotion creates a new version (`0.1.0-beta.2` -> `0.1.0-rc.1` -> `0.1.0`); builds are never renamed.

## Where the version lives (all must agree; `npm run` / CI run `scripts/check-version-sync.js`)

1. `apps/desktop/package.json` `version` (machine version, validated against the rule above)
2. `packages/ai-backend/main.py` `BACKEND_VERSION`
3. git tag `v<version>`
4. `package.json` `releaseLabel` (display: `1.0.0-Alpha.6`) and `docs/INSTALLING.md` "Current release"

## Release file names

One rule for every OS, defined in `apps/desktop/scripts/artifact-names.js`:

```
Catalase-<version>-<os>-<arch>[-<variant>].<ext>
```

| Part | Values |
|---|---|
| `<version>` | the `package.json` version (`1.0.0-alpha.7`), never the display label or `+BUILD` |
| `<os>` | `win`, `mac`, `linux` |
| `<arch>` | `x64`, `arm64` (never `amd64` or `x86_64`) |
| `<variant>` | Windows `.exe` only: `setup` (installer) or `portable` |
| `<ext>` | win `exe`; mac `dmg`, `zip`; linux `AppImage`, `deb`, `rpm` (plus `.blockmap`) |

Examples: `Catalase-1.0.0-alpha.7-win-x64-setup.exe`, `...-win-x64-portable.exe`, `...-mac-arm64.dmg`,
`...-linux-x64.AppImage`, `...-linux-x64.deb`, `...-linux-x64.rpm`. Update feeds (`alpha.yml`,
`alpha-linux.yml`, `latest.yml`) are named by channel, not by this rule.

Enforced in four places: `npm run check:names` (the builder templates), the release workflow after each
build and again before publishing, and `release/publish-r2.sh` (so a manual Mac release is held to it too).
A name that breaks the rule fails the release before anything is published. Releases up to
`1.0.0-alpha.6` used `Catalase-Setup-<version>.exe`; they stay as published.

## Release folder layout

New releases go in `release/<version>/` (installer, `<channel>.yml`, `SHA256SUMS.txt`, notes).
Older releases stay where they are. In `SHA256SUMS.txt`, never delete a hash: mark it `SUPERSEDED`.

## Status

`0.0.6-alpha.2` is set in source and built. The `0.0.6-alpha` installer and its docs have moved
to `release/archive/`.
