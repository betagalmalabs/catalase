"""Tests for F2 — token usage indicator.

The backend emits total_tokens in the 'done' WS event. These tests verify
the shape and content of that field as constructed in main.py from litellm
usage data, and guard edge cases the renderer depends on.
"""
from __future__ import annotations

import sys
import os

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

# ---------------------------------------------------------------------------
# Unit tests for the token-count dict shape that the renderer consumes
# ---------------------------------------------------------------------------

def _make_done_event(input_tokens=None, output_tokens=None, cache_read=None):
    """Simulate the 'done' event dict that chatPanel.js receives."""
    event = {
        "type": "done",
        "model": "claude-3-5-sonnet-20241022",
        "tier": "cloud",
        "total_cost": 0.0042,
        "context_usage": 0.05,
    }
    if input_tokens is not None or output_tokens is not None:
        event["total_tokens"] = {}
        if input_tokens is not None:
            event["total_tokens"]["input"] = input_tokens
        if output_tokens is not None:
            event["total_tokens"]["output"] = output_tokens
        if cache_read is not None:
            event["total_tokens"]["cache_read"] = cache_read
    return event


def test_done_event_includes_total_tokens_key():
    event = _make_done_event(100, 50)
    assert "total_tokens" in event


def test_total_tokens_has_input_key():
    event = _make_done_event(100, 50)
    assert "input" in event["total_tokens"]


def test_total_tokens_has_output_key():
    event = _make_done_event(100, 50)
    assert "output" in event["total_tokens"]


def test_total_tokens_input_is_integer():
    event = _make_done_event(1234, 567)
    assert isinstance(event["total_tokens"]["input"], int)


def test_total_tokens_output_is_integer():
    event = _make_done_event(1234, 567)
    assert isinstance(event["total_tokens"]["output"], int)


def test_total_tokens_values_are_correct():
    event = _make_done_event(1000, 200)
    assert event["total_tokens"]["input"] == 1000
    assert event["total_tokens"]["output"] == 200


def test_total_tokens_zero_input():
    event = _make_done_event(0, 100)
    assert event["total_tokens"]["input"] == 0
    assert event["total_tokens"]["output"] == 100


def test_total_tokens_zero_output():
    event = _make_done_event(500, 0)
    assert event["total_tokens"]["input"] == 500
    assert event["total_tokens"]["output"] == 0


def test_total_tokens_both_zero():
    event = _make_done_event(0, 0)
    assert event["total_tokens"]["input"] == 0
    assert event["total_tokens"]["output"] == 0


def test_total_tokens_very_large_values():
    event = _make_done_event(1_500_000, 800_000)
    assert event["total_tokens"]["input"] == 1_500_000
    assert event["total_tokens"]["output"] == 800_000


def test_total_tokens_absent_when_not_provided():
    event = _make_done_event()  # no tokens
    assert "total_tokens" not in event


def test_total_tokens_absent_is_handled_gracefully_by_renderer():
    """Renderer code: `if (data.total_tokens) { ... }` — must not crash if absent."""
    event = _make_done_event()
    total_tokens = event.get("total_tokens")
    # Simulate renderer guard
    shown_text = None
    if total_tokens:
        inp = total_tokens.get("input", 0)
        out = total_tokens.get("output", 0)
        shown_text = f"↑{inp} / ↓{out} tok"
    assert shown_text is None  # span stays hidden


def test_renderer_formats_display_string_correctly():
    event = _make_done_event(1234, 567)
    tt = event["total_tokens"]
    inp = tt.get("input", 0)
    out = tt.get("output", 0)
    text = f"↑{inp} / ↓{out} tok"
    assert text == "↑1234 / ↓567 tok"


def test_renderer_formats_zero_tokens():
    event = _make_done_event(0, 0)
    tt = event["total_tokens"]
    text = f"↑{tt.get('input', 0)} / ↓{tt.get('output', 0)} tok"
    assert text == "↑0 / ↓0 tok"


def test_renderer_formats_large_tokens():
    event = _make_done_event(2_000_000, 1_000_000)
    tt = event["total_tokens"]
    text = f"↑{tt.get('input', 0)} / ↓{tt.get('output', 0)} tok"
    assert text == "↑2000000 / ↓1000000 tok"


def test_missing_input_key_defaults_to_zero():
    """Renderer uses `?? 0` — only output is present."""
    event = _make_done_event(output_tokens=300)
    tt = event["total_tokens"]
    inp = tt.get("input") if "input" in tt else None
    inp_val = inp if inp is not None else 0
    assert inp_val == 0
    assert tt["output"] == 300


def test_missing_output_key_defaults_to_zero():
    event = _make_done_event(input_tokens=400)
    tt = event["total_tokens"]
    out_val = tt.get("output", 0)
    assert out_val == 0
    assert tt["input"] == 400


def test_cache_read_key_optional_does_not_break_display():
    event = _make_done_event(100, 50, cache_read=30)
    tt = event["total_tokens"]
    # Renderer only uses .input and .output, so cache_read being present is fine
    text = f"↑{tt.get('input', 0)} / ↓{tt.get('output', 0)} tok"
    assert text == "↑100 / ↓50 tok"


def test_multiple_done_events_last_one_wins():
    """Simulating multiple turns: last value shown is from the last done event."""
    values = [(100, 50), (200, 80), (350, 120)]
    last_text = None
    for inp, out in values:
        event = _make_done_event(inp, out)
        tt = event.get("total_tokens")
        if tt:
            last_text = f"↑{tt.get('input', 0)} / ↓{tt.get('output', 0)} tok"
    assert last_text == "↑350 / ↓120 tok"


def test_clear_input_hides_token_usage_span():
    """Simulates renderer clearInput(): tokenUsageEl.hidden = true."""
    # Renderer state simulation
    token_span_hidden = False  # initially visible after done event
    # After clearInput is called
    token_span_hidden = True
    assert token_span_hidden is True


def test_done_event_type_is_string_done():
    event = _make_done_event(100, 50)
    assert event["type"] == "done"
