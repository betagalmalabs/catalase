"""Tiered start-up: ordering, failure isolation, retry, /health fields, and
that importing the adapter no longer pays for litellm."""
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

from startup_tiers import StartupTiers


@pytest.mark.asyncio
async def test_tiers_run_in_order_and_report_phase():
    order = []
    t = StartupTiers()
    t.register("full", "heavy", lambda: order.append("heavy"))
    t.register("settings", "prefs", lambda: order.append("prefs"))

    async def aio():
        order.append("aio")

    t.register("settings", "ollama", aio)
    assert t.phase() == "booting"
    await t.run()
    assert order == ["prefs", "aio", "heavy"]
    assert t.phase() == "full"
    assert all(s == "ready" for s in t.snapshot()["tiers"].values())


@pytest.mark.asyncio
async def test_failed_step_degrades_tier_but_does_not_stop_later_steps_and_can_be_retried():
    calls = {"n": 0}

    def flaky():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("boom")

    ran = []
    t = StartupTiers()
    t.register("settings", "flaky", flaky)
    t.register("full", "after", lambda: ran.append(1))
    await t.run()
    snap = t.snapshot()
    assert snap["tiers"]["settings"] == "degraded"
    assert snap["steps"]["flaky"]["status"] == "failed"
    assert "boom" in snap["steps"]["flaky"]["error"]
    assert ran == [1] and snap["phase"] == "full"

    snap = await t.retry_failed()
    assert snap["steps"]["flaky"]["status"] == "ready"
    assert snap["tiers"]["settings"] == "ready"
    assert ran == [1]  # healthy steps are not re-run


@pytest.mark.asyncio
async def test_wait_for_blocks_until_tier_done():
    t = StartupTiers()
    assert await t.wait_for("settings", timeout=0.05) is False
    await t.run()
    assert await t.wait_for("settings", timeout=0.05) is True


def test_health_reports_phase_and_stays_backward_compatible():
    import main

    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["status"] == "ok" and body["version"]
    assert body["phase"] in ("booting", "core", "settings", "full")
    assert set(body["tiers"]) == {"core", "settings", "full"}


def test_importing_adapter_does_not_import_litellm():
    code = "import sys, litellm_adapter; sys.exit(1 if 'litellm' in sys.modules else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
