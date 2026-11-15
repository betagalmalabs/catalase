"""Entitlement probe for paid add-on models (Fable, future gated models).

For 0.0.3-alpha, the probe returns `entitled: null` for all slugs because
the vendor balance APIs are not yet public. The UI still shows the amber chip
and first-select modal so users know they need extra credits before the first
real attempt, while `use_anyway=True` lets a willing user skip the gate and
see the vendor's own error on the actual call.

When Anthropic (or any other vendor) publishes their balance/entitlement
endpoint, replace the stub in `_probe_anthropic_fable` with the real HTTP call
and the slug starts returning real data — no other code changes needed.
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

logger = logging.getLogger("catalase.ai-backend.entitlements")

# --- Data model --------------------------------------------------------------


@dataclass
class EntitlementStatus:
    slug: str
    # None = unknown (vendor API not yet public or unreachable)
    entitled: bool | None
    balance: float | None
    unit: str  # "usd", "tokens", "credits"
    purchase_url: str
    error: str | None = None


# --- Per-slug cache (5 min TTL) ----------------------------------------------

_cache: dict[str, tuple[float, EntitlementStatus]] = {}
_CACHE_TTL_SECONDS = 5 * 60


def _get_cached(slug: str) -> EntitlementStatus | None:
    entry = _cache.get(slug)
    if entry is None:
        return None
    fetched_at, status = entry
    if time.time() - fetched_at > _CACHE_TTL_SECONDS:
        del _cache[slug]
        return None
    return status


def _set_cached(slug: str, status: EntitlementStatus) -> None:
    _cache[slug] = (time.time(), status)


# --- Vendor probes ------------------------------------------------------------


async def _probe_anthropic_fable(api_key: str | None) -> EntitlementStatus:
    """Probe Anthropic's Fable credit balance.

    Stub for 0.0.3-alpha: Anthropic hasn't published a public endpoint for
    querying Fable credit balances yet. Returns entitled=None so the UI shows
    the "Purchase credits" modal without a balance figure, letting the user
    decide to try anyway.

    When the endpoint exists, replace the body below with an authenticated GET
    to `https://api.anthropic.com/v1/organizations/usage/credit_balance` (or
    wherever Anthropic documents it) and parse the response into the fields.
    """
    return EntitlementStatus(
        slug="anthropic-fable-credits",
        entitled=None,
        balance=None,
        unit="usd",
        purchase_url="https://console.anthropic.com/settings/billing",
    )


# --- Dispatch table ----------------------------------------------------------

_PROBES = {
    "anthropic-fable-credits": _probe_anthropic_fable,
}


# --- Public API --------------------------------------------------------------


async def probe_entitlement(slug: str, api_keys: dict[str, str]) -> EntitlementStatus:
    """Return the entitlement status for `slug`.

    `api_keys` is a dict of {provider_id: api_key_value} for the keys the
    user has configured — passed in by the caller so this module never reads
    the keyring directly.

    Results are cached per slug for 5 minutes. A missing probe (unknown slug)
    returns entitled=None with a generic purchase URL so the UI degrades
    gracefully for future slugs this version doesn't know yet.
    """
    cached = _get_cached(slug)
    if cached:
        return cached

    probe = _PROBES.get(slug)
    if probe is None:
        logger.debug("[entitlements] no probe for slug %r — returning entitled=null", slug)
        status = EntitlementStatus(
            slug=slug,
            entitled=None,
            balance=None,
            unit="usd",
            purchase_url="https://console.anthropic.com/settings/billing",
        )
    else:
        # Pass the most likely key for this slug's vendor.
        vendor_key = None
        if slug.startswith("anthropic-"):
            vendor_key = api_keys.get("anthropic")
        try:
            status = await probe(vendor_key)
        except Exception:
            logger.debug("[entitlements] probe %r raised", slug, exc_info=True)
            status = EntitlementStatus(
                slug=slug,
                entitled=None,
                balance=None,
                unit="usd",
                purchase_url="https://console.anthropic.com/settings/billing",
                error="probe failed",
            )

    _set_cached(slug, status)
    return status
