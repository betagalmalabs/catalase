"""Covers spec Test Case ID: E2E-04 (generate commit message < 3s)."""
from __future__ import annotations

from fastapi.testclient import TestClient

import main


def _client():
    return TestClient(main.app)


SAMPLE_DIFF = """diff --git a/foo.py b/foo.py
index 123..456 100644
--- a/foo.py
+++ b/foo.py
@@ -1,3 +1,5 @@
 def hello():
-    return 1
+    print("hello")
+    return 1
"""


def test_generates_commit_message_from_a_real_diff(monkeypatch):
    async def fake_stream_chat(*, model, message):
        assert "diff --git" in message  # the actual diff reached the model prompt
        yield '"Add print statement to hello function"'

    async def fake_list_models():
        # The route calls ollama.list_models() to decide whether to append
        # a "(using X — Y is not installed)" fallback note (main.py line
        # ~848). Without mocking this, the test depends on whatever's
        # actually installed on the machine running it — this exact test
        # failed on a dev machine that had gemma4:e2b but not
        # LOCAL_FALLBACK_MODEL (qwen2.5-coder:7b) installed, appending an
        # unexpected fallback note the assertion below didn't account for.
        # Mocking it to report LOCAL_FALLBACK_MODEL as installed keeps this
        # test's outcome independent of the host's real Ollama state.
        return [{"name": main.LOCAL_FALLBACK_MODEL}]

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream_chat)
    monkeypatch.setattr(main.ollama, "list_models", fake_list_models)

    resp = _client().post("/git/generate-commit-message", json={"diff": SAMPLE_DIFF})
    body = resp.json()
    assert resp.status_code == 200
    assert body["message"] == "Add print statement to hello function"  # wrapping quotes stripped


def test_empty_diff_returns_actionable_error():
    resp = _client().post("/git/generate-commit-message", json={"diff": ""})
    body = resp.json()
    assert resp.status_code == 400
    assert body["error"]["code"] == "EMPTY_DIFF"
    assert body["error"]["hint"]


def test_ollama_error_sentinel_is_not_returned_as_a_fake_commit_message(monkeypatch):
    """Regression test: ollama_client.py's stream_chat deliberately yields
    a friendly '[catalase] Ollama error: ...' string instead of raising
    (so the chat pipeline stays exercisable without a working local
    model), which this endpoint originally didn't account for — it
    returned that error text as if it were a real generated commit
    message. Verified live against a real misconfigured environment
    before this fix landed."""

    async def fake_stream_chat(*, model, message):
        yield f"[catalase] Ollama error: model '{model}' not found — run `ollama pull {model}` to install it."

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream_chat)

    resp = _client().post("/git/generate-commit-message", json={"diff": SAMPLE_DIFF})
    body = resp.json()
    assert resp.status_code == 200
    assert "message" not in body
    assert body["error"]["code"] in ("MODEL_NOT_FOUND", "UNKNOWN_ERROR")


def test_long_diff_is_truncated_before_prompting(monkeypatch):
    captured = {}

    async def fake_stream_chat(*, model, message):
        captured["message"] = message
        yield "Refactor large file"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream_chat)

    huge_diff = SAMPLE_DIFF + ("+extra line\n" * 5000)  # well over MAX_DIFF_CHARS_FOR_PROMPT
    resp = _client().post("/git/generate-commit-message", json={"diff": huge_diff})
    assert resp.status_code == 200
    assert len(captured["message"]) < len(huge_diff)
    assert "[diff truncated for length]" in captured["message"]
