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

`.github/workflows/release.yml`: version check and tests, Windows installer,
Linux AppImage + deb + rpm (with a live `/health` check of the packaged backend),
then **publishes to the gate** (`release/publish-r2.sh`: installers and
blockmaps first, update feeds last) and drafts a GitHub release that carries the release notes
(`release/RELEASE_NOTES_<version>.md`, required: the job fails without it) and `SHA256SUMS.txt` only. Releases are
gated, so installers are never attached to GitHub: a public asset would bypass the gate, and the job fails if anything
else is about to be attached. An alpha publishes straight away; beta, rc and
stable wait for approval (the `gate-release` environment).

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
  artifacts (the workflow stages them in the private bucket instead) and never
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
