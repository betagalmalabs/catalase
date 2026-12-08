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
| Variables | `CATALASE_MAC_REQUIRED` | `true` to make any failed macOS build stop the release (use it for a stable release). Unset: the Apple silicon and Intel builds stand alone, and a failed one is left out while Windows, Linux and the other Mac build publish. |
| Variables | `CATALASE_MAC_RUNNER_ARM64`, `CATALASE_MAC_RUNNER_X64` (or `CATALASE_MAC_RUNNER` for both) | Label of your own Mac, to build that installer there instead of on GitHub's runner (see "macOS on your own Mac"). Unset: GitHub's. |
| Variables | `CATALASE_MAC_SIGNING` | `true` once the macOS secrets below exist. |
| Variables | `CATALASE_HOMEBREW_TAP` | `owner/homebrew-name` of your tap (optional). |
| Variables | `CATALASE_SIGNING`, `CATALASE_AZURE_*`, `CATALASE_PUBLISHER_NAME`, `CATALASE_E2E_*` | As before. |
| Environment `release-build` | `R2_STAGING_ACCESS_KEY_ID`, `R2_STAGING_SECRET_ACCESS_KEY` | An R2 token limited to the staging bucket. |
| Environment `release-build` | `AZURE_*` or `WIN_CSC_*` | The Windows signing secrets. |
| Environment `release-build` | `MAC_CERT_P12`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | macOS signing and notarization (optional). |
| Environments `gate-alpha` (no reviewers), `gate-release` (reviewers) | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The release-bucket token, plus the staging pair so the job can read and clean up. |
| Environment `homebrew-tap` | `HOMEBREW_TAP_DEPLOY_KEY` | A deploy key with write access to the tap repository only (optional). |
| Repository secret | `E2E_REPO_TOKEN` | Read access to the test repo. Not needed once the suite is committed at `release/e2e/`. |

Give the staging bucket a lifecycle rule that deletes objects after 7 days. The `gate` job removes its own run's
files, but a failed run leaves them behind. Builds used to be staged under `staging/<run>/` in the release bucket;
that prefix is no longer written, and the release-bucket token no longer needs to reach it.


### Storage secrets, step by step

A tag build that stops at **Stage to the private staging bucket** with `AWS_ACCESS_KEY_ID is not set` (or, with the
early check, `Release secrets missing: ...`) means a secret below does not exist where the job can read it. Names are
case-sensitive and must match exactly.

**A. Cloudflare (once)**
1. Cloudflare dashboard > R2 Object Storage. Copy your **Account ID** (on the R2 overview page).
2. Create two buckets, both private: the **staging** bucket (for example `catalase-staging`) and the **release** bucket
   (for example `catalase-releases`). Turn off public access on both.
3. Staging bucket > Settings > Object lifecycle rules > add a rule that deletes objects after 7 days.
4. R2 overview > **Manage API tokens** (Account details) > **Create API token**:
   - Token 1, name `catalase-staging-ci`: permission **Object Read & Write**, scoped to the **staging bucket only**.
   - Token 2, name `catalase-release-gate`: permission **Object Read & Write**, scoped to the **release bucket only**.
   Each token shows an **Access Key ID** and a **Secret Access Key**. The secret is shown once: copy both now.
   (Use the S3 credentials pair. The long "Token value" is not what the workflow needs.)

**B. GitHub environments (once)**: repository > Settings > Environments > New environment, and create `release-build`,
`gate-alpha` (no required reviewers) and `gate-release` (add yourself as a required reviewer).

**C. GitHub secrets**: Settings > Secrets and variables > Actions.

| Secret | Value | Where to add it |
| --- | --- | --- |
| `R2_ACCOUNT_ID` | the Account ID | Repository secret |
| `R2_STAGING_BUCKET` | the staging bucket name | Repository secret |
| `R2_BUCKET` | the release bucket name | Repository secret |
| `R2_STAGING_ACCESS_KEY_ID` | Token 1 Access Key ID | Environment `release-build`, and again in `gate-alpha` and `gate-release` |
| `R2_STAGING_SECRET_ACCESS_KEY` | Token 1 Secret Access Key | Environment `release-build`, `gate-alpha` and `gate-release` |
| `R2_ACCESS_KEY_ID` | Token 2 Access Key ID | Environments `gate-alpha` and `gate-release` only |
| `R2_SECRET_ACCESS_KEY` | Token 2 Secret Access Key | Environments `gate-alpha` and `gate-release` only |

An environment secret is visible only to jobs that use that environment, which is the point: build jobs never see the
release-bucket token. Also add the Windows signing secrets to `release-build` if you sign (`AZURE_*` or `WIN_CSC_*`).
The build and gate jobs check these names first and list any that are missing, without printing values.

**D. Run it again.** Secrets are read when a job starts, so after adding them open the failed run (Actions > Release >
the run) and click **Re-run failed jobs**. If you changed the code since the tag was pushed, move the tag to the new
commit instead (only safe while nothing has been published):
`git tag -d vX; git push origin :refs/tags/vX; git tag vX; git push origin vX`.

### Dry runs

A pull request that touches the packaging files runs the whole workflow as a dry run: it builds and checks
everything, signs nothing with release secrets, and stages and publishes nothing. To dry-run any branch, use
**Actions > Release > Run workflow**; the box is ticked by default. On a tag ref, untick it to publish that tag.
Do a dry run before the first real run after any change to this file.

### macOS

Off until the variable `CATALASE_BUILD_MAC` is `true`. Do a dry run first: the macOS build has not run on GitHub
runners yet. It builds Apple silicon on `macos-15` and Intel on `macos-15-intel`, each natively, because the Python
backend cannot be cross-compiled. Both need macOS 13 or newer (Electron 45). GitHub is phasing out Intel
runners: `macos-15-intel` is the last x86_64 image and is supported until August 2027, so Intel builds end then.
Change the runner in the matrix when `macos-15-intel` is retired. Unsigned builds work, but the first launch needs right-click > Open, and the app does not update
itself on macOS. Signing and notarization use `release/mac-keychain.sh` with the `MAC_*` and `APPLE_*` secrets.

**"The job was not acquired by Runner of type hosted ... capacity constraints."** This is GitHub failing to hand out a
macOS machine, not a problem in the build. Nothing has started, so re-run the failed job (Re-run failed jobs) a little
later; queues are shortest outside US working hours. If it keeps happening, build Apple silicon on your own Mac
(`CATALASE_MAC_RUNNER_ARM64`, see below).

**One Mac build failing does not stop the others.** The Apple silicon and Intel builds are separate jobs that stage
separately. The gate publishes Windows, Linux and every Mac build that finished, warns about the one that did not, and
the release notes list only the Mac files that exist. The Homebrew cask needs both Macs, so it is updated only when both
were published. Set `CATALASE_MAC_REQUIRED=true` to stop the whole release on any Mac failure instead. Re-running the
failed Mac job after the gate has finished does not add its file to that release; it goes out with the next one.

### macOS on your own Mac

GitHub's macOS runners can be slow to start (the arm64 queue has failed with "job was not acquired" under load).
You can build either installer on a Mac you control by registering it as a self-hosted runner. Everything else is
unchanged: the same `mac` jobs run, stage to the same staging bucket and hand their digest to the same `gate`, so
there is still one publishing path and no signing certificate leaves GitHub's secret store.

**Recommended split: Apple silicon on your Mac, Intel on GitHub.** Each installer needs a native build (the frozen
Python backend cannot be cross-compiled). An Apple silicon Mac (an M-series Mac mini) builds the arm64 installer
natively with no Rosetta and no Intel Python. The Intel installer stays on GitHub's `macos-15-intel` runner, which has
not had the queue problem. That avoids building Intel on Apple silicon: it needs Rosetta and an Intel-capable Python,
and Homebrew does not support its Intel prefix (`/usr/local`) on Apple silicon.

1. **Prepare the Mac.** From a checkout, run `release/mac-runner-setup.sh check` and fix what it lists: the Xcode
   command line tools, the AWS CLI (`brew install awscli`), Python 3.12 for Apple silicon and about 30 GB free.
2. **Register it.** In the repository open Settings > Actions > Runners > New self-hosted runner > macOS and copy the
   token, then run
   `release/mac-runner-setup.sh install --url https://github.com/OWNER/REPO --token <token>`.
   It installs the runner as a LaunchAgent with the label `catalase-mac`. It runs while you are logged in, which code
   signing needs, so keep the Mac awake (`sudo pmset -a sleep 0`), logged in and online during a release.
3. **Point the arm64 build at it.** Set the variable `CATALASE_MAC_RUNNER_ARM64` to `catalase-mac`. Leave
   `CATALASE_MAC_RUNNER_X64` unset to keep Intel on GitHub's runner. Remove the variable to go back to GitHub's runner.
4. Run a dry run (Actions > Release > Run workflow). The first step on your Mac is a check that it has what it needs.

**If GitHub's Intel runner is not an option** (it is being retired: `macos-15-intel` is the last Intel image,
supported until August 2027):
- A second-hand Intel Mac mini as a second runner (`release/mac-runner-setup.sh install ... --labels catalase-mac-x64`,
  then `CATALASE_MAC_RUNNER_X64=catalase-mac-x64`) builds Intel natively with no Rosetta. Install Python 3.12 from
  python.org, no Homebrew needed. macOS 26 is the last release that runs on Intel Macs.
- Building Intel on the Apple silicon Mac works only with Rosetta and a Python that has an x86_64 slice (the python.org
  "macOS 64-bit universal2 installer"; the build script finds it). Some dependencies (cryptography) may then compile
  from source. Check it with `release/mac-runner-setup.sh check --arch x64`. Treat it as a stopgap.

**Security.** A self-hosted runner runs whatever the job checks out, and this repository is public. The workflow skips
the `mac` job for pull requests while any `CATALASE_MAC_RUNNER*` variable is set, but also set Settings > Actions >
General > "Fork pull request workflows" to require approval for all outside collaborators, keep the runner in a runner
group that only this repository can use, and use a Mac that holds nothing else you care about (a build runs repository
code and npm packages with the signing keychain unlocked).

Each job starts from a clean checkout; the npm, pip and Electron download caches in your home folder stay warm, so a
rebuild is much faster than on a fresh GitHub runner.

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

- Suite location: the copy committed at `release/e2e/` (`suite/` holds the Playwright project with its `package-lock.json`,
  `scripts/` the install and uninstall scripts; see `release/e2e/README.md`) is used first and needs no token. Otherwise the
  workflow checks out the separate test repo and needs the secret below. The folder is `suite/`, not `build/`, because the
  repository ignores every `build/` folder.
- Secret `E2E_REPO_TOKEN` (only when the suite is not in `release/e2e/`): a token that can read the test repo.
- Variable `CATALASE_E2E_REPO` (optional): defaults to `betagalmalabs-cyber/catalase-test`.
- Variable `CATALASE_E2E_REQUIRED=true` (recommended once it works): without the token the
  step only warns and the release goes out untested at the UI level; with this set, a
  missing token fails the release.

It runs `npm run test:ci` (everything except `@live-ai`, which needs Ollama and a model, and
`@known-bug` guards; the `discover-*` selector dumps are skipped on CI). A failing test fails the release,
so tag a test `@known-bug` while its app bug is open. The suite pins one worker and takes about 45 minutes on a developer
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
