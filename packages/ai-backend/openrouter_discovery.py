"""Real OpenRouter model catalog for the Cloud (API Key) model selector.

Before this module, the only OpenRouter entry Catalase ever offered was a
single hardcoded `openrouter/auto` id in the renderer's modelSelector.js --
no fetch of OpenRouter's real catalog existed anywhere. This mirrors
model_discovery.py's own fetch/cache/degrade conventions exactly (separate
cache file, since this is a different domain -- cloud API-routable model
ids, not local-install GGUF discovery -- and conflating the two under one
cache blob would make either one harder to reason about independently).

OpenRouter's /api/v1/models endpoint is public and unauthenticated (per
OpenRouter's own docs), so no API key is needed just to list what's
available -- a key is only needed to actually call a model through it,
exactly like the existing openrouter/auto entry already assumes.
"""
from __future__ import annotations

import json
import time
from pathlib import Path

import httpx

OPENROUTER_API_BASE = "https://openrouter.ai/api/v1/models"
# v2: v1 caches were truncated to the first 100 models (OpenRouter lists 300+),
# so a v1 file must not be reused or users would keep seeing the short list
# for up to 24h after upgrading.
CACHE_PATH = Path.home() / ".catalase" / "openrouter_cache_v2.json"
CACHE_MAX_AGE_SECONDS = 24 * 60 * 60  # 24h, matches model_discovery.py's convention


async def _fetch_openrouter_models(*, limit: int | None = None) -> list[dict] | None:
    """Queries OpenRouter's real, public /models endpoint. Returns None when
    the fetch FAILED (any network or HTTP error, or an unreadable body) so the
    caller can tell a failure from a genuinely empty catalog -- the two used
    to look identical, and a single failed fetch was then cached as "no
    models" for 24 hours."""
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(OPENROUTER_API_BASE)
            resp.raise_for_status()
            data = resp.json()
    except (httpx.HTTPError, ValueError):
        return None
    if not isinstance(data, dict):
        return None

    entries = data.get("data") or []
    models: list[dict] = []
    for entry in entries if limit is None else entries[:limit]:
        model_id = entry.get("id")
        if not model_id:
            continue
        pricing = entry.get("pricing") or {}
        models.append(
            {
                "id": model_id,
                "name": entry.get("name") or model_id,
                "context_length": entry.get("context_length"),
                "pricing_prompt": pricing.get("prompt"),
                "pricing_completion": pricing.get("completion"),
            }
        )
    # Alphabetical by display name: the API's own order is by recency, which
    # makes a 300-row picker unscannable and changes between fetches.
    models.sort(key=lambda m: str(m["name"]).lower())
    return models


async def fetch_openrouter_models(*, limit: int | None = None) -> list[dict]:
    """Degrades to an empty list on any failure -- an unreachable OpenRouter
    must never break model selection, it should just mean no extra entries
    beyond the always-present openrouter/auto fallback the renderer keeps
    regardless of what this returns."""
    return await _fetch_openrouter_models(limit=limit) or []


def load_cache(*, allow_stale: bool = False) -> list[dict] | None:
    """Returns cached models, or None if no usable cache exists/is
    corrupt -- same shape and degrade convention as model_discovery.py's
    load_cache(). An EMPTY cached list is never usable (it can only be left
    over from a failed fetch), and a cache older than the TTL is returned
    only when allow_stale is set (the fallback when a refresh fails)."""
    try:
        raw = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return None
    fetched_at = raw.get("fetched_at")
    if not isinstance(fetched_at, (int, float)):
        return None
    if not allow_stale and time.time() - fetched_at > CACHE_MAX_AGE_SECONDS:
        return None
    models = raw.get("models")
    if not isinstance(models, list) or not models:
        return None
    return models


def save_cache(models: list[dict]) -> None:
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {"fetched_at": time.time(), "models": models}
    CACHE_PATH.write_text(json.dumps(payload), encoding="utf-8")


async def get_openrouter_models() -> list[dict]:
    """Cache-first accessor: returns a fresh cache if one exists, else
    fetches, caches, and returns the live result. If the fetch fails, an
    expired cache is better than nothing; a failed or empty result is never
    cached, so the next request tries again instead of serving "no models"
    for a day. This is the function main.py's route should call -- callers
    never need to know whether the result came from cache or a live fetch."""
    cached = load_cache()
    if cached is not None:
        return cached
    models = await _fetch_openrouter_models()
    if models:
        save_cache(models)
        return models
    return load_cache(allow_stale=True) or []
