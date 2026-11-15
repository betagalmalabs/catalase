"""Covers TODO.md Phase 1, "Marketplace: Model Catalog"."""
from __future__ import annotations

import pytest

import marketplace
from marketplace import CATALOG, list_models, listing_to_dict
from system_profile import FIT_NOT_RECOMMENDED, FIT_PREFERRED, HardwareProfile


@pytest.fixture(autouse=True)
def _no_discovered_models(monkeypatch, tmp_path):
    # These tests assert against a curated-catalog-only world. Without this,
    # they'd pick up whatever is actually sitting in this machine's real
    # ~/.catalase/marketplace_cache.json (e.g. after a real "Refresh
    # catalog" run), making pass/fail depend on machine state instead of
    # code -- monkeypatch load_cache() to "no cache" for every test in this
    # file, the same isolation model_discovery.py's own tests already use.
    monkeypatch.setattr("model_discovery.load_cache", lambda: None)
    # Same isolation for the custom-catalog file (custom entries + hidden
    # ids) added alongside model_discovery's cache -- without this, these
    # tests would also depend on whatever's in this machine's real
    # ~/.catalase/custom_catalog.json (e.g. a curated entry hidden via the
    # Marketplace panel would silently vanish from these assertions).
    monkeypatch.setattr(marketplace, "CUSTOM_CATALOG_PATH", tmp_path / "custom_catalog.json")


def _idle_powerful_machine() -> HardwareProfile:
    return HardwareProfile(
        total_ram_gb=64, available_ram_gb=60, gpu_name="RTX 4090", total_vram_gb=24, available_vram_gb=22, is_ssd=True
    )


def _tiny_machine() -> HardwareProfile:
    return HardwareProfile(
        total_ram_gb=4, available_ram_gb=2, gpu_name=None, total_vram_gb=None, available_vram_gb=None, is_ssd=False
    )


def test_catalog_ids_are_unique():
    ids = [m.id for m in CATALOG]
    assert len(ids) == len(set(ids))


def test_list_models_returns_one_listing_per_catalog_entry():
    listings = list_models(profile=_idle_powerful_machine())
    assert len(listings) == len(CATALOG)


def test_powerful_idle_machine_gets_at_least_one_preferred_model():
    listings = list_models(profile=_idle_powerful_machine())
    assert any(listing.fit == FIT_PREFERRED for listing in listings)


def test_tiny_machine_flags_the_70b_model_not_recommended():
    listings = list_models(profile=_tiny_machine())
    seventy_b = next(listing for listing in listings if listing.model.id == "llama3.1-70b")
    assert seventy_b.fit == FIT_NOT_RECOMMENDED


def test_installed_flag_reflects_ollama_tags_present():
    listings = list_models(installed_tags={"qwen2.5-coder:7b"}, profile=_idle_powerful_machine())
    coder_7b = next(listing for listing in listings if listing.model.id == "qwen2.5-coder-7b")
    mistral = next(listing for listing in listings if listing.model.id == "mistral-7b")
    assert coder_7b.installed is True
    assert mistral.installed is False


def test_listing_to_dict_has_expected_shape():
    listings = list_models(profile=_idle_powerful_machine())
    d = listing_to_dict(listings[0])
    # source/verified/recommended_quant_match added for the dynamic catalog
    # (model_discovery.py) -- a curated entry (listings[0] here) still gets
    # them, just with their defaults (source="curated", verified=True,
    # recommended_quant_match=False since that flag only ever applies to
    # non-curated entries).
    assert set(d.keys()) == {
        "id", "name", "ollama_tag", "description", "size_gb", "tags", "fit", "fit_reason", "installed",
        "source", "verified", "hidden", "recommended_quant_match",
    }
    assert isinstance(d["fit_reason"], str) and d["fit_reason"]
    assert d["source"] == "curated"
    assert d["verified"] is True
    assert d["recommended_quant_match"] is False


def test_classification_failure_degrades_to_unknown_not_crash(monkeypatch):
    def _boom(*args, **kwargs):
        raise RuntimeError("simulated detection failure")

    monkeypatch.setattr(marketplace, "classify_fit", _boom)
    listings = list_models(profile=_idle_powerful_machine())
    assert len(listings) == len(CATALOG)
    assert all(listing.fit == "unknown" for listing in listings)


def test_list_models_defaults_to_live_detect_hardware_when_no_profile_given(monkeypatch):
    called = {}

    def _fake_detect():
        called["yes"] = True
        return _idle_powerful_machine()

    monkeypatch.setattr(marketplace, "detect_hardware", _fake_detect)
    list_models()
    assert called.get("yes") is True


def test_installed_uncataloged_model_is_synthesized_not_hidden():
    listings = list_models(installed_tags={"gemma3:4b"}, profile=_idle_powerful_machine())
    assert len(listings) == len(CATALOG) + 1
    synthesized = next(listing for listing in listings if listing.model.ollama_tag == "gemma3:4b")
    assert synthesized.installed is True
    assert synthesized.fit == "unknown"


def test_installed_uncataloged_model_not_duplicated_when_tag_matches_catalog():
    listings = list_models(installed_tags={"mistral:7b"}, profile=_idle_powerful_machine())
    assert len(listings) == len(CATALOG)
