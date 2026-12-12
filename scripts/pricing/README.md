# Model pricing

`packages/ai-backend/data/pricing.json` is the only place model prices live.
`cost_tracker.py` loads it at startup; the budget cap is enforced against it, so
a wrong number silently enforces the wrong limit.

- **Unit:** USD per 1K *output* tokens (`output_per_1k`). The meter counts output
  tokens only. `input_per_1k` is recorded for reference and is not metered yet.
- **Statuses:** `active` (refreshed automatically, needs a `litellm_key`),
  `free` / `subscription` (priced at 0 on purpose), `estimate` (no published
  rate, e.g. `openrouter/auto`), `discontinued` (kept so a stale selection is not
  metered as free). Only `active` models are ever rewritten by the job.
- **If the file is missing or invalid the backend refuses to start.** That is
  deliberate: a missing price is metered as $0.00 and the cap would never fire.

## How it stays current

`.github/workflows/pricing-refresh.yml` runs weekly (and on demand). It runs
`update-pricing.mjs`, which reads LiteLLM's published price file, rewrites the
file, and opens **one pull request** for a person to review. It never pushes to
the default branch. Safeguards: exact-key lookup only, any single change over
10x is refused, `last_verified` moves only when every active model was
confirmed, and the run fails when a model needs a human. `scheduled-checks.yml`
opens an issue if the file is still older than `max_age_days` (90).

Repo setting required once: Settings > Actions > General > "Allow GitHub Actions
to create and approve pull requests".

## New-model watch

The same weekly run lists models that the vendors Catalase supports (Anthropic,
OpenAI, Google, Z.ai, xAI) or that are worth knowing about (Amazon, which has no
direct provider here) have shipped since the last review. They appear in the pull
request body with their price and a paste-ready `pricing.json` entry. Nothing is
added automatically. `watch.json` holds the vendor list, the ignore patterns and
`seen`, the list of upstream keys already reviewed; merging the pull request
marks the new ones reviewed, and until then they reappear every week. To change
the vendors or patterns, edit `watch.json` and re-seed with
`node scripts/pricing/update-pricing.mjs --seed-watch`.

## Adding a model

Which route a model takes decides what you have to do:

| The model is... | What to do |
| --- | --- |
| Served through OpenRouter | Nothing for it to appear: the picker lists OpenRouter's live catalog. It is metered at the `openrouter/auto` estimate until you add `openrouter/<vendor>/<model>` to `pricing.json`. |
| From a provider Catalase already supports | Add it to the model catalog (`data/model_catalog_baseline.json`, and the website repo's `catalase-site/models/catalog.json` for users without a release), **and** to `pricing.json`. The pricing file ships in the app, so a catalog-only addition is metered at $0 until the next release. |
| From a provider Catalase has no support for (for example Bedrock) | Needs code: a prefix in `litellm_adapter.PROVIDER_PREFIXES`, a key slot in Settings, a key test, then the two steps above. |

For `pricing.json`: add an entry with `status: "active"`, `output_per_1k`, and the
exact `litellm_key` from LiteLLM's file (the weekly pull request prints one ready
to paste). Use the same id the catalog sends. Run the tests from the repo root:

    node --test scripts/pricing/update-pricing.test.mjs scripts/pricing/new-models.test.mjs
    python -m pytest packages/ai-backend/tests/test_pricing_file.py

They fail if a model offered by the picker or listed in the catalog has no price,
or if the catalog's own price fields drift from `pricing.json` (the weekly job
rewrites those). Run the updater by hand with
`node scripts/pricing/update-pricing.mjs --dry-run`.
