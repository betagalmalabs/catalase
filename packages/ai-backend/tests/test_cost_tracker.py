"""Covers spec Test Case ID: UT-04."""
from cost_tracker import CostTracker


def test_ut04_budget_downgrade_alert():
    tracker = CostTracker(default_budget=5.0)
    # Simulate accumulating cost toward the $5.00 cap using a paid model.
    tracker._cumulative_cost = 4.80
    remaining = tracker.remaining(budget=5.00)
    assert remaining == 0.20
    assert f"${tracker.cumulative_cost:.2f} / $5.00" == "$4.80 / $5.00"


def test_cumulative_cost_property_matches_internal_state():
    tracker = CostTracker(default_budget=5.0)
    tracker.add_tokens(model="anthropic/claude-sonnet-5", text="x" * 400)  # ~100 tokens
    assert tracker.cumulative_cost > 0
    assert tracker.cumulative_cost == tracker.remaining(0) * -1


def test_two_tracker_instances_do_not_share_state():
    """Regression test: main.py used to instantiate a single module-level
    CostTracker shared across every WebSocket connection, so two concurrent
    chat sessions (two windows, or a reconnect) would see each other's
    spend. Each connection now gets its own CostTracker instance
    (main.py::ws_root) — this confirms two instances are fully independent,
    which is the property that fix depends on."""
    tracker_a = CostTracker(default_budget=5.0)
    tracker_b = CostTracker(default_budget=5.0)
    tracker_a.add_tokens(model="anthropic/claude-sonnet-5", text="x" * 4000)  # ~1000 tokens, real cost
    assert tracker_a.cumulative_cost > 0
    assert tracker_b.cumulative_cost == 0.0


def test_local_model_never_accrues_cost():
    tracker = CostTracker(default_budget=5.0)
    tracker.add_tokens(model="qwen2.5-coder:7b", text="x" * 4000)
    assert tracker.cumulative_cost == 0.0


def test_unlisted_openrouter_model_still_accrues_real_cost():
    """Regression test (2026-09-30): PRICE_PER_1K_TOKENS only ever had a
    single 'openrouter/auto' key, but modelSelector.js's refreshOpenRouterModels
    expands the real OpenRouter catalog into individual
    'openrouter/<vendor>/<model>' ids once a key is configured — every one of
    those exact ids was absent from the table, so .get(model, 0.0) silently
    priced every real paid request at $0.00 forever. An unlisted
    'openrouter/*' id must fall back to the table's own 'auto' rate, not 0."""
    tracker = CostTracker(default_budget=5.0)
    tracker.add_tokens(model="openrouter/anthropic/claude-sonnet-5", text="x" * 4000)
    assert tracker.cumulative_cost > 0

    tracker_auto = CostTracker(default_budget=5.0)
    tracker_auto.add_tokens(model="openrouter/auto", text="x" * 4000)
    assert tracker.cumulative_cost == tracker_auto.cumulative_cost


def test_unlisted_non_openrouter_model_still_defaults_to_zero():
    """A genuinely unknown, non-OpenRouter model id (should not happen given
    FALLBACK_CHAIN's closed candidate set, but kept as a safety net) must not
    silently inherit OpenRouter's fallback rate -- only 'openrouter/*' ids get
    that treatment."""
    tracker = CostTracker(default_budget=5.0)
    tracker.add_tokens(model="some-totally-unknown-model", text="x" * 4000)
    assert tracker.cumulative_cost == 0.0
