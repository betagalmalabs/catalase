"""A failed OpenRouter fetch must not be cached as "no models" (F1)."""
from __future__ import annotations

import json
import time

import httpx
import pytest

import openrouter_discovery as od


@pytest.fixture(autouse=True)
def _cache_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(od, "CACHE_PATH", tmp_path / "openrouter_cache.json")


def _write_cache(models, age_seconds=0):
    od.CACHE_PATH.write_text(json.dumps({"fetched_at": time.time() - age_seconds, "models": models}))


@pytest.mark.asyncio
async def test_failed_fetch_is_not_cached(monkeypatch):
    async def failing(**_):
        return None

    monkeypatch.setattr(od, "_fetch_openrouter_models", failing)
    assert await od.get_openrouter_models() == []
    assert not od.CACHE_PATH.exists()


@pytest.mark.asyncio
async def test_next_request_retries_after_a_failure(monkeypatch):
    results = iter([None, [{"id": "a/b", "name": "B"}]])

    async def fake(**_):
        return next(results)

    monkeypatch.setattr(od, "_fetch_openrouter_models", fake)
    assert await od.get_openrouter_models() == []
    assert await od.get_openrouter_models() == [{"id": "a/b", "name": "B"}]


@pytest.mark.asyncio
async def test_empty_cache_left_by_older_builds_is_ignored(monkeypatch):
    _write_cache([])

    async def fake(**_):
        return [{"id": "x/y", "name": "Y"}]

    monkeypatch.setattr(od, "_fetch_openrouter_models", fake)
    assert [m["id"] for m in await od.get_openrouter_models()] == ["x/y"]


@pytest.mark.asyncio
async def test_expired_cache_is_served_when_refresh_fails(monkeypatch):
    _write_cache([{"id": "old/model", "name": "Old"}], age_seconds=od.CACHE_MAX_AGE_SECONDS + 60)

    async def failing(**_):
        return None

    monkeypatch.setattr(od, "_fetch_openrouter_models", failing)
    assert [m["id"] for m in await od.get_openrouter_models()] == ["old/model"]


@pytest.mark.asyncio
async def test_any_http_error_is_a_failure_not_a_crash(monkeypatch):
    class Boom:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def get(self, *_a, **_k):
            raise httpx.ReadError("connection reset")

    monkeypatch.setattr(od.httpx, "AsyncClient", lambda **_: Boom())
    assert await od._fetch_openrouter_models() is None
    assert await od.fetch_openrouter_models() == []
