# Releasing Catalase

One tag produces one build, published to the private download gate (R2) and a GitHub draft that carries the release notes and
checksums only. Official installers and updates are for registered users, who download them from
[catalase.dev/download.html](https://catalase.dev/download.html); the source stays open.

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

`.github/workflows/release.yml` runs these jobs for a `v*` tag:

1. **check** (and **ci**, the gates in `ci.yml`): tag, `package.json` and backend versions agree; the workflows pass
   `npm run check:workflows`; contrast check; main-process tests.
2. **windows**, **linux** and, if switched on, **mac** (Apple silicon and Intel): build, check the packaged app, run
   the Playwright E2E suite on Windows (below), then stage the files in the **staging** bucket and record a SHA-256
   digest of exactly what was staged. These jobs never see the release bucket.
3. **gate**: downloads each staged build, refuses it unless it matches the recorded digest, checks the file names,
   then publishes to the release bucket behind the gate (`release/publish-r2.sh`: installers and blockmaps first,
   update feeds last), and finally checks that the gate still refuses anonymous requests. An alpha publishes straight
   away (environment `gate-alpha`); beta, rc and stable wait for a reviewer (`gate-release`).
4. **release**: drafts a GitHub release that carries the release notes
   (`release/RELEASE_NOTES_<version>.md`, required: the job fails without it) and `SHA256SUMS.txt` only. Releases are
   gated, so installers are never attached to GitHub: a public asset would bypass the gate, and the job fails if
   anything else is about to be attached.
5. **publish-homebrew** (optional, off by default): see Homebrew below.

### Security model

| Rule | Why |
| --- | --- |
| The workflow token is read-only; only the `release` job gets `contents: write`. | A compromised step cannot push code or move tags. |
| Every third-party action is pinned to a commit SHA, and every checkout sets `persist-credentials: false`. | A moved tag, or a token left in `.git/config`, cannot be used by later steps. `npm run check:workflows` enforces it. |
| Build jobs hold the signing secrets and a token for the **staging** bucket only, as secrets of the `release-build` environment, and only on a real release. | They run repository code and npm packages. If one is compromised, it cannot replace a published installer or feed. |
| Only the `gate` job holds the release-bucket token (environments `gate-alpha` and `gate-release`). It checks out only the release scripts. | Nothing it downloads runs; it is data until its digest matches. |
| Dependencies are installed in a step of their own (`npm ci --ignore-scripts` for checks), before the step that receives signing secrets. | Install scripts never see the secrets. |
| Pull requests and manual runs from a branch are dry runs. | Fork code never reaches a secret. |
| The R2 account id and bucket names are repository secrets, and jobs that use them also `::add-mask::` them first. | This repository's Actions logs are public. A repository variable is printed unmasked, even in the step that masks it. |

Windows signing stays inside electron-builder on purpose. Signing after the build would change the installer, and
the update feed's `sha512` and blockmap would no longer match it.

### One-time setup

Create these in the repository settings. Move the signing secrets out of the repository secrets into the
`release-build` environment, or the isolation above is not real.

| Where | Name | What |
| --- | --- | --- |
| Variables | `CATALASE_GATE_URL` | The gate origin. |
| Repository **secrets** | `R2_ACCOUNT_ID`, `R2_BUCKET` (release bucket), `R2_STAGING_BUCKET` (a second, private bucket for builds on their way to the gate) | Secrets, not variables: Actions masks a secret everywhere in the log, but prints a variable as plain text in the header of the very step that tries to mask it. |
| Variables | `CATALASE_BUILD_MAC` | `true` to build macOS (see below). Unset: no macOS build. |
| Variables | `CATALASE_MAC_SIGNING` | `true` once the macOS secrets below exist. |
| Variables | `CATALASE_HOMEBREW_TAP` | `owner/homebrew-name` of your tap (optional). |
| Variables | `CATALASE_SIGNING`, `CATALASE_AZURE_*`, `CATALASE_PUBLISHER_NAME`, `CATALASE_E2E_*` | As before. |
| Environment `release-build` | `R2_STAGING_ACCESS_KEY_ID`, `R2_STAGING_SECRET_ACCESS_KEY` | An R2 token limited to the staging bucket. |
| Environment `release-build` | `AZURE_*` or `WIN_CSC_*` | The Windows signing secrets. |
| Environment `release-build` | `MAC_CERT_P12`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | macOS signing and notarization (optional). |
| Environments `gate-alpha` (no reviewers), `gate-release` (reviewers) | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The release-bucket token, plus the staging pair so the job can read and clean up. |
| Environment `homebrew-tap` | `HOMEBREW_TAP_DEPLOY_KEY` | A deploy key with write access to the tap repository only (optional). |
| Repository secret | `E2E_REPO_TOKEN` | Read access to the test repo. |

Give the staging bucket a lifecycle rule that deletes objects after 7 days. The `gate` job removes its own run's
files, but a failed run leaves them behind. Builds used to be staged under `staging/<run>/` in the release bucket;
that prefix is no longer written, and the release-bucket token no longer needs to reach it.

### Dry runs

A pull request that touches the packaging files runs the whole workflow as a dry run: it builds and checks
everything, signs nothing with release secrets, and stages and publishes nothing. To dry-run any branch, use
**Actions > Release > Run workflow**; the box is ticked by default. On a tag ref, untick it to publish that tag.
Do a dry run before the first real run after any change to this file.

### macOS

Off until the variable `CATALASE_BUILD_MAC` is `true`. Do a dry run first: the macOS build has not run on GitHub
runners yet. It builds Apple silicon on `macos-26` and Intel on `macos-26-intel`, each natively, because the Python
backend cannot be cross-compiled. Both need macOS 13 or newer (Electron 45). GitHub is phasing out Intel
runners: `macos-15-intel` is the last x86_64 image and is supported until August 2027, so Intel builds end then.
Change the runner in the matrix if `macos-26-intel` goes first. Unsigned builds work, but the first launch needs right-click > Open, and the app does not update
itself on macOS. Signing and notarization use `release/mac-keychain.sh` with the `MAC_*` and `APPLE_*` secrets.

### Homebrew

`release/render-cask.sh` writes a cask (`catalase`, `catalase@beta`, `catalase@alpha`) from the published
`SHA256SUMS.txt`, and the `publish-homebrew` job pushes it to your tap. It is off until `CATALASE_HOMEBREW_TAP` is
set, and it needs both macOS builds.

Downloads go through the gate, so `brew install` must send a token. The cask reads `HOMEBREW_CATALASE_TOKEN`. **The
gate does not issue such a token yet** (a personal download token a signed-in user can create, accepted by
`/v1/downloads`), so until it does, `brew install` gets a 401. Build that first, then turn the job on.

### Maintaining the workflows

- `npm run check:workflows` (run by the `check` job and by `npm run test:main`) fails on an action that is not pinned
  to a full commit SHA, a workflow without a top-level `permissions:`, or a checkout that keeps its token.
- `.github/dependabot.yml` opens a weekly pull request for each new action version; the pull request changes the
  SHA and the version comment together. Read the action's release notes before merging.
- `publish-release.yml` is the older route (it copies assets of a published GitHub release to R2). Releases now
  carry no installers, and it uses the release-bucket secrets outside the gated flow. It is superseded by the
  `gate` job; delete it once you have confirmed you do not use it.

### UI-level E2E (Playwright)

The Windows job also runs the black-box Playwright suite from the separate
`catalase-test` repo against the installer it just built, **before** anything is staged.
The installer is installed silently on the runner, so it never leaves the job.
One-time setup:

- Secret `E2E_REPO_TOKEN`: a token that can read the test repo.
- Variable `CATALASE_E2E_REPO` (optional): defaults to `betagalmalabs-cyber/catalase-test`.
- Variable `CATALASE_E2E_REQUIRED=true` (recommended once it works): without the token the
  step only warns and the release goes out untested at the UI level; with this set, a
  missing token fails the release.

It runs `npm run test:ci` (everything except `@live-ai`, which needs Ollama and a model, and
`@known-bug` guards). The suite pins one worker and takes about 45 minutes on a developer
machine; the job allows up to 90 minutes for it. The first runs on a GitHub runner are the
real measure of time and flakiness, so expect to adjust. The report is kept as the
`playwright-report-<run id>` artifact for 14 days. To run it by hand against any installer,
use the `Catalase E2E` workflow in the test repo (manual trigger).

## Publishing

1. Download the new `.exe` from the [download page](https://catalase.dev/download.html) (registered users), install it on a
   clean Windows VM and run it. (An alpha is already live for registered
   users once the `gate` job finishes, so smoke-test alphas right after the tag.)
2. To test an update: install the previous release and activate updates
   (Settings > About), publish the new one, then use Help > Check for Updates.
3. Review the GitHub draft (notes and checksums) and click **Publish release**.
   For beta and stable, approve the `gate-release` deployment first: it is what
   writes the feed, and no user is offered the build before then.

## Hosted model catalog

The remote model catalog lives at `https://catalase.dev/models/catalog.json`,
served as a static file by the website repo (`Catalase-Website`,
`catalase-site/models/catalog.json`, copied into the nginx build by
`build.py`). `packages/ai-backend/model_catalog.py` fetches it on a 24h
cache cycle and merges remote-only entries on top of the bundled baseline;
baseline wins on id collision, so pinned pricing never changes behind an
app's back.

- **To publish new models without an app release:** edit
  `catalase-site/models/catalog.json` in the website repo (bump its
  `catalog_version` and `updated_at`), rebuild the site, deploy. Clients
  pick it up within 24h. Field-by-field schema notes are in the website
  repo's `catalase-site/README.txt`.
- **Domain ownership record (the guard model_catalog.py used to require):**
  catalase.dev is owned by the project and deployed from the public
  Catalase-Website repo. Verified live 2026-11-27 (site HTTP 200). After the
  first deploy of the catalog file, verify with:
  `curl -fsS https://catalase.dev/models/catalog.json | python -m json.tool | head`
  — it must return `schema_version: 1` and a `models` array.
- If the endpoint ever 404s or serves malformed JSON, clients silently keep
  their bundled baseline (the fetch degrades; nothing breaks). Bump
  `MIN_CATALOG_SCHEMA_VERSION` in `model_catalog.py` only when the schema
  itself changes.

## Auto-update requirements

- Official builds read their feed from the gate (`CATALASE_UPDATE_URL`, set in
  CI from the variable `CATALASE_GATE_URL`) with a per-install token the user
  activated; no secret is baked into the app. The URL is checked by
  `apps/desktop/scripts/gatedUpdateUrl.js` (https, path `/v1/updates`, never GitHub or a public bucket), and the
  release workflow sets `CATALASE_REQUIRE_GATE=1`, so an official build fails if the gate is not configured. A
  build from source, without that variable, has no feed. The repo can be public without exposing installers.
- One-time setup of the gate and the CI variables, secrets and environments:
  `services/gate/README.md` in the website repo (Catalase-Website). Design: `release/GATED-DISTRIBUTION.md`.
  The gate is a Cloudflare Worker that streams the files from the private bucket; its database lives on the same
  server as the catalase.dev web server.
- Never attach installers to the GitHub release, never upload them as Actions
  artifacts (the workflow stages them in the private staging bucket instead) and never
  make the bucket public: each would bypass the gate. After the first release,
  run `scripts/verify-gating.sh` from the website repo's `services/gate`.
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

The release files (installer, blockmap, update feed, `SHA256SUMS.txt`) are copied to `release/out/windows/`; `apps/desktop/dist/` is only electron-builder's scratch folder. Signing env vars are optional.

**Smoke the frozen exe before shipping — mandatory after any backend change.**
Tests run from source, so a packaging omission (a data file the freeze forgot)
only fails inside the packaged build. Found live 2026-11-27: alpha.2–alpha.4
shipped with `/models/catalog` 500ing in the packaged exe because
`data/model_catalog_baseline.json` was never `--add-data`'d — every installed
app showed only the picker's placeholder seeds while every source run worked.
After each freeze:

    CATALASE_BACKEND_PORT=7499 packages/ai-backend/dist/ai-backend.exe &
    sleep 12
    curl -fsS -H "X-Catalase-Token: $(cat ~/.catalase/backend-token)" \
      http://127.0.0.1:7499/models/catalog | head -c 200   # must list "models"
    kill %1

(Caution: the backend rewrites `~/.catalase/backend-token` at startup, so run
the smoke on a spare port and kill it before launching the installed app
again — a running instance is unaffected, but the next app restart rewrites
the token anyway.)
