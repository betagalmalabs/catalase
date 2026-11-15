"""Covers the coding-plan provider registry: subscription/flat-rate plans
(Claude Pro/Max, Z.ai Coding Plan, Copilot, ChatGPT Plus, Gemini) as opposed
to metered per-token API keys."""
from __future__ import annotations

import pytest

import coding_plan_providers as cpp
from coding_plan_providers import CODING_PLAN_PROVIDERS, by_id, detect_all, stream_cli_chat


def test_provider_ids_are_unique():
    ids = [p.id for p in CODING_PLAN_PROVIDERS]
    assert len(ids) == len(set(ids))


def test_every_major_coding_plan_vendor_is_covered():
    ids = {p.id for p in CODING_PLAN_PROVIDERS}
    assert {
        "claude-code-cli",
        "zhipu-coding-plan",
        "github-copilot-cli",
        "openai-codex-cli",
        "gemini-cli",
    } <= ids


def test_cursor_is_deliberately_absent():
    """Cursor Pro has no public CLI/API a third-party tool can drive, and
    the standing decision rules out OAuth impersonation. Listing it would
    advertise something that cannot work."""
    assert by_id("cursor") is None
    assert not any("cursor" in p.id for p in CODING_PLAN_PROVIDERS)


def test_cli_providers_declare_install_and_login_guidance():
    for p in CODING_PLAN_PROVIDERS:
        if p.auth_kind == "cli":
            assert p.executable, f"{p.id} has no executable"
            assert p.install_command, f"{p.id} has no install command"
            assert p.login_hint, f"{p.id} has no login hint"


def test_zhipu_coding_plan_points_at_the_coding_host_not_the_metered_one():
    p = by_id("zhipu-coding-plan")
    assert p.auth_kind == "api_key"
    assert "coding" in p.api_base
    assert "open.bigmodel.cn" not in p.api_base


@pytest.mark.asyncio
async def test_detect_all_never_raises_when_no_cli_is_installed(monkeypatch):
    monkeypatch.setattr(cpp.shutil, "which", lambda name: None)
    entries = await detect_all(timeout=1.0)
    assert len(entries) == len(CODING_PLAN_PROVIDERS)
    for e in entries:
        if e["auth_kind"] == "cli":
            assert e["installed"] is False


@pytest.mark.asyncio
async def test_missing_cli_yields_actionable_install_guidance_not_a_crash(monkeypatch):
    monkeypatch.setattr(cpp.shutil, "which", lambda name: None)
    out = "".join([c async for c in stream_cli_chat(provider_id="github-copilot-cli", message="hi")])
    assert "not found" in out
    assert "npm install -g @github/copilot" in out


@pytest.mark.asyncio
async def test_unknown_provider_id_is_reported_not_silently_empty():
    out = "".join([c async for c in stream_cli_chat(provider_id="nope", message="hi")])
    assert "Unknown CLI provider" in out
