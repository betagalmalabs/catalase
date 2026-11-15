"""Structured errors for the terminal and AirLLM subsystems (UX-09).

Before this, only chat/file errors carried {code, message, hint}; terminal
failures surfaced as raw text, so the user saw what broke but never what to
do about it."""
from __future__ import annotations

import pytest

from errors import classify_airllm_error, classify_terminal_error


@pytest.mark.parametrize(
    "exc,expected_code",
    [
        (FileNotFoundError("spawn bash ENOENT"), "TERMINAL_SHELL_NOT_FOUND"),
        (PermissionError("EACCES: permission denied"), "TERMINAL_PERMISSION_DENIED"),
        (OSError("write EPIPE"), "TERMINAL_DISCONNECTED"),
        (RuntimeError("something unusual"), "TERMINAL_ERROR"),
    ],
)
def test_terminal_errors_are_classified(exc, expected_code):
    err = classify_terminal_error(exc, shell="bash")
    assert err.code == expected_code


def test_every_terminal_error_tells_the_user_what_to_do():
    """UX-09: a message without a hint is the failure mode this exists to
    prevent."""
    for exc in (FileNotFoundError("ENOENT"), PermissionError("EACCES"), OSError("EPIPE"), RuntimeError("x")):
        err = classify_terminal_error(exc)
        assert err.message and err.hint
        assert err.code.startswith("TERMINAL_")


def test_terminal_error_names_the_shell_when_known():
    err = classify_terminal_error(FileNotFoundError("ENOENT"), shell="pwsh")
    assert "pwsh" in err.message


def test_terminal_error_is_readable_without_a_shell_name():
    err = classify_terminal_error(FileNotFoundError("ENOENT"))
    assert "the configured shell" in err.message


@pytest.mark.parametrize(
    "exc,expected_code",
    [
        (MemoryError("out of memory"), "AIRLLM_OUT_OF_MEMORY"),
        (FileNotFoundError("No such file: model.safetensors"), "AIRLLM_MODEL_NOT_FOUND"),
        (RuntimeError("layer load failed"), "AIRLLM_ERROR"),
    ],
)
def test_airllm_errors_are_classified(exc, expected_code):
    assert classify_airllm_error(exc).code == expected_code


def test_airllm_oom_hint_mentions_the_real_constraint():
    """AirLLM's documented requirement is NVMe-class storage plus free RAM;
    a generic "try again" hint would send the user nowhere."""
    err = classify_airllm_error(MemoryError("cuda out of memory"))
    assert "NVMe" in err.hint or "RAM" in err.hint


def test_structured_errors_serialize_for_the_websocket():
    d = classify_terminal_error(FileNotFoundError("ENOENT"), shell="bash").to_dict()
    assert d["type"] == "error"
    assert set(d) == {"type", "code", "message", "hint"}
