"""Remote-catalog merge behavior (model_catalog.get_catalog).

REMOTE_CATALOG_URL is now live (catalase.dev/models/catalog.json), so the
merge path runs in production, not just behind a stub. Every test here
points the module at a fake URL and a temp cache — the suite must never
touch the real endpoint."""
from __future__ import annotations

import pytest

import model_catalog as mc


@pytest.fixture(autouse=True)
def _remote_to_fake(tmp_path, monkeypatch):
    monkeypatch.setattr(mc, "REMOTE_CATALOG_URL", "https://catalog.example.test/catalog.json")
    monkeypatch.setattr(mc, "CACHE_PATH", tmp_path / "catalog_cache.json")


def _seed_cache(models_json: str):
    import time

    mc.CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    mc.CACHE_PATH.write_text(
        '{"schema_version": 1, "models": %s, "fetched_at": %f, "etag": null}' % (models_json, time.time())
    )


@pytest.mark.asyncio
async def test_remote_only_entries_are_appended(monkeypatch):
    _seed_cache('[{"id": "zhipu/glm-5-3", "display_name": "GLM-5.3", "provider": "zhipu", "group": "Cloud (API Key)"}]')
    merged = await mc.get_catalog()
    ids = [m["id"] for m in merged]
    assert "zhipu/glm-5-3" in ids
    # Baseline entries still present, unchanged in front of the appended one.
    assert ids.index("anthropic/claude-opus-5-5") < ids.index("zhipu/glm-5-3")


@pytest.mark.asyncio
async def test_baseline_wins_on_id_collision(monkeypatch):
    """A remote catalog edit must never silently reprice an already-shipped
    model — pinned pricing is the whole reason the merge is baseline-first."""
    collision = [{"id": "anthropic/claude-opus-5-5", "display_name": "Claude Opus 5.5", "provider": "anthropic", "group": "Cloud (API Key)", "price_per_1k_input": 9.99}]
    _seed_cache(mc.json.dumps(collision))
    merged = await mc.get_catalog()
    entry = next(m for m in merged if m["id"] == "anthropic/claude-opus-5-5")
    assert entry["price_per_1k_input"] == 0.004  # baseline pinned price, not 9.99


@pytest.mark.asyncio
async def test_failed_fetch_degrades_to_baseline(monkeypatch):
    async def failing():
        return None

    monkeypatch.setattr(mc, "_fetch_remote_catalog", failing)
    merged = await mc.get_catalog()
    assert merged == mc._load_baseline()


@pytest.mark.asyncio
async def test_unreadable_baseline_degrades_to_empty_not_500(monkeypatch):
    """Found live 2026-11-27: the packaged exe 500'd every /models/catalog
    call because the PyInstaller freeze never bundled the baseline JSON —
    _load_baseline raised FileNotFoundError out of get_catalog. A broken
    bundle must degrade to [] (the renderer keeps its seed rows) instead of
    erroring the endpoint."""
    monkeypatch.setattr(mc, "_BASELINE_PATH", mc.CACHE_PATH.parent / "does-not-exist.json")
    assert await mc.get_catalog() == []


def test_freeze_spec_bundles_the_baseline_json():
    """The freeze guard for the bug above: build_ai_backend.py must carry an
    --add-data entry for data/model_catalog_baseline.json. PyInstaller only
    bundles what's listed or statically imported — model_catalog reads the
    JSON as a data file at runtime, so without this flag every packaged
    release 500s /models/catalog while every source run works, which is
    exactly the split that let the bug ship through three alphas."""
    spec = (mc.Path(mc.__file__).parent / "build_ai_backend.py").read_text(encoding="utf-8")
    assert "model_catalog_baseline.json" in spec
    assert "--add-data" in spec


@pytest.mark.asyncio
async def test_stale_cache_is_refetched(monkeypatch):

    mc.CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    mc.CACHE_PATH.write_text('{"schema_version": 1, "models": [], "fetched_at": 0, "etag": null}')
    called = {"n": 0}

    async def fake_fetch():
        called["n"] += 1
        return [{"id": "remote/new-model", "display_name": "New", "provider": "zhipu", "group": "Cloud (API Key)"}]

    monkeypatch.setattr(mc, "_fetch_remote_catalog", fake_fetch)
    merged = await mc.get_catalog()
    assert called["n"] == 1
    assert any(m["id"] == "remote/new-model" for m in merged)
