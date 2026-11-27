"""Staged ("tiered") warm-up for the AI backend.

A cold start used to pay for everything before the first request: importing
litellm alone is ~80% of the module-import time, and matplotlib, the
marketplace refresh and friends all landed at the same moment. This module
lets the server answer immediately and then warm the rest in priority order:

  core      /health and the auth check. Ready as soon as the server is up
            (nothing to warm -- it is marked ready by the startup hook).
  settings  What the Settings panel, the model picker and Ollama status need:
            hardware profile, Ollama reachability, the custom marketplace
            catalog read.
  full      Everything heavy and non-urgent: litellm, matplotlib, the
            periodic marketplace refresh.

Every step is best-effort. A failed step is recorded (visible in /health and
retryable through POST /startup/retry) but never stops later steps and never
makes the backend unhealthy: all of these are performance warm-ups, and each
feature still initialises itself lazily on first use if its warm-up failed.
"""
from __future__ import annotations

import asyncio
import inspect
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

logger = logging.getLogger("catalase.ai-backend.startup")

TIER_ORDER = ("core", "settings", "full")

Step = Callable[[], Any] | Callable[[], Awaitable[Any]]


class StartupTiers:
    def __init__(self) -> None:
        self._steps: dict[str, list[tuple[str, Step]]] = {t: [] for t in TIER_ORDER}
        self._tier_status: dict[str, str] = {t: "pending" for t in TIER_ORDER}
        self._step_status: dict[str, dict[str, Any]] = {}
        self._events: dict[str, asyncio.Event] = {t: asyncio.Event() for t in TIER_ORDER}
        self._started_at: float | None = None
        self._running = False

    # -- registration ------------------------------------------------------

    def register(self, tier: str, name: str, fn: Step) -> None:
        if tier not in self._steps:
            raise ValueError(f"unknown tier {tier!r}")
        self._steps[tier].append((name, fn))
        self._step_status[name] = {"tier": tier, "status": "pending", "ms": None, "error": None}

    # -- execution ---------------------------------------------------------

    def mark_core_ready(self) -> None:
        self._started_at = self._started_at or time.monotonic()
        self._tier_status["core"] = "ready"
        self._events["core"].set()

    def skip_all(self) -> None:
        """Test/dev switch: report everything ready without warming anything."""
        self._started_at = self._started_at or time.monotonic()
        for tier in TIER_ORDER:
            self._tier_status[tier] = "ready"
            self._events[tier].set()

    async def _run_step(self, name: str, fn: Step) -> bool:
        info = self._step_status[name]
        info["status"] = "running"
        info["error"] = None
        started = time.monotonic()
        try:
            if inspect.iscoroutinefunction(fn):
                await fn()
            else:
                await asyncio.to_thread(fn)
        except Exception as exc:  # warm-ups are best-effort by design
            info["status"] = "failed"
            info["error"] = f"{type(exc).__name__}: {exc}"
            logger.warning("[startup] step %s failed: %s", name, info["error"])
            ok = False
        else:
            info["status"] = "ready"
            ok = True
        info["ms"] = round((time.monotonic() - started) * 1000)
        return ok

    async def _run_tier(self, tier: str) -> None:
        self._tier_status[tier] = "running"
        failed = False
        for name, fn in self._steps[tier]:
            if not await self._run_step(name, fn):
                failed = True
        self._tier_status[tier] = "degraded" if failed else "ready"
        self._events[tier].set()
        logger.info("[startup] tier %s %s", tier, self._tier_status[tier])

    async def run(self) -> None:
        """Runs settings then full, in order. Safe to call once per process."""
        if self._running:
            return
        self._running = True
        self.mark_core_ready()
        for tier in TIER_ORDER[1:]:
            await self._run_tier(tier)

    async def retry_failed(self) -> dict[str, Any]:
        """Recovery: re-run every step that failed (or never ran)."""
        for tier in TIER_ORDER[1:]:
            todo = [(n, f) for n, f in self._steps[tier] if self._step_status[n]["status"] in ("failed", "pending")]
            if not todo:
                continue
            failed = False
            for name, fn in todo:
                if not await self._run_step(name, fn):
                    failed = True
            if all(self._step_status[n]["status"] == "ready" for n, _ in self._steps[tier]):
                self._tier_status[tier] = "ready"
            elif failed:
                self._tier_status[tier] = "degraded"
            if self._tier_status[tier] in ("ready", "degraded"):
                self._events[tier].set()
        return self.snapshot()

    async def wait_for(self, tier: str, timeout: float | None = None) -> bool:
        """Lets a background task queue behind a higher-priority tier."""
        try:
            await asyncio.wait_for(self._events[tier].wait(), timeout)
        except asyncio.TimeoutError:  # not the builtin TimeoutError before Python 3.11
            return False
        return True

    # -- reporting ---------------------------------------------------------

    def phase(self) -> str:
        """Highest tier fully reached: booting -> core -> settings -> full."""
        phase = "booting"
        for tier in TIER_ORDER:
            if self._tier_status[tier] in ("ready", "degraded"):
                phase = tier
            else:
                break
        return phase

    def snapshot(self) -> dict[str, Any]:
        return {
            "phase": self.phase(),
            "uptimeMs": None if self._started_at is None else round((time.monotonic() - self._started_at) * 1000),
            "tiers": dict(self._tier_status),
            "steps": {n: dict(v) for n, v in self._step_status.items()},
        }


startup_tiers = StartupTiers()
