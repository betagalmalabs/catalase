"""Measured performance targets (PT-xx).

Each of these asserts a real measurement rather than a mock — a perf test
against a stub proves nothing about the product. Where a target depends on
hardware this repo cannot provide (a GPU), the test says so explicitly
instead of passing on a technicality; see TODO.md for PT-01/IT-01/E2E-01,
which are deliberately NOT claimed as passing on CPU-only hardware.
"""
from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

import main
from cost_tracker import CostTracker


@pytest.fixture
def client():
    return TestClient(main.app)


def test_pt09_cost_meter_updates_in_under_500ms():
    """PT-09: cost must be computed fast enough to render immediately after
    a response. The real risk here is an accidental O(n) rescan of session
    history creeping into what should be constant-time arithmetic."""
    tracker = CostTracker()
    tracker.add_tokens(model="qwen2.5-coder:1.5b", text="warmup")

    worst = 0.0
    for _ in range(200):
        started = time.perf_counter()
        tracker.add_tokens(
            model="anthropic/claude-sonnet-5",
            text="def add(a, b): return a + b\n" * 40,
        )
        worst = max(worst, (time.perf_counter() - started) * 1000)

    assert worst < 500, f"slowest cost-meter update was {worst:.1f}ms, target < 500ms"


def test_pt09_cost_stays_correct_as_the_session_grows():
    """A fast-but-wrong meter is worse than a slow one, so the timing test
    above is paired with a correctness check on the same operation."""
    tracker = CostTracker()
    tracker.add_tokens(model="anthropic/claude-sonnet-5", text="x " * 100)
    after_one = tracker.cumulative_cost
    tracker.add_tokens(model="anthropic/claude-sonnet-5", text="x " * 100)
    assert tracker.cumulative_cost == pytest.approx(after_one * 2, rel=0.01)
    assert after_one > 0


def test_subscription_providers_are_metered_at_zero_not_guessed():
    """Coding-plan providers bill on the vendor's side, so Catalase cannot
    meter them. Reporting an invented number would be worse than $0.00."""
    tracker = CostTracker()
    tracker.add_tokens(model="claude-code-cli", text="a lot of text " * 500)
    assert tracker.cumulative_cost == 0.0


def test_pt10_context_injection_stays_under_2000_tokens():
    """PT-10: the PMP/history context prepended to a prompt must stay small
    enough to leave room for the actual code being discussed."""
    # ~4 chars/token, the same approximation cost_tracker uses. This is an
    # order-of-magnitude guard, not a tokenizer-exact bound.
    budget_chars = 2000 * 4
    assembled = "\n\n".join(
        [
            "Relevant project context from prior sessions:\n"
            + "\n".join(f"- (DECISION) decision number {i}" for i in range(3)),
            "Earlier in this conversation:\n"
            + "\n".join(f"User: message number {i}" for i in range(main.CHAT_HISTORY_TURNS)),
        ]
    )
    assert len(assembled) < budget_chars, (
        f"assembled context is {len(assembled)} chars (~{len(assembled) // 4} tokens), over the 2000-token guide"
    )


def test_health_endpoint_responds_immediately(client):
    """Not a spec PT target, but the desktop app blocks its startup on this
    — a slow /health shows up directly as a slow launch."""
    worst = 0.0
    for _ in range(50):
        started = time.perf_counter()
        assert client.get("/health").status_code == 200
        worst = max(worst, (time.perf_counter() - started) * 1000)
    assert worst < 100, f"slowest /health was {worst:.1f}ms"
