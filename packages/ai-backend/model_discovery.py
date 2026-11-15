"""Dynamic model discovery for the Marketplace catalog (marketplace.py's
hand-authored CATALOG tuple) — fetches candidate GGUF models from
HuggingFace's public API, filters to reputable sources only, and merges
them against the curated catalog with deduplication.

Ollama library gap, stated honestly rather than faked: ollama.com/library
has no public JSON API for browsing/searching — only individual model
pages (HTML, would require scraping) and a registry API for pulling a tag
you already know by name. Building a scraper against undocumented HTML
markup would be fragile (breaks silently on any page redesign) and isn't
real discovery of new model NAMES anyway. This module only does live
discovery against HuggingFace's real, documented API
(https://huggingface.co/docs/hub/api). Ollama-sourced entries remain
curated (marketplace.py's CATALOG, source="curated") until Ollama ships a
real discovery API — this is a documented, deliberate gap, not an
oversight.

Reputability filter: HuggingFace hosts millions of uploads of wildly
varying quality — "reputable" here means either (a) uploaded by one of a
small set of known, trusted GGUF quantizer orgs, or (b) has real community
traction (download + like counts above a real threshold). Everything else
is either dropped or kept with verified=False so the renderer can
deprioritize it, never silently promoted to look the same as a curated
entry.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
from pathlib import Path

import httpx

from marketplace import CatalogModel

HF_API_BASE = "https://huggingface.co/api/models"

# Orgs with a real, sustained track record of producing well-formed,
# correctly-quantized GGUF conversions -- membership alone is enough signal
# to mark an entry verified, no download-count threshold needed. Small and
# hardcoded on purpose (plan's explicit "not user-configurable yet" scope);
# extend as new trusted quantizers are vetted, same spirit as CATALOG's own
# "extend this list as new models are vetted" convention above.
TRUSTED_QUANTIZER_ORGS = frozenset({
    "TheBloke",
    "bartowski",
    "unsloth",
    "Qwen",
    "meta-llama",
    "microsoft",
    "google",
    "mistralai",
})

# A HuggingFace repo without trusted-org membership still counts as
# reputable if it clears BOTH of these -- download count is the strongest
# signal (many people successfully using it), likes is a secondary
# corroborating signal against a repo that's merely old/high-traffic for
# unrelated reasons.
MIN_DOWNLOADS_FOR_REPUTABLE = 1000
MIN_LIKES_FOR_REPUTABLE = 10

CACHE_PATH = Path.home() / ".catalase" / "marketplace_cache.json"
CACHE_MAX_AGE_SECONDS = 24 * 60 * 60  # 24h, matches the periodic refresh interval


def _is_reputable(org: str, downloads: int, likes: int) -> bool:
    if org in TRUSTED_QUANTIZER_ORGS:
        return True
    return downloads >= MIN_DOWNLOADS_FOR_REPUTABLE and likes >= MIN_LIKES_FOR_REPUTABLE


def _normalize_model_key(name: str) -> str:
    """Dedup key: lowercased, non-alphanumeric stripped, so "Llama-3.1-8B",
    "llama_3_1_8b", and "Llama 3.1 (8B)" from different sources' naming
    conventions all collapse to the same key. Deliberately coarse -- false
    merges (two genuinely different models colliding) are worse than a rare
    missed dedup, so this only strips punctuation/whitespace, it doesn't try
    to parse out quant suffixes or parameter counts as separate fields."""
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _discovered_dedup_key(model: CatalogModel) -> str:
    """Same coarse name-normalization as _normalize_model_key, but prefixed
    with the source org when one is recoverable from the entry's `id`
    (HuggingFace entries carry "hf:{org}/{repo_name}" -- see
    fetch_huggingface_gguf_models). `name` alone is org-stripped by
    construction (repo_name only), so two different quantizer orgs
    publishing the same base model under the same repo-name convention
    (e.g. bartowski/Llama-3.1-8B-Instruct-GGUF vs.
    unsloth/Llama-3.1-8B-Instruct-GGUF) would otherwise collide on an
    identical name key and silently hide one as a "duplicate" of the
    other, even though they're genuinely different quantizations. Falls
    back to the plain name key for entries with no recoverable org (e.g.
    curated entries), preserving prior behavior there."""
    match = re.match(r"^hf:([^/]+)/", model.id)
    org_prefix = match.group(1).lower() + ":" if match else ""
    return org_prefix + _normalize_model_key(model.name)


async def fetch_huggingface_gguf_models(*, limit: int = 50) -> list[CatalogModel]:
    """Queries HuggingFace's real /api/models endpoint, filtered to GGUF
    models, sorted by downloads. Degrades to an empty list on any network
    failure (mirrors ollama_client.py's OllamaClient.list_models() -- a
    catalog source being unreachable must never take the whole Marketplace
    down, it should just contribute nothing this refresh)."""
    params = {
        "search": "GGUF",
        "sort": "downloads",
        "direction": "-1",
        "limit": str(limit),
    }
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(HF_API_BASE, params=params)
            resp.raise_for_status()
            entries = resp.json()
    except (httpx.ConnectError, httpx.TimeoutException, httpx.HTTPStatusError, ValueError):
        return []

    models: list[CatalogModel] = []
    for entry in entries:
        repo_id = entry.get("id") or entry.get("modelId")
        if not repo_id or "/" not in repo_id:
            continue
        org, repo_name = repo_id.split("/", 1)
        downloads = entry.get("downloads", 0) or 0
        likes = entry.get("likes", 0) or 0
        if not _is_reputable(org, downloads, likes):
            continue
        # HuggingFace repos aren't directly `ollama pull`-able -- this
        # module's entries carry no ollama_tag of their own (installation
        # for a HuggingFace-sourced entry is out of this module's scope;
        # see the plan's dedup section: a HuggingFace match against an
        # existing curated/Ollama entry contributes metadata only, it's
        # never installed standalone via the existing Ollama-pull path).
        models.append(
            CatalogModel(
                id=f"hf:{repo_id}",
                name=repo_name.replace("-", " ").replace("_", " "),
                ollama_tag="",
                description=f"GGUF model from HuggingFace ({repo_id}) — {downloads:,} downloads, {likes:,} likes.",
                size_gb=0.0,  # not reliably available from the search response; left unknown rather than guessed
                tags=("huggingface", "gguf"),
                min_ram_gb=0.0,
                recommended_ram_gb=0.0,
                source="huggingface",
                verified=True,
            )
        )
    return models


def merge_and_dedup(curated: tuple[CatalogModel, ...], discovered: list[CatalogModel]) -> list[CatalogModel]:
    """Merges dynamically-discovered entries into the curated list,
    deduplicating by normalized name rather than raw string/tag equality
    (the user's explicit ask: the same underlying model can appear under
    different naming conventions across sources). When a discovered entry
    matches an existing curated/Ollama entry, it's dropped from the
    standalone list entirely -- its existence is still useful signal (it
    confirms the model has HuggingFace-hosted GGUF variants too) but the
    UI shows one card per logical model, not one per source. A curated
    entry always wins the merge (it's already hand-vetted with real
    RAM/VRAM requirements the discovered entry doesn't have)."""
    curated_keys = {_normalize_model_key(m.name) for m in curated}
    merged = list(curated)
    seen_discovered_keys = set()
    for model in discovered:
        name_key = _normalize_model_key(model.name)
        if name_key in curated_keys:
            continue  # already represented by a hand-vetted curated entry
        # Org-qualified key so two different quantizer orgs shipping the
        # same base model under the same repo-name convention don't
        # collapse into one entry (see _discovered_dedup_key) -- only
        # dedup *within this same discovered pass* uses org-qualification;
        # matching against curated above stays name-only since curated
        # entries carry no comparable org-qualified id.
        dedup_key = _discovered_dedup_key(model)
        if dedup_key in seen_discovered_keys:
            continue  # duplicate of an earlier discovered entry this same pass
        seen_discovered_keys.add(dedup_key)
        merged.append(model)
    return merged


def load_cache() -> tuple[list[CatalogModel], float] | None:
    """Returns (models, fetched_at) or None if no cache exists/is stale/is
    corrupt. Plain JSON file, same convention as llamacpp_client.py's
    _CONFIG_PATH -- the only prior art in this backend for this shape of
    small, infrequently-written local state; no existing cache layer or
    extra SQLite table to extend for this."""
    try:
        raw = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return None
    fetched_at = raw.get("fetched_at")
    if not isinstance(fetched_at, (int, float)):
        return None
    if time.time() - fetched_at > CACHE_MAX_AGE_SECONDS:
        return None
    try:
        models = [CatalogModel(**entry) for entry in raw.get("models", [])]
    except TypeError:
        return None  # schema drift from an older cache version -- refetch rather than crash
    return models, fetched_at


def save_cache(models: list[CatalogModel]) -> None:
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "fetched_at": time.time(),
        "models": [
            {
                "id": m.id, "name": m.name, "ollama_tag": m.ollama_tag,
                "description": m.description, "size_gb": m.size_gb, "tags": list(m.tags),
                "min_ram_gb": m.min_ram_gb, "recommended_ram_gb": m.recommended_ram_gb,
                "min_vram_gb": m.min_vram_gb, "recommended_vram_gb": m.recommended_vram_gb,
                "source": m.source, "verified": m.verified,
            }
            for m in models
        ],
    }
    # Write-then-rename rather than a direct write_text: two overlapping
    # refresh_catalog() calls (manual POST /marketplace/refresh racing the
    # 24h background loop, or two app windows each running their own
    # backend) can otherwise both open CACHE_PATH for writing at once,
    # interleaving or truncating each other's bytes into a half-written,
    # unparseable cache. os.replace is atomic on both POSIX and Windows, so
    # every reader always sees either the old complete file or the new
    # complete file, never a torn one -- the _refresh_lock below additionally
    # serializes same-process callers so the *last* rename wins predictably
    # instead of whichever fetch happened to finish first.
    tmp_path = CACHE_PATH.with_suffix(f"{CACHE_PATH.suffix}.tmp-{os.getpid()}")
    tmp_path.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(tmp_path, CACHE_PATH)


# Serializes refresh_catalog() end-to-end (fetch + merge + save) so the
# manual /marketplace/refresh endpoint and the periodic
# _marketplace_refresh_loop background task (both in main.py, same process)
# can never run their HuggingFace fetch + save_cache() concurrently and
# silently discard one call's discovered models -- see save_cache()'s
# docstring comment for the cross-process (two app windows) half of this
# fix.
_refresh_lock = asyncio.Lock()


async def refresh_catalog(curated: tuple[CatalogModel, ...]) -> list[CatalogModel]:
    """Fetches fresh discovery data, merges/dedups against curated, caches
    the result, and returns the discovered (non-curated) entries only --
    marketplace.list_models() is responsible for combining these with
    CATALOG itself, this function's job ends at "what's new to add"."""
    async with _refresh_lock:
        hf_models = await fetch_huggingface_gguf_models()
        merged = merge_and_dedup(curated, hf_models)
        discovered_only = [m for m in merged if m.source != "curated"]
        save_cache(discovered_only)
        return discovered_only
