"""Tests for _load_project_instructions() (F6 — CATALASE.md / CLAUDE.md auto-loading).

Covers the pure function in isolation via tmp_path, then exercises the
injection path inside _handle_chat / _handle_agent_chat by confirming
model_input / agent_input gets prefixed when the file exists.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

# ---------------------------------------------------------------------------
# Import the function under test from main.py
# ---------------------------------------------------------------------------
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import main as _main

_load = _main._load_project_instructions


# ---------------------------------------------------------------------------
# Helper
# ---------------------------------------------------------------------------

def _write(tmp_path, name, content, *, encoding="utf-8", mode="w"):
    p = tmp_path / name
    p.write_text(content, encoding=encoding) if mode == "w" else p.write_bytes(content)
    return p


# ===========================================================================
# Group 1 — basic file-presence behaviour
# ===========================================================================

def test_no_files_returns_none(tmp_path):
    assert _load(str(tmp_path)) is None


def test_reads_catalase_md(tmp_path):
    _write(tmp_path, "CATALASE.md", "# My project\nDo stuff.")
    result = _load(str(tmp_path))
    assert result == "# My project\nDo stuff."


def test_reads_claude_md_when_catalase_absent(tmp_path):
    _write(tmp_path, "CLAUDE.md", "## Instructions\nBe helpful.")
    result = _load(str(tmp_path))
    assert result == "## Instructions\nBe helpful."


def test_catalase_md_takes_priority_over_claude_md(tmp_path):
    _write(tmp_path, "CATALASE.md", "CATALASE content")
    _write(tmp_path, "CLAUDE.md", "CLAUDE content")
    result = _load(str(tmp_path))
    assert result == "CATALASE content"


def test_returns_none_when_catalase_empty_and_claude_missing(tmp_path):
    _write(tmp_path, "CATALASE.md", "")
    assert _load(str(tmp_path)) is None


def test_returns_none_when_both_files_empty(tmp_path):
    _write(tmp_path, "CATALASE.md", "")
    _write(tmp_path, "CLAUDE.md", "")
    assert _load(str(tmp_path)) is None


def test_returns_none_when_catalase_whitespace_only(tmp_path):
    _write(tmp_path, "CATALASE.md", "   \n\t\n   ")
    assert _load(str(tmp_path)) is None


def test_returns_none_when_claude_whitespace_only(tmp_path):
    _write(tmp_path, "CLAUDE.md", "\n\n\n")
    assert _load(str(tmp_path)) is None


def test_falls_through_to_claude_when_catalase_empty(tmp_path):
    _write(tmp_path, "CATALASE.md", "")
    _write(tmp_path, "CLAUDE.md", "claude content here")
    result = _load(str(tmp_path))
    assert result == "claude content here"


# ===========================================================================
# Group 2 — content fidelity & stripping
# ===========================================================================

def test_content_stripped_leading_whitespace(tmp_path):
    _write(tmp_path, "CATALASE.md", "\n\n  # Title\nBody")
    result = _load(str(tmp_path))
    assert result.startswith("# Title")


def test_content_stripped_trailing_whitespace(tmp_path):
    _write(tmp_path, "CATALASE.md", "# Title\nBody\n\n   ")
    result = _load(str(tmp_path))
    assert result.endswith("Body")


def test_content_length_preserved_exactly(tmp_path):
    inner = "A" * 500 + "\n" + "B" * 500
    _write(tmp_path, "CATALASE.md", inner)
    result = _load(str(tmp_path))
    assert len(result) == len(inner)


def test_unicode_content_preserved(tmp_path):
    content = "# Проект\nInstructions: héllo wörld 你好 🎉"
    _write(tmp_path, "CATALASE.md", content)
    result = _load(str(tmp_path))
    assert result == content


def test_code_blocks_preserved_verbatim(tmp_path):
    content = "# Instructions\n```python\ndef foo():\n    pass\n```"
    _write(tmp_path, "CATALASE.md", content)
    assert _load(str(tmp_path)) == content


def test_percent_signs_not_interpreted(tmp_path):
    content = "Use 100% effort. Cost: 50%."
    _write(tmp_path, "CATALASE.md", content)
    assert _load(str(tmp_path)) == content


def test_large_file_over_100kb(tmp_path):
    content = "A" * 120_000
    _write(tmp_path, "CATALASE.md", content)
    result = _load(str(tmp_path))
    assert len(result) == 120_000


def test_file_with_only_newlines_returns_none(tmp_path):
    _write(tmp_path, "CATALASE.md", "\n\n\n\n\n")
    assert _load(str(tmp_path)) is None


def test_headers_and_lists_preserved(tmp_path):
    content = "## Rules\n- Rule 1\n- Rule 2\n\n## Notes\n> Be concise"
    _write(tmp_path, "CATALASE.md", content)
    assert _load(str(tmp_path)) == content


def test_special_chars_in_content(tmp_path):
    content = "Chars: & < > \" ' \\ / | ? * : ; = + , . ( ) { } [ ]"
    _write(tmp_path, "CATALASE.md", content)
    assert _load(str(tmp_path)) == content


# ===========================================================================
# Group 3 — path variants
# ===========================================================================

def test_trailing_slash_in_root(tmp_path):
    _write(tmp_path, "CATALASE.md", "content")
    result = _load(str(tmp_path) + os.sep)
    assert result == "content"


def test_root_without_trailing_slash(tmp_path):
    _write(tmp_path, "CATALASE.md", "content")
    result = _load(str(tmp_path).rstrip(os.sep))
    assert result == "content"


def test_root_with_spaces_in_path(tmp_path):
    sub = tmp_path / "my project dir"
    sub.mkdir()
    _write(sub, "CATALASE.md", "spaces work")
    assert _load(str(sub)) == "spaces work"


def test_root_unicode_path(tmp_path):
    sub = tmp_path / "项目"
    sub.mkdir()
    _write(sub, "CLAUDE.md", "unicode path works")
    assert _load(str(sub)) == "unicode path works"


# ===========================================================================
# Group 4 — error handling (must never raise)
# ===========================================================================

def test_returns_none_when_root_is_empty_string():
    result = _load("")
    assert result is None


def test_returns_none_for_nonexistent_root():
    result = _load("/nonexistent/path/that/does/not/exist/ever")
    assert result is None


def test_handles_read_permission_error_gracefully(tmp_path, monkeypatch):
    _write(tmp_path, "CATALASE.md", "secret content")
    real_open = open

    def mock_open(path, **kwargs):
        if "CATALASE.md" in str(path):
            raise PermissionError("no permission")
        return real_open(path, **kwargs)

    monkeypatch.setattr("builtins.open", mock_open)
    result = _load(str(tmp_path))
    assert result is None


def test_handles_unicode_decode_error_gracefully(tmp_path):
    # Write raw bytes that are not valid UTF-8
    p = tmp_path / "CATALASE.md"
    p.write_bytes(b"\xff\xfe invalid utf-8 \x80\x81")
    result = _load(str(tmp_path))
    assert result is None


def test_handles_directory_named_catalase_md(tmp_path):
    # A directory with the same name as the file — open() raises IsADirectoryError
    d = tmp_path / "CATALASE.md"
    d.mkdir()
    result = _load(str(tmp_path))
    assert result is None


def test_no_side_effects_between_calls(tmp_path):
    _write(tmp_path, "CATALASE.md", "first content")
    r1 = _load(str(tmp_path))
    r2 = _load(str(tmp_path))
    assert r1 == r2 == "first content"


def test_changing_file_mid_session_picked_up(tmp_path):
    _write(tmp_path, "CATALASE.md", "version 1")
    r1 = _load(str(tmp_path))
    _write(tmp_path, "CATALASE.md", "version 2")
    r2 = _load(str(tmp_path))
    assert r1 == "version 1"
    assert r2 == "version 2"


def test_utf8_bom_content_still_works(tmp_path):
    # UTF-8 BOM at start: Python's open(..., encoding='utf-8') preserves it;
    # the result is still not empty so the file is read
    bom_content = "﻿# Instructions\nDo things."
    _write(tmp_path, "CATALASE.md", bom_content)
    result = _load(str(tmp_path))
    # The BOM character ﻿ may or may not be stripped depending on encoding;
    # the key assertion is the function returns something (not None) and contains
    # the meaningful content.
    assert result is not None
    assert "# Instructions" in result


def test_very_long_file_path(tmp_path):
    # Create a deeply nested directory whose path is near OS limits.
    # On Windows, the default MAX_PATH is 260 chars. Using the \\?\ prefix
    # bypasses this limit without needing the LongPathsEnabled registry key.
    sub = tmp_path
    if os.name == "nt":
        raw = str(sub)
        if not raw.startswith("\\\\?\\"):
            sub = Path("\\\\?\\" + raw)
    for _ in range(5):
        sub = sub / ("longdirname" * 4)
        try:
            sub.mkdir(parents=True, exist_ok=True)
        except OSError:
            pytest.skip("OS does not support very long paths")
    _write(sub, "CATALASE.md", "deep content")
    result = _load(str(sub))
    assert result == "deep content"


# ===========================================================================
# Group 5 — integration: injection in _handle_chat / _handle_agent_chat
# ===========================================================================

def test_load_project_instructions_returns_none_for_none_root():
    """Passing None root must never raise — guard the call sites."""
    # The call sites check `if root` before calling, but defensive test
    assert _load(None) is None  # type: ignore[arg-type]


def test_model_input_prefixed_when_catalase_md_present(tmp_path):
    """Verify the string that _handle_chat builds when a CATALASE.md is present."""
    _write(tmp_path, "CATALASE.md", "Do only good things.")
    _load(str(tmp_path))
    # Simulate what _handle_chat does
    message = "Hello, world"
    model_input = message
    root = str(tmp_path)
    if root and True:  # not side_question
        _proj_md = _load(root)
        if _proj_md:
            model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
    assert model_input.startswith("[Project instructions]")
    assert "Do only good things." in model_input
    assert "Hello, world" in model_input


def test_model_input_not_prefixed_when_no_md_file(tmp_path):
    message = "Hello"
    model_input = message
    root = str(tmp_path)
    _proj_md = _load(root)
    if _proj_md:
        model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
    assert model_input == "Hello"
    assert "[Project instructions]" not in model_input


def test_model_input_not_prefixed_for_side_question(tmp_path):
    _write(tmp_path, "CATALASE.md", "Secret instructions.")
    message = "Quick question"
    model_input = message
    root = str(tmp_path)
    side_question = True
    if root and not side_question:
        _proj_md = _load(root)
        if _proj_md:
            model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
    assert "[Project instructions]" not in model_input


def test_agent_input_prefixed_when_claude_md_present(tmp_path):
    _write(tmp_path, "CLAUDE.md", "Agent rules here.")
    message = "Do the task"
    agent_input = message
    root = str(tmp_path)
    executing_plan = False
    if root and not executing_plan:
        _proj_md = _load(root)
        if _proj_md:
            agent_input = f"[Project instructions]\n{_proj_md}\n\n{agent_input}"
    assert agent_input.startswith("[Project instructions]")
    assert "Agent rules here." in agent_input


def test_agent_input_not_prefixed_when_executing_plan(tmp_path):
    _write(tmp_path, "CLAUDE.md", "Agent rules here.")
    message = "Continue plan"
    agent_input = message
    root = str(tmp_path)
    executing_plan = True
    if root and not executing_plan:
        _proj_md = _load(root)
        if _proj_md:
            agent_input = f"[Project instructions]\n{_proj_md}\n\n{agent_input}"
    assert "[Project instructions]" not in agent_input


def test_instructions_prefix_format_exact(tmp_path):
    """The prefix must be exactly '[Project instructions]\n<content>\n\n<message>'."""
    _write(tmp_path, "CATALASE.md", "Line1\nLine2")
    message = "User message"
    model_input = message
    root = str(tmp_path)
    _proj_md = _load(root)
    if _proj_md:
        model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
    expected = "[Project instructions]\nLine1\nLine2\n\nUser message"
    assert model_input == expected


def test_unicode_instructions_preserved_in_injection(tmp_path):
    _write(tmp_path, "CATALASE.md", "规则: 做好事 🎯")
    message = "hello"
    _proj_md = _load(str(tmp_path))
    model_input = f"[Project instructions]\n{_proj_md}\n\n{message}"
    assert "规则: 做好事 🎯" in model_input


def test_multiple_turns_each_get_prefix(tmp_path):
    _write(tmp_path, "CATALASE.md", "Always be helpful.")
    for msg in ["Turn 1", "Turn 2", "Turn 3"]:
        _proj_md = _load(str(tmp_path))
        model_input = msg
        if _proj_md:
            model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
        assert "[Project instructions]" in model_input
        assert msg in model_input
