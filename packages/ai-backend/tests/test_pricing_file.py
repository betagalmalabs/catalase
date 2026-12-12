"""data/pricing.json is what the budget cap is enforced against, so these
tests pin the properties that keep it from silently enforcing a wrong limit:
it must load or refuse to start (never a partial table), and it must price
every model the backend can actually fall back to."""
import json
import math
from pathlib import Path

import pytest

import cost_tracker
from cost_tracker import PricingFileError, load_pricing


def _good():
    return {
        "schema_version": 1,
        "unit": "usd_per_1k_output_tokens",
        "last_verified": "2026-12-11",
        "max_age_days": 90,
        "models": {"anthropic/x": {"output_per_1k": 0.01, "status": "active"}},
    }


def _write(tmp_path, doc, raw=None):
    p = tmp_path / "pricing.json"
    p.write_text(raw if raw is not None else json.dumps(doc), encoding="utf-8")
    return p


def test_the_shipped_file_loads_and_feeds_the_module_constants():
    doc = load_pricing()
    assert cost_tracker.PRICE_PER_1K_TOKENS == {
        name: float(e["output_per_1k"]) for name, e in doc["models"].items()
    }
    assert cost_tracker.PRICE_TABLE_LAST_VERIFIED == doc["last_verified"]
    assert cost_tracker.PRICE_TABLE_MAX_AGE_DAYS == doc["max_age_days"]


def test_every_model_in_the_fallback_chain_is_priced_above_zero_unless_flat_fee():
    """A model missing from the table is metered at $0.00, so the cap never
    fires for it. Flat-fee/subscription models are the only legitimate zeros."""
    from litellm_adapter import FALLBACK_CHAIN

    models = load_pricing()["models"]
    for name in FALLBACK_CHAIN:
        assert name in models, f"{name} is in FALLBACK_CHAIN but not in pricing.json"
        entry = models[name]
        if entry["status"] not in ("subscription", "free"):
            assert entry["output_per_1k"] > 0, f"{name} is metered as free"


def test_no_active_model_is_priced_at_zero():
    for name, entry in load_pricing()["models"].items():
        if entry["status"] == "active":
            assert entry["output_per_1k"] > 0, f"{name} is active but priced at 0"


def test_age_helpers_follow_the_file():
    assert cost_tracker.price_table_age_days(cost_tracker.PRICE_TABLE_LAST_VERIFIED) == 0
    assert not cost_tracker.price_table_is_stale(cost_tracker.PRICE_TABLE_LAST_VERIFIED)
    assert cost_tracker.price_table_is_stale("2099-01-01")


def test_a_valid_file_is_accepted(tmp_path):
    assert load_pricing(_write(tmp_path, _good()))["models"]["anthropic/x"]["output_per_1k"] == 0.01


def test_missing_file_refuses_to_start(tmp_path):
    with pytest.raises(PricingFileError, match="not found"):
        load_pricing(tmp_path / "nope.json")


def test_malformed_json_refuses_to_start(tmp_path):
    with pytest.raises(PricingFileError, match="unreadable"):
        load_pricing(_write(tmp_path, None, raw="{ not json"))


@pytest.mark.parametrize(
    "mutate, match",
    [
        (lambda d: d.update(schema_version=2), "schema_version"),
        (lambda d: d.update(unit="usd_per_1m_tokens"), "unit"),
        (lambda d: d.update(last_verified="yesterday"), "last_verified"),
        (lambda d: d.pop("last_verified"), "last_verified"),
        (lambda d: d.update(max_age_days=0), "max_age_days"),
        (lambda d: d.update(max_age_days=True), "max_age_days"),
        (lambda d: d.update(models={}), "models"),
        (lambda d: d["models"]["anthropic/x"].update(output_per_1k=-0.01), "output_per_1k"),
        (lambda d: d["models"]["anthropic/x"].update(output_per_1k="0.01"), "output_per_1k"),
        (lambda d: d["models"]["anthropic/x"].update(output_per_1k=True), "output_per_1k"),
        (lambda d: d["models"]["anthropic/x"].pop("output_per_1k"), "output_per_1k"),
        (lambda d: d["models"].update({"anthropic/y": "oops"}), "anthropic/y"),
    ],
)
def test_invalid_files_refuse_to_start(tmp_path, mutate, match):
    doc = _good()
    mutate(doc)
    with pytest.raises(PricingFileError, match=match):
        load_pricing(_write(tmp_path, doc))


@pytest.mark.parametrize("bad", ["NaN", "Infinity", "-Infinity"])
def test_non_finite_prices_are_rejected(tmp_path, bad):
    """Python's json.loads accepts these literals; a NaN price would make every
    cost comparison False and the cap would never trigger."""
    raw = json.dumps(_good()).replace("0.01", bad)
    assert not math.isfinite(json.loads(raw)["models"]["anthropic/x"]["output_per_1k"])
    with pytest.raises(PricingFileError, match="output_per_1k"):
        load_pricing(_write(tmp_path, None, raw=raw))


CATALOG_BASELINE = Path(cost_tracker.PRICING_PATH).parent / "model_catalog_baseline.json"
# Statuses whose catalog price fields are not meant to equal pricing.json.
_NOT_SYNCED = {"free", "subscription", "estimate"}


def _catalog_models():
    return json.loads(CATALOG_BASELINE.read_text(encoding="utf-8"))["models"]


def test_every_model_in_the_bundled_catalog_has_a_price():
    """The picker offers whatever the catalog lists, and a model with no entry
    here is metered at $0.00, so the budget cap never fires for it. Local
    (Ollama) models are free by definition and are exempt."""
    priced = load_pricing()["models"]
    missing = [m["id"] for m in _catalog_models() if m["provider"] != "ollama" and m["id"] not in priced]
    assert missing == [], f"add these to data/pricing.json: {missing}"


def test_catalog_price_fields_agree_with_pricing_json():
    """The catalog repeats prices (nothing reads them today). Two copies that
    drift is how Opus 4.7 ended up listed at three times its real price.
    scripts/pricing/update-pricing.mjs rewrites them from pricing.json."""
    priced = load_pricing()["models"]
    drift = []
    for m in _catalog_models():
        entry = priced.get(m["id"])
        if not entry or entry["status"] in _NOT_SYNCED:
            continue
        for field, key in (("price_per_1k_input", "input_per_1k"), ("price_per_1k_output", "output_per_1k")):
            if field in m and key in entry and abs(m[field] - entry[key]) > 1e-12:
                drift.append(f"{m['id']}.{field}: catalog {m[field]} vs pricing.json {entry[key]}")
    assert drift == [], "\n".join(drift)
