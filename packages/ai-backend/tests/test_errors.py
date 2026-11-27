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


def test_read_timeout_blames_model_size_not_connectivity():
    """A heavy model on a light machine times out mid-answer. That used to
    fall through to UNKNOWN_ERROR ("Something went wrong talking to ..."),
    or be reported as a connection failure, both of which sent users to
    check whether Ollama was running -- it was, it just could not finish."""
    import httpx

    err = classify_exception(httpx.ReadTimeout("timed out"), model="qwen2.5-coder:32b")
    assert err.code == "MODEL_TIMEOUT"
    assert "qwen2.5-coder:32b" in err.message
    assert "too large" in err.hint.lower()
    assert "ollama serve" not in err.hint.lower()


def test_connect_timeout_is_a_timeout_not_a_connection_error():
    """httpx.ConnectTimeout subclasses TimeoutException but its class name
    also contains "Connect", so branch order decides which message wins."""
    import httpx

    assert classify_exception(httpx.ConnectTimeout("timed out"), model="m").code == "MODEL_TIMEOUT"


def test_genuine_connect_error_still_reports_connectivity():
    """The timeout branch must not swallow a real unreachable-daemon case."""
    import httpx

    err = classify_exception(httpx.ConnectError("connection refused"), model="qwen2.5-coder:7b")
    assert err.code == "CONNECTION_FAILED"


def test_unknown_exception_never_leaks_raw_traceback():
    err = classify_exception(ValueError("some obscure internal detail"), model="llama3.1:8b")
    assert err.code == "UNKNOWN_ERROR"
    assert "some obscure internal detail" not in err.message
    assert "llama3.1:8b" in err.message
