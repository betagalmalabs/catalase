"""Conversation-history threading (IT-07) and the prompt-assembly rules
around it. Before this, every chat message was an isolated completion, so a
follow-up like "now make it async" had no referent."""
from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


class _FakePMP:
    """Stands in for PMPStore so these tests exercise prompt assembly rather
    than SQLite."""

    def __init__(self, turns):
        self._turns = turns
        self.appended = []
        # main.py now wraps every PMPStore call in `async with pmp._lock:`
        # (real concurrent multi-agent execution) -- this fake needs one too
        # to match the real class's shape.
        self._lock = asyncio.Lock()

    def append_turn(self, session_id, role, content):
        self.appended.append((role, content))
        self._turns.append((role, content))
        return len(self._turns)  # a plausible-looking turn_id, real PMPStore.append_turn now returns one too

    def touch_session(self, session_id):
        pass

    def history(self, session_id, limit=10):
        return self._turns[-limit:]

    def relevant(self, message, limit=3):
        return []


def _capture_model_input(monkeypatch, pmp):
    """Runs a chat turn and returns exactly what was sent to the model."""
    captured = {}

    async def fake_stream(*, model, message):
        captured["model_input"] = message
        yield "ok"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)
    monkeypatch.setattr(main, "_get_pmp_store", lambda root: pmp)
    return captured


def test_prior_turns_are_threaded_into_the_prompt(monkeypatch, client):
    pmp = _FakePMP([("user", "write a function that adds two numbers"),
                    ("assistant", "def add(a, b): return a + b")])
    captured = _capture_model_input(monkeypatch, pmp)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "now make it async",
            "model": "qwen2.5-coder:1.5b",
            "session_id": "s1", "root": "/tmp/ws",
        })
        while ws.receive_json()["type"] != "done":
            pass

    sent = captured["model_input"]
    assert "Earlier in this conversation:" in sent
    assert "write a function that adds two numbers" in sent
    assert "def add(a, b): return a + b" in sent
    assert "now make it async" in sent


def test_the_current_turn_is_not_repeated_as_history(monkeypatch, client):
    """The turn is persisted before the prompt is built; including it as
    'history' too would make the model think the user asked twice."""
    pmp = _FakePMP([("user", "first question")])
    captured = _capture_model_input(monkeypatch, pmp)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "second question",
            "model": "qwen2.5-coder:1.5b",
            "session_id": "s1", "root": "/tmp/ws",
        })
        while ws.receive_json()["type"] != "done":
            pass

    sent = captured["model_input"]
    history_part = sent.split("User message:")[0]
    assert history_part.count("second question") == 0


def test_history_is_bounded_so_a_long_session_cannot_crowd_out_the_code(monkeypatch, client):
    pmp = _FakePMP([(("user" if i % 2 == 0 else "assistant"), f"turn number {i}") for i in range(40)])
    captured = _capture_model_input(monkeypatch, pmp)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "latest",
            "model": "qwen2.5-coder:1.5b",
            "session_id": "s1", "root": "/tmp/ws",
        })
        while ws.receive_json()["type"] != "done":
            pass

    sent = captured["model_input"]
    # Count whole turns, not substrings: "turn number 3" also matches
    # "turn number 34", which would inflate the count.
    haystack = sent + "\n"
    included = sum(1 for i in range(40) if f"turn number {i}\n" in haystack)
    assert included <= main.CHAT_HISTORY_TURNS
    assert "turn number 0\n" not in haystack  # oldest dropped, not newest
    assert "turn number 39" in sent  # most recent kept


def test_side_questions_do_not_pull_in_history(monkeypatch, client):
    """/btw is explicitly a throwaway aside — threading the main
    conversation into it would defeat the point."""
    pmp = _FakePMP([("user", "main thread question"), ("assistant", "main thread answer")])
    captured = _capture_model_input(monkeypatch, pmp)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what does PTY stand for?",
            "model": "qwen2.5-coder:1.5b",
            "session_id": "s1", "root": "/tmp/ws",
            "side_question": True,
        })
        while ws.receive_json()["type"] != "done":
            pass

    assert "main thread question" not in captured["model_input"]


def test_it07_switching_model_mid_session_keeps_the_thread(monkeypatch, client):
    """IT-07: the follow-up must use the newly selected model AND still
    carry the earlier context. Threading is what makes the second half
    possible at all."""
    pmp = _FakePMP([("user", "explain decorators"), ("assistant", "a decorator wraps a function")])
    seen_models = []

    async def fake_stream(*, model, message):
        seen_models.append(model)
        if "explain decorators" in message:
            seen_models.append("HAD_CONTEXT")
        yield "ok"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)
    monkeypatch.setattr(main, "_get_pmp_store", lambda root: pmp)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "give an example",
            "model": "llama3.1:8b",  # switched from the earlier model
            "session_id": "s1", "root": "/tmp/ws",
        })
        while ws.receive_json()["type"] != "done":
            pass

    assert "llama3.1:8b" in seen_models
    assert "HAD_CONTEXT" in seen_models
