"""Covers Item 3 of the pre-1.0.11-ship review: adding/hiding Marketplace
catalog entries via ~/.catalase/custom_catalog.json (marketplace.py's
load_custom_catalog/save_custom_catalog/find_model_by_id, and main.py's
/marketplace/custom, /marketplace/hide, /marketplace/unhide routes).

Real file I/O against a monkeypatched CUSTOM_CATALOG_PATH pointed at a
pytest tmp_path -- same isolation convention test_marketplace.py already
uses for model_discovery's cache path, applied here for the new file.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import main
import marketplace
from marketplace import find_model_by_id, list_models
from system_profile import HardwareProfile


@pytest.fixture(autouse=True)
def _isolated_custom_catalog(tmp_path, monkeypatch):
    monkeypatch.setattr(marketplace, "CUSTOM_CATALOG_PATH", tmp_path / "custom_catalog.json")
    # Same isolation as test_marketplace.py -- these tests must not pick up
    # whatever is actually in this machine's real discovery cache.
    monkeypatch.setattr("model_discovery.load_cache", lambda: None)


def _profile() -> HardwareProfile:
    return HardwareProfile(
        total_ram_gb=32, available_ram_gb=28, gpu_name=None, total_vram_gb=None, available_vram_gb=None, is_ssd=True
    )


def test_load_custom_catalog_defaults_to_empty_when_no_file_exists():
    data = marketplace.load_custom_catalog()
    assert data == {"custom_entries": [], "hidden_ids": []}


def test_save_then_load_round_trips_real_data():
    marketplace.save_custom_catalog({"custom_entries": [{"id": "custom:foo:bar", "name": "Foo", "ollama_tag": "foo:bar", "description": ""}], "hidden_ids": ["gemma4-e2b"]})
    data = marketplace.load_custom_catalog()
    assert data["custom_entries"][0]["ollama_tag"] == "foo:bar"
    assert data["hidden_ids"] == ["gemma4-e2b"]


def test_custom_entry_appears_in_list_models_with_source_custom_and_unverified():
    marketplace.save_custom_catalog({
        "custom_entries": [{"id": "custom:my-model:latest", "name": "My Model", "ollama_tag": "my-model:latest", "description": "test"}],
        "hidden_ids": [],
    })
    listings = list_models(profile=_profile())
    custom = next((item for item in listings if item.model.id == "custom:my-model:latest"), None)
    assert custom is not None
    assert custom.model.source == "custom"
    assert custom.model.verified is False


def test_hidden_id_is_absent_from_list_models_regardless_of_source():
    # A curated id (from marketplace.CATALOG) hidden via hidden_ids must not
    # appear, proving hiding applies to ANY source, not just custom entries.
    curated_id = marketplace.CATALOG[0].id
    marketplace.save_custom_catalog({"custom_entries": [], "hidden_ids": [curated_id]})
    listings = list_models(profile=_profile())
    assert all(item.model.id != curated_id for item in listings)


def test_find_model_by_id_finds_a_custom_entry_a_raw_catalog_scan_would_miss():
    marketplace.save_custom_catalog({
        "custom_entries": [{"id": "custom:my-model:latest", "name": "My Model", "ollama_tag": "my-model:latest", "description": ""}],
        "hidden_ids": [],
    })
    assert not any(m.id == "custom:my-model:latest" for m in marketplace.CATALOG)  # sanity: genuinely not in raw CATALOG
    found = find_model_by_id("custom:my-model:latest", profile=_profile())
    assert found is not None
    assert found.ollama_tag == "my-model:latest"


def test_find_model_by_id_returns_none_for_a_hidden_entry():
    curated_id = marketplace.CATALOG[0].id
    marketplace.save_custom_catalog({"custom_entries": [], "hidden_ids": [curated_id]})
    assert find_model_by_id(curated_id, profile=_profile()) is None


def _client():
    return TestClient(main.app)


def test_add_custom_route_persists_and_replaces_on_resubmit():
    resp = _client().post("/marketplace/custom", json={"ollama_tag": "my-model:latest", "name": "My Model"})
    assert resp.status_code == 200
    entry_id = resp.json()["id"]
    assert entry_id == "custom:my-model:latest"

    # Resubmitting the same ollama_tag replaces, not duplicates.
    _client().post("/marketplace/custom", json={"ollama_tag": "my-model:latest", "name": "Renamed"})
    data = marketplace.load_custom_catalog()
    matching = [e for e in data["custom_entries"] if e["id"] == entry_id]
    assert len(matching) == 1
    assert matching[0]["name"] == "Renamed"


def test_add_custom_route_requires_ollama_tag():
    resp = _client().post("/marketplace/custom", json={"name": "No tag"})
    assert resp.status_code == 400


def test_remove_custom_route_deletes_the_entry():
    _client().post("/marketplace/custom", json={"ollama_tag": "my-model:latest"})
    resp = _client().delete("/marketplace/custom/custom:my-model:latest")
    assert resp.status_code == 200
    data = marketplace.load_custom_catalog()
    assert data["custom_entries"] == []


def test_hide_then_unhide_route_round_trips():
    curated_id = marketplace.CATALOG[0].id
    resp = _client().post(f"/marketplace/hide/{curated_id}")
    assert resp.status_code == 200
    assert curated_id in marketplace.load_custom_catalog()["hidden_ids"]

    resp = _client().post(f"/marketplace/unhide/{curated_id}")
    assert resp.status_code == 200
    assert curated_id not in marketplace.load_custom_catalog()["hidden_ids"]


def test_hide_route_is_idempotent_not_a_growing_duplicate_list():
    curated_id = marketplace.CATALOG[0].id
    _client().post(f"/marketplace/hide/{curated_id}")
    _client().post(f"/marketplace/hide/{curated_id}")
    hidden = marketplace.load_custom_catalog()["hidden_ids"]
    assert hidden.count(curated_id) == 1


def test_install_route_finds_a_custom_entry_not_just_raw_catalog(monkeypatch):
    """Regression test for the required fix found 2026-09-26: the install
    route previously scanned only the raw curated CATALOG tuple, so a
    custom (or discovered) entry always 404'd even when visibly listed as
    installable. The route itself must locate the model -- the underlying
    pull can still fail/degrade gracefully if Ollama isn't reachable in the
    test environment, matching every other install-route test's tolerance
    for that; this test only asserts the route does NOT 404."""
    _client().post("/marketplace/custom", json={"ollama_tag": "my-model:latest", "name": "My Model"})

    async def fake_list_models():
        return []

    async def fake_pull_model(tag):
        yield {"status": "success"}

    monkeypatch.setattr(main.ollama, "list_models", fake_list_models)
    monkeypatch.setattr(main.ollama, "pull_model", fake_pull_model)

    resp = _client().get("/marketplace/models/custom:my-model:latest/install")
    assert resp.status_code == 200  # NOT 404 -- the real regression this test guards against
