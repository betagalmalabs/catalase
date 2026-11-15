"""Covers Humanizer guardrails (spec Section 14 ethical boundaries)."""
import pytest

from humanizer import HumanizeRequest, humanize, is_allowed, strip_banned_transitions


def test_allowed_contexts():
    assert is_allowed(".md", None) is True
    assert is_allowed(None, "commit_message") is True
    assert is_allowed(".py", None) is False
    assert is_allowed(".ts", "some_other_context") is False


def test_refuses_source_code_files():
    with pytest.raises(ValueError):
        humanize(HumanizeRequest(text="def foo(): pass", file_extension=".py"))


def test_strips_banned_transitions():
    text = "Furthermore, it is important to note that this works. Leveraging the API is easy."
    result = strip_banned_transitions(text)
    lowered = result.lower()
    assert "furthermore" not in lowered
    assert "it is important to note" not in lowered
    assert "leveraging" not in lowered
