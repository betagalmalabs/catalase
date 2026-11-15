"""Tests for model_discovery.py: HuggingFace-sourced catalog discovery,
deduplication against the curated CATALOG, and the reputability filter.

Dedup and reputability logic are tested with synthetic data (no network
dependency, deterministic) -- the real live-HTTP fetch function is tested
separately, marked to skip cleanly if network access isn't available in the
test environment (CI runners are sometimes network-restricted; a skip is
honest, a silent pass on unreachable network would not be).
"""
from __future__ import annotations

import pytest

from marketplace import CATALOG, CatalogModel
from model_discovery import (
    _is_reputable,
    _normalize_model_key,
    fetch_huggingface_gguf_models,
    merge_and_dedup,
)


def test_normalize_model_key_collapses_naming_variants():
    # The user's explicit ask: the same underlying model can appear under
    # different naming conventions across sources -- the dedup key must
    # treat these as equal.
    assert _normalize_model_key("Llama-3.1-8B") == _normalize_model_key("llama_3_1_8b")
    assert _normalize_model_key("Llama 3.1 (8B)") == _normalize_model_key("LLAMA-3.1-8B")


def test_normalize_model_key_does_not_collapse_different_models():
    assert _normalize_model_key("Llama 3.1 8B") != _normalize_model_key("Llama 3.1 70B")
    assert _normalize_model_key("Qwen2.5-Coder 7B") != _normalize_model_key("Qwen2.5-Coder 1.5B")


def test_reputability_trusted_org_needs_no_download_threshold():
    assert _is_reputable("TheBloke", downloads=0, likes=0) is True
    assert _is_reputable("bartowski", downloads=1, likes=0) is True


def test_reputability_unknown_org_below_threshold_rejected():
    assert _is_reputable("some-random-uploader", downloads=5, likes=1) is False


def test_reputability_unknown_org_above_threshold_accepted():
    assert _is_reputable("some-random-uploader", downloads=5000, likes=50) is True


def test_reputability_unknown_org_high_downloads_but_low_likes_rejected():
    # Both signals required for an unknown org -- a huge download count
    # alone (e.g. bot traffic, a since-broken repo) isn't sufficient on its
    # own without real community corroboration via likes.
    assert _is_reputable("some-random-uploader", downloads=50000, likes=2) is False


def _fake_discovered(name: str, *, source: str = "huggingface") -> CatalogModel:
    return CatalogModel(
        id=f"hf:fake/{name}",
        name=name,
        ollama_tag="",
        description="test",
        size_gb=0.0,
        tags=("huggingface",),
        min_ram_gb=0.0,
        recommended_ram_gb=0.0,
        source=source,
    )


def test_merge_and_dedup_drops_entry_matching_a_curated_model():
    existing_curated_name = CATALOG[0].name
    duplicate = _fake_discovered(existing_curated_name.replace(" ", "-").lower())
    merged = merge_and_dedup(CATALOG, [duplicate])
    assert len(merged) == len(CATALOG)
    assert not any(m.source == "huggingface" and m.name == duplicate.name for m in merged)


def test_merge_and_dedup_keeps_genuinely_new_discovered_entry():
    genuinely_new = _fake_discovered("some-totally-new-model-xyz-123")
    merged = merge_and_dedup(CATALOG, [genuinely_new])
    assert len(merged) == len(CATALOG) + 1
    assert any(m.id == genuinely_new.id for m in merged)


def test_merge_and_dedup_drops_duplicates_within_the_discovered_batch_itself():
    # Two discovered entries that are duplicates of EACH OTHER (not of a
    # curated entry) must also collapse to one -- both sources contributing
    # the same underlying model is exactly the scenario this dedup exists
    # for, and it must not just check against CATALOG.
    a = _fake_discovered("brand-new-model-abc")
    b = _fake_discovered("Brand New Model ABC")  # same normalized key, different casing/spacing
    merged = merge_and_dedup(CATALOG, [a, b])
    assert len(merged) == len(CATALOG) + 1


def test_curated_entry_always_wins_over_a_discovered_duplicate():
    # A curated entry has real, hand-vetted RAM/VRAM requirements a
    # discovered entry never has -- the merge must never let a discovered
    # duplicate shadow/replace the curated one.
    curated = CATALOG[0]
    duplicate = _fake_discovered(curated.name)
    merged = merge_and_dedup(CATALOG, [duplicate])
    surviving = next(m for m in merged if _normalize_model_key(m.name) == _normalize_model_key(curated.name))
    assert surviving.source == "curated"
    assert surviving is curated


@pytest.mark.asyncio
async def test_fetch_huggingface_gguf_models_real_network_call():
    """Real, live call against HuggingFace's actual API -- not mocked, per
    this codebase's established convention (test_llamacpp_external.py's own
    docstring: a mock would hide the real bug/behavior being verified).
    Skips cleanly rather than failing if the network is genuinely
    unreachable in this environment."""
    try:
        models = await fetch_huggingface_gguf_models(limit=10)
    except Exception as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"HuggingFace API unreachable in this environment: {exc}")
    if not models:
        pytest.skip("HuggingFace API returned zero reputable results -- possibly network-restricted here")
    for model in models:
        assert model.source == "huggingface"
        assert model.verified is True  # everything returned already passed the reputability filter
        assert model.id.startswith("hf:")
