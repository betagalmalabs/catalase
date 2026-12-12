"""IT-05 and IT-02: the exact scripted scenarios the spec describes, not
just the underlying mechanisms in isolation. Each mechanism (hard cap,
80% alert, fallback-on-429) already had a unit test; what was missing is
running them as the specific sequence the spec names, because that is
where an off-by-one in "when does the cap actually bite" would surface."""
from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


def _drain(ws):
    tokens = []
    while True:
        data = ws.receive_json()
        if data["type"] == "token":
            tokens.append(data["delta"])
        elif data["type"] in ("done", "error"):
            return data, tokens
        # budget_alert / fallback pass through silently here; asserted by
        # the caller via cost_tracker/router state instead of message order.


def test_it05_first_two_expert_tasks_use_cloud_then_rest_downgrade_with_alert_at_80pct(monkeypatch, client):
    """IT-05, verbatim: 5 EXPERT-tier tasks against a small cap. The first
    1-2 use the real cloud model; once the cap is exhausted the rest are
    silently downgraded to local; an 80% alert fires somewhere in between."""
    cloud_calls = []
    local_calls = []

    async def fake_cloud_stream(*, model, message, api_keys, images=None, effort=None, thinking=False):
        cloud_calls.append(model)
        # A long EXPERT-tier response is what actually burns the cap —
        # a one-token reply would never cross it in 5 iterations.
        for _ in range(50):
            yield (model, "expert-tier output token ")

    async def fake_local_stream(*, model, message):
        local_calls.append(model)
        yield "local fallback token"

    monkeypatch.setattr(main, "stream_completion_with_fallback", fake_cloud_stream)
    monkeypatch.setattr(main.ollama, "stream_chat", fake_local_stream)

    # IT-05's budget is a *session* concept — main.py creates one CostTracker
    # per WebSocket connection specifically so two sessions never share a
    # budget (see main.py's comment at the connection handler). That means
    # the 5-task sequence is 5 messages over ONE connection, not 5 separate
    # connections — a separate connection per task would reset to a fresh
    # budget every time and could never reach the cap at all.
    #
    # The cap value matters: each task's fake response costs ~$0.0026 at
    # anthropic/claude-sonnet-5's $0.010/1K output rate (the earlier
    # $0.00078 measurement at the old $0.003/1K rate, rescaled — re-measure
    # via CostTracker.add_tokens if the rate changes again). At the old rate a
    # $0.01 cap never crossed zero across 5 tasks, which silently made an
    # earlier version of this test pass by never actually exercising the cap. $0.0015 is crossed by the very first
    # task's cost, reproducing the "first 1-2 use cloud, rest downgrade" shape.
    BUDGET_CAP = 0.0015
    alerts = []
    with client.websocket_connect("/") as ws:
        for i in range(5):
            ws.send_json({
                "type": "chat",
                "message": f"EXPERT task {i}: design a distributed rate limiter",
                "model": "anthropic/claude-sonnet-5",
                "api_keys": {"anthropic": "sk-configured"},
                "budget_cap": BUDGET_CAP,
            })
            while True:
                data = ws.receive_json()
                if data["type"] == "budget_alert":
                    alerts.append(data["level"])
                if data["type"] == "done":
                    break

    assert len(cloud_calls) >= 1, "not even the first task used the cloud model"
    assert len(cloud_calls) <= 2, f"more than 2 tasks used cloud before the cap should have bitten: {cloud_calls}"
    assert len(local_calls) >= 3, "later tasks did not downgrade to local once the cap was reached"
    assert "warning" in alerts or "capped" in alerts, f"no budget alert fired across the sequence: {alerts}"
    assert "capped" in alerts, "hard cap was reached but no 'capped'-level alert was sent"


def test_it05_user_is_notified_on_every_downgraded_task_not_just_the_first(monkeypatch, client):
    """A silent downgrade after the first alert would violate 'user
    notified' just as much as no alert at all."""
    async def fake_cloud_stream(*, model, message, api_keys, images=None, effort=None, thinking=False):
        # Must be enough text to actually cross the cap: cost is priced per
        # 1K tokens (anthropic/claude-sonnet-5 = $0.010/1K), so a couple of
        # short tokens never reaches even a $0.001 cap — that produced a
        # false "0 alerts fired" reading before this was sized realistically.
        for _ in range(20):
            yield (model, "expert tier response text with enough tokens to matter ")

    async def fake_local_stream(*, model, message):
        yield "local"

    monkeypatch.setattr(main, "stream_completion_with_fallback", fake_cloud_stream)
    monkeypatch.setattr(main.ollama, "stream_chat", fake_local_stream)

    capped_alert_count = 0
    with client.websocket_connect("/") as ws:
        for i in range(5):
            ws.send_json({
                "type": "chat", "message": f"task {i}",
                "model": "anthropic/claude-sonnet-5",
                "api_keys": {"anthropic": "sk-x"},
                "budget_cap": 0.001,
            })
            while True:
                data = ws.receive_json()
                if data["type"] == "budget_alert" and data["level"] == "capped":
                    capped_alert_count += 1
                if data["type"] == "done":
                    break

    # Every task after the cap is reached must re-notify — the spec's "user
    # notified" is a per-request guarantee, not a one-time toast.
    assert capped_alert_count >= 3, f"expected a 'capped' alert on each downgraded task, got {capped_alert_count}"


@pytest.mark.asyncio
async def test_it02_expert_task_falls_back_within_2s_of_a_429_and_completes_within_15s(monkeypatch):
    """IT-02, verbatim: an EXPERT task hits a 429 on the primary provider,
    falls back to GLM within 2s, and the whole exchange completes within
    15s — using a fake that reproduces real latency shape (a slow failure,
    not an instant one), because an instant-failing mock cannot catch a
    fallback path that is only slow in a way real 429s actually are."""
    import litellm_adapter

    async def slow_fail_then_succeed(*, model, message, api_key, images=None, effort=None, thinking=False, api_base=None):
        if model == "anthropic/claude-sonnet-5":
            await asyncio.sleep(0.3)  # a real 429 round trip is not instant
            raise litellm_adapter.litellm.RateLimitError(
                message="rate limited", llm_provider="anthropic", model=model
            )
        for chunk in ["GLM ", "responded ", "within ", "budget."]:
            await asyncio.sleep(0.05)
            yield chunk

    monkeypatch.setattr(litellm_adapter, "_stream_one", slow_fail_then_succeed)

    started = asyncio.get_event_loop().time()
    fallback_at = None
    used_models = []
    async for used_model, delta in litellm_adapter.stream_completion_with_fallback(
        model="anthropic/claude-sonnet-5",
        message="design a distributed system",
        api_keys={"anthropic": "sk-primary", "zhipu": "sk-fallback"},
    ):
        if fallback_at is None and used_model != "anthropic/claude-sonnet-5":
            fallback_at = asyncio.get_event_loop().time() - started
        used_models.append(used_model)

    total_elapsed = asyncio.get_event_loop().time() - started
    assert fallback_at is not None, "never fell back off the failing provider"
    assert fallback_at < 2.0, f"fallback took {fallback_at:.2f}s, target < 2s"
    assert total_elapsed < 15.0, f"whole exchange took {total_elapsed:.2f}s, target < 15s"
    assert any(m != "anthropic/claude-sonnet-5" for m in used_models), "response never used the fallback model"
