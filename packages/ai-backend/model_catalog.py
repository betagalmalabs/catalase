"""Model catalog — baseline JSON + optional remote fetch infrastructure.

The baseline JSON (data/model_catalog_baseline.json) ships with the installer
and is always authoritative for 0.0.3-alpha. The remote-fetch path is wired
but gated behind REMOTE_CATALOG_URL = None so it never fires until the
catalog endpoint is live and verified (see the comment at
REMOTE_CATALOG_URL: the domain must be owned and verified first). Then set:

    REMOTE_CATALOG_URL = "https://catalase.dev/models/catalog.json"

and bump MIN_CATALOG_SCHEMA_VERSION if the schema changed — no other code
needs to change.
"""
from __future__ import annotations

import json
import logging
import sys
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger("catalase.ai-backend.model_catalog")

# --- Configuration -----------------------------------------------------------

# Set to a real URL to activate remote catalog fetching.
#
# DO NOT ENABLE until the domain in the URL is owned by the project AND the
# endpoint has been verified to serve a valid catalog over HTTPS. This URL
# feeds model entries that users can install, so a lapsed or squatted domain
# would let a third party publish what Catalase offers. Leave as None until
# both checks have been done and recorded (e.g. in docs/RELEASING.md).
REMOTE_CATALOG_URL: str | None = None

# Cache location for remote fetch results (not used while URL is None).
CACHE_PATH = Path.home() / ".catalase" / "model_catalog_cache.json"

# How old a remote cache can be before a re-fetch is attempted.
CACHE_MAX_AGE_SECONDS = 24 * 60 * 60

# Minimum schema_version the backend accepts from a remote catalog.
MIN_CATALOG_SCHEMA_VERSION = 1

# Path to the bundled baseline (works both from source and PyInstaller frozen).
_BASELINE_PATH = Path(
    getattr(sys, "_MEIPASS", Path(__file__).parent)
) / "data" / "model_catalog_baseline.json"


# --- Baseline loading --------------------------------------------------------

def _load_baseline() -> list[dict]:
    """Return the bundled baseline model list. Raises on parse error so a
    corrupted installer is surfaced immediately rather than silently
    yielding an empty catalog."""
    raw = json.loads(_BASELINE_PATH.read_text(encoding="utf-8"))
    return raw.get("models", [])


# --- Remote fetch (stubbed for 0.0.3-alpha) ----------------------------------

def _load_remote_cache() -> dict | None:
    """Return the parsed cache blob, or None when absent/stale/corrupt."""
    try:
        blob = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
        age = time.time() - blob.get("fetched_at", 0)
        if age > CACHE_MAX_AGE_SECONDS:
            return None
        if blob.get("schema_version", 0) < MIN_CATALOG_SCHEMA_VERSION:
            return None
        return blob
    except (FileNotFoundError, ValueError, OSError):
        return None


async def _fetch_remote_catalog() -> list[dict] | None:
    """Fetch the remote catalog JSON and return its models list, or None on
    any failure. Never called while REMOTE_CATALOG_URL is None."""
    if REMOTE_CATALOG_URL is None:
        return None
    try:
        import httpx
        cached = _load_remote_cache()
        headers: dict[str, str] = {}
        if cached and cached.get("etag"):
            headers["If-None-Match"] = cached["etag"]
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(REMOTE_CATALOG_URL, headers=headers)
        if resp.status_code == 304 and cached:
            return cached.get("models") or []
        resp.raise_for_status()
        data = resp.json()
        if not isinstance(data, dict):
            return None
        schema = data.get("schema_version", 0)
        if schema < MIN_CATALOG_SCHEMA_VERSION:
            logger.warning("[model_catalog] remote schema_version %s < minimum %s — ignoring", schema, MIN_CATALOG_SCHEMA_VERSION)
            return None
        models = data.get("models") or []
        blob = {
            "schema_version": schema,
            "models": models,
            "fetched_at": time.time(),
            "etag": resp.headers.get("etag"),
        }
        CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        CACHE_PATH.write_text(json.dumps(blob), encoding="utf-8")
        return models
    except Exception:
        logger.debug("[model_catalog] remote fetch failed", exc_info=True)
        return None


# --- Merge logic -------------------------------------------------------------

def _merge(baseline: list[dict], remote: list[dict] | None) -> list[dict]:
    """Merge remote entries into the baseline. Baseline wins on id collision
    so pinned pricing for already-shipped models is preserved. Remote-only
    entries (new models) are appended at the end."""
    if not remote:
        return baseline
    baseline_ids = {m["id"] for m in baseline}
    merged = list(baseline)
    for entry in remote:
        if entry.get("id") and entry["id"] not in baseline_ids:
            merged.append(entry)
    return merged


# --- Public API --------------------------------------------------------------

async def get_catalog(*, force_refresh: bool = False) -> list[dict]:
    """Return the merged model list (baseline ∪ remote if URL is set).

    For 0.0.3-alpha this always returns the baseline because
    REMOTE_CATALOG_URL is None. When the URL is set, remote models are
    appended to the baseline on a 24h cache cycle."""
    baseline = _load_baseline()
    if REMOTE_CATALOG_URL is None:
        return baseline
    remote: list[dict] | None = None
    if not force_refresh:
        cached = _load_remote_cache()
        if cached:
            remote = cached.get("models")
    if remote is None:
        remote = await _fetch_remote_catalog()
    return _merge(baseline, remote)


def get_catalog_version() -> str:
    """Return a human-readable version string for display in Settings."""
    if REMOTE_CATALOG_URL is None:
        try:
            raw = json.loads(_BASELINE_PATH.read_text(encoding="utf-8"))
            return raw.get("catalog_version", "baseline (local)")
        except Exception:
            return "baseline (local)"
    cached = _load_remote_cache()
    if cached:
        return f"remote (cached {int((time.time() - cached.get('fetched_at', 0)) / 60)}m ago)"
    return "baseline (local — remote pending)"
