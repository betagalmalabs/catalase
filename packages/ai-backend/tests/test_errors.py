"""Covers structured error classification (spec UX-09: every error states
what went wrong, why, and what to do next — never a bare exception string)."""
from errors import classify_exception


class FakeAuthError(Exception):
    pass


class FakeRateLimitError(Exception):
    pass


class FakeConnectError(Exception):
    pass


def test_missing_api_key_is_actionable():
    err = classify_exception(FakeAuthError("litellm.AuthenticationError: Missing Anthropic API Key"), model="claude-sonnet-4")
    assert err.code == "MISSING_API_KEY"
    assert "claude-sonnet-4" in err.message
    assert "Settings" in err.hint


def test_rate_limit_is_actionable():
    err = classify_exception(FakeRateLimitError("rate limited"), model="gpt-4")
    assert err.code == "RATE_LIMITED"
    assert "retry" in err.hint.lower() or "different model" in err.hint.lower()


def test_connection_failure_is_actionable():
    err = classify_exception(FakeConnectError("connection refused"), model="qwen2.5-coder:7b")
    assert err.code == "CONNECTION_FAILED"
    assert "ollama" in err.hint.lower()


def test_unknown_exception_never_leaks_raw_traceback():
    err = classify_exception(ValueError("some obscure internal detail"), model="llama3.1:8b")
    assert err.code == "UNKNOWN_ERROR"
    assert "some obscure internal detail" not in err.message
    assert "llama3.1:8b" in err.message
