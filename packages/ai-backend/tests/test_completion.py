"""Covers inline (ghost-text) completion — TODO.md Phase 1, "Inline AI
Suggestions (Tab Completion)"."""
from __future__ import annotations

import httpx
import pytest

import completion
from completion import build_prompt, clean_completion, complete, is_fim_capable


def test_fim_capability_detection():
    assert is_fim_capable("qwen2.5-coder:1.5b")
    assert is_fim_capable("deepseek-coder-v2:16b")
    assert not is_fim_capable("llama3.1:8b")


def test_fim_prompt_includes_suffix_so_the_model_sees_code_after_the_cursor():
    prompt = build_prompt(prefix="def add(a, b):\n    ", suffix="\n\nprint(add(1,2))", model="qwen2.5-coder:1.5b")
    assert completion.FIM_PREFIX in prompt
    assert completion.FIM_SUFFIX in prompt
    assert completion.FIM_MIDDLE in prompt
    assert "print(add(1,2))" in prompt


def test_non_fim_model_gets_prefix_only():
    prompt = build_prompt(prefix="def add(a, b):\n    ", suffix="\nprint(1)", model="llama3.1:8b")
    assert completion.FIM_PREFIX not in prompt
    assert prompt == "def add(a, b):\n    "


def test_prompt_truncates_from_the_cursor_outward():
    """The tokens nearest the cursor are the ones that matter; the far ends
    are what gets dropped, not the near ones."""
    prefix = "A" * 5000 + "NEAR_CURSOR"
    suffix = "AFTER_CURSOR" + "B" * 5000
    prompt = build_prompt(prefix=prefix, suffix=suffix, model="qwen2.5-coder:1.5b")
    assert "NEAR_CURSOR" in prompt
    assert "AFTER_CURSOR" in prompt
    assert len(prompt) < 3000


def test_clean_strips_leaked_fim_sentinels():
    raw = f"    return a + b{completion.FIM_MIDDLE}<|endoftext|>"
    assert clean_completion(raw, suffix="") == "    return a + b"


def test_clean_does_not_duplicate_text_that_already_follows_the_cursor():
    """A model that re-generates the following line would otherwise produce
    a duplicated closing brace or statement on accept."""
    out = clean_completion("    return a + b\nprint(result)", suffix="\nprint(result)")
    assert "print(result)" not in out


def test_clean_caps_runaway_multiline_output():
    out = clean_completion("\n".join(f"line{i}" for i in range(50)), suffix="")
    assert len(out.split("\n")) <= 8


@pytest.mark.asyncio
async def test_unreachable_ollama_yields_empty_suggestion_not_an_exception(monkeypatch):
    """Completion is speculative UI: a dead backend must degrade to 'no
    suggestion', never an error the editor has to swallow on every keystroke."""

    class _Boom:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, *a, **k): raise httpx.ConnectError("refused")

    monkeypatch.setattr(completion.httpx, "AsyncClient", lambda **k: _Boom())
    result = await complete(prefix="def f():", suffix="")
    assert result["completion"] == ""
    assert result["reason"] == "ollama_unreachable_or_timeout"


@pytest.mark.asyncio
async def test_model_not_found_is_reported_as_a_reason_not_raised(monkeypatch):
    class _Resp:
        def raise_for_status(self): pass
        def json(self): return {"error": "model 'nope' not found"}

    class _Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, *a, **k): return _Resp()

    monkeypatch.setattr(completion.httpx, "AsyncClient", lambda **k: _Client())
    result = await complete(prefix="x", suffix="", model="nope")
    assert result["completion"] == ""
    assert "not found" in result["reason"]


@pytest.mark.asyncio
async def test_successful_completion_is_cleaned_before_returning(monkeypatch):
    class _Resp:
        def raise_for_status(self): pass
        def json(self): return {"response": f"    return a + b{completion.FIM_MIDDLE}   "}

    class _Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, *a, **k): return _Resp()

    monkeypatch.setattr(completion.httpx, "AsyncClient", lambda **k: _Client())
    result = await complete(prefix="def add(a,b):\n", suffix="")
    assert result["completion"] == "    return a + b"
    assert result["reason"] is None


def test_latency_expectations_never_promise_200ms_on_cpu():
    """Section 11 caveat: the 200ms figure is GPU-only and must not be
    stated unconditionally."""
    assert "200ms" not in completion.LATENCY_EXPECTATIONS["cpu_only"]
    assert "3s" in completion.LATENCY_EXPECTATIONS["cpu_only"]


def test_fim_sentinels_are_used_even_with_an_empty_suffix():
    """The sentinels put a base model in 'continue this code' mode. Sending
    a bare prefix instead makes an instruct-tuned model answer
    conversationally ("It looks like you're trying to...") rather than emit
    code — observed live on qwen2.5-coder:1.5b before this was fixed."""
    prompt = build_prompt(prefix="def add(a, b):\n    ", suffix="", model="qwen2.5-coder:1.5b")
    assert completion.FIM_PREFIX in prompt
    assert completion.FIM_MIDDLE in prompt


@pytest.mark.asyncio
async def test_request_uses_raw_mode_to_bypass_the_chat_template(monkeypatch):
    """Without raw=True Ollama wraps the FIM prompt in the model's instruct
    template, which both slows the call (3.6-6.0s vs ~1.9s measured) and
    returns prose instead of code."""
    captured = {}

    class _Resp:
        def raise_for_status(self): pass
        def json(self): return {"response": "return a + b"}

    class _Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, url, json=None, **k):
            captured.update(json or {})
            return _Resp()

    monkeypatch.setattr(completion.httpx, "AsyncClient", lambda **k: _Client())
    await complete(prefix="def add(a,b):\n", suffix="")
    assert captured["raw"] is True
