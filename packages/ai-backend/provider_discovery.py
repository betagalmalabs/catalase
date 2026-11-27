"""Live per-provider model discovery — GET /models against each vendor's
OpenAI-compatible endpoint, using the user's own key (same BYOK posture as
litellm_adapter.test_key: the key arrives per-request and is never stored
here).

Why this exists: the Cloud model lists were static — the GLM coding-plan
tuple hardcoded in coding_plan_providers.py and the bundled
data/model_catalog_baseline.json. A provider adds models (Zhipu keeps
shipping new GLM ids between Catalase releases) and the picker doesn't show
them until a human edits the JSON and ships — the exact gap users hit when
comparing against editors that fetch each provider's /models endpoint live.
This module hits the same endpoints so the picker tracks the provider, not
the release calendar.

Every provider in DISCOVERY_BASES is OpenAI-API-compatible, so one response
shape covers all of them: {"data": [{"id": "..."}, ...]}. Base URLs mirror
litellm_adapter's host selection, so a discovered list matches the host a
chat request to that same provider actually calls.
"""
from __future__ import annotations

import logging

import httpx

from litellm_adapter import (
    ZHIPU_CODING_API_BASE,
    _zhipu_api_base,
)

logger = logging.getLogger("catalase.ai-backend.provider_discovery")

# Provider id -> OpenAI-compatible base whose GET /models lists what that
# key can use. Ids are the settingsStore.js slot ids for BYOK rows and the
# coding_plan_providers.py id for coding-plan rows — the same ids the
# renderer already uses to address keys.
_DISCOVERY_BASES = {
    "zhipu_coding_plan": ZHIPU_CODING_API_BASE,
    # Host resolved per-call so the ZHIPU_API_BASE env override keeps working
    # (see litellm_adapter._zhipu_api_base).
    "zhipu": None,
    "groq": "https://api.groq.com/openai/v1",
    "xai": "https://api.x.ai/v1",
}


def _provider_base(provider_id: str) -> str:
    if provider_id not in _DISCOVERY_BASES:
        raise ValueError(f"Unknown provider: {provider_id}")
    base = _DISCOVERY_BASES[provider_id]
    if base is None:  # zhipu pay-as-you-go
        return _zhipu_api_base()
    return base


async def discover_provider_models(*, provider_id: str, api_key: str, timeout: float = 8.0) -> list[str]:
    """Return the model ids the provider's own /models endpoint reports for
    this key, in the provider's own order, deduplicated. Raises on HTTP/auth
    failure — the caller (main.py's /providers/models) classifies the error
    the same way chat does; the renderer keeps its hardcoded fallback rows
    whenever the endpoint returns nothing."""
    base = _provider_base(provider_id)
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.get(f"{base}/models", headers={"Authorization": f"Bearer {api_key}"})
        resp.raise_for_status()
        data = resp.json()
    items = data.get("data") if isinstance(data, dict) else None
    if not isinstance(items, list):
        logger.warning("[provider_discovery] %s /models returned unexpected shape", provider_id)
        return []
    seen: list[str] = []
    for entry in items:
        if isinstance(entry, dict) and isinstance(entry.get("id"), str) and entry["id"] not in seen:
            seen.append(entry["id"])
    return seen
