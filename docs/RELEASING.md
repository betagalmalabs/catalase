# Releasing Catalase

One tag produces one draft release. You publish it by hand after a smoke test.

## Version numbers

| Where | Value | Why |
| --- | --- | --- |
| `apps/desktop/package.json` `version` | `0.0.1-alpha` | Strict semver; the installer, the updater and the backend compare this. `0.0.01` is not valid semver. |
| `apps/desktop/package.json` `releaseLabel` | `0.0.01-Alpha` | The name people see (Settings > About, release title). |
| `packages/ai-backend/main.py` `BACKEND_VERSION` | `0.0.1-alpha` | Must equal the package version, or the app replaces its own backend on every start. |
| git tag | `v0.0.1-alpha` | Must be `v` + the package version. |

`npm run check:version` (and the workflow's first job) fails if they disagree.
A `-alpha` version makes the updater use the **alpha** channel, so the feed
files are `alpha.yml` and `alpha-linux.yml`.

To bump: edit the three values, then tag and push:

    git tag v0.0.2-alpha && git push origin v0.0.2-alpha

## What the workflow does

`.github/workflows/release.yml`: version check and tests, Windows installer,
Linux AppImage + deb (with a live `/health` check of the packaged backend),
then a **draft prerelease** with installers, `.blockmap` files, the updater
feed (`alpha.yml`, `alpha-linux.yml`) and `SHA256SUMS.txt`.

## Publishing

1. Install the draft's `.exe` on a clean Windows VM and run it.
2. To test an update: install the previous release, publish the new one,
   start the old build and use Help > Check for Updates.
3. Click **Publish release**. The updater ignores drafts, so nothing updates
   before this.

## Auto-update requirements

- The updater reads `github.com/betagalmalabs-cyber/Catalase-Build` releases
  with no credentials. **While the repo is private, update checks find
  nothing** (the app shows "No published release was found yet"). Make the
  repo public at launch, or move the releases to a public repo and change
  `publish` in `apps/desktop/electron-builder.config.js`. Never bake a GitHub
  token into the app.
- Release file names must not contain spaces (set in the builder config).
- The installer stops the bundled backend before it runs; no extra steps.

## Windows signing

Unsigned builds work and trigger SmartScreen's "unknown publisher". Signing
shows your publisher name; the warning only fades as downloads accumulate
reputation under the same identity, so keep using one identity across
releases.

Set repository **variables** (Settings > Secrets and variables > Actions):

| Variable | Needed for | Value |
| --- | --- | --- |
| `CATALASE_SIGNING` | both | `azure` or `cert`; unset = unsigned |
| `CATALASE_PUBLISHER_NAME` | both | Exact certificate subject CN |
| `CATALASE_AZURE_ENDPOINT` | azure | e.g. `https://eus.codesigning.azure.net/` |
| `CATALASE_AZURE_ACCOUNT` | azure | Signing account name |
| `CATALASE_AZURE_PROFILE` | azure | Certificate profile name |

and **secrets**: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`
(azure), or `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` (cert).

Notes:

- With `azure`, `ai-backend.exe` is signed too, before packaging. With
  `cert`, only electron-builder's own outputs are signed; sign the backend
  with your provider's tool if Defender flags it.
- The publisher name is baked into installed apps and **enforced on every
  update**. Once a release ships signed, every later release must be signed
  by the same publisher, or installed copies reject the update.
- Identity validation for Azure Artifact Signing takes 1 to 20 business days
  and is limited by country; SignPath Foundation (free for qualifying open
  source) and a cloud-signed OV certificate are the alternatives.

## Building locally

On Windows, after freezing the backend (`python packages/ai-backend/build_ai_backend.py`):

    cd apps/desktop
    npm ci
    npm run dist:win

Output is in `apps/desktop/dist/`. Signing env vars are optional.
