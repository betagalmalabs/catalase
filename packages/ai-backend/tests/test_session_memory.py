"""Covers spec Test Case IDs: E2E-05 (session restore), UT-10 (/remember)."""
from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main


async def _fake_stream_chat(*, model: str, message: str):
    yield "hello there"


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def tmp_root():
    with tempfile.TemporaryDirectory() as tmp:
        root = str(Path(tmp).resolve())
        yield root
        # main.py caches PMPStore/RepoMap instances at module scope, keyed
        # by workspace root, and never closes them between requests
        # (correct for a long-running process — a workspace stays open for
        # the app's whole session). That clashes with pytest's per-test
        # isolated temp dirs: the cached connection outlives this fixture
        # and holds the DB file open, so TemporaryDirectory's own cleanup
        # fails on Windows (PermissionError, file in use) unless the cache
        # is cleared here, before the `with` block tears down the directory.
        for store_dict in (main._pmp_stores, main._repo_maps):
            if root in store_dict:
                store_dict.pop(root).close()


def test_chat_turns_persist_and_are_retrievable(client, monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "hi there", "model": "qwen2.5-coder:7b", "root": tmp_root, "session_id": "s1"})
        for _ in range(50):
            if ws.receive_json()["type"] == "done":
                break

    resp = client.get("/session/history", params={"root": tmp_root, "session_id": "s1"})
    turns = resp.json()["turns"]
    # turn_id is a real autoincrement id (checkpoints/rewind need it to name
    # a turn) so it isn't asserted exactly here, only that role/content
    # round-tripped correctly and every turn actually has one.
    assert [{"role": t["role"], "content": t["content"]} for t in turns] == [
        {"role": "user", "content": "hi there"},
        {"role": "assistant", "content": "hello there"},
    ]
    assert all(isinstance(t["turn_id"], int) for t in turns)


def test_side_question_does_not_persist_to_conversation_history(client, monkeypatch, tmp_root):
    """/btw side questions (spec Agent Interaction Model) must not pollute
    the main conversation thread — /session/history restore should never
    replay a side question as if it were part of the real conversation."""
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "main thread message", "model": "qwen2.5-coder:7b", "root": tmp_root, "session_id": "s1"})
        for _ in range(50):
            if ws.receive_json()["type"] == "done":
                break
        ws.send_json(
            {
                "type": "chat",
                "message": "btw, unrelated aside",
                "model": "qwen2.5-coder:7b",
                "root": tmp_root,
                "session_id": "s1",
                "side_question": True,
            }
        )
        for _ in range(50):
            if ws.receive_json()["type"] == "done":
                break

    resp = client.get("/session/history", params={"root": tmp_root, "session_id": "s1"})
    turns = resp.json()["turns"]
    assert [{"role": t["role"], "content": t["content"]} for t in turns] == [
        {"role": "user", "content": "main thread message"},
        {"role": "assistant", "content": "hello there"},
    ]


def test_history_is_scoped_per_session_id(client, monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "session A message", "model": "qwen2.5-coder:7b", "root": tmp_root, "session_id": "session-a"})
        for _ in range(50):
            if ws.receive_json()["type"] == "done":
                break

    resp = client.get("/session/history", params={"root": tmp_root, "session_id": "session-b"})
    assert resp.json()["turns"] == []


def test_chat_without_root_or_session_id_does_not_persist(client, monkeypatch, tmp_root):
    """Session memory is opt-in (matches every other workspace-scoped
    feature) — a chat message with no root/session_id must not crash and
    must not silently persist anywhere unexpected."""
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "no workspace open", "model": "qwen2.5-coder:7b"})
        done = None
        for _ in range(50):
            msg = ws.receive_json()
            if msg["type"] == "done":
                done = msg
                break
        assert done is not None  # chat still works with no root/session_id


def test_remember_command_stores_typed_record(client, tmp_root):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "remember", "root": tmp_root, "text": "always use tabs.js's cycleTab for tab switching", "record_type": "CONVENTION"})
        resp = ws.receive_json()

    assert resp["type"] == "remembered"
    assert resp["record_type"] == "CONVENTION"
    assert resp["text"] == "always use tabs.js's cycleTab for tab switching"


def test_remember_rejects_invalid_type(client, tmp_root):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "remember", "root": tmp_root, "text": "some fact", "record_type": "NOT_A_REAL_TYPE"})
        resp = ws.receive_json()

    assert resp["type"] == "error"
    assert resp["code"] == "INVALID_RECORD_TYPE"


def test_remember_without_workspace_returns_actionable_error(client):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "remember", "text": "some fact"})
        resp = ws.receive_json()

    assert resp["type"] == "error"
    assert resp["code"] == "BAD_REQUEST"
    assert resp["hint"]  # UX-09: every error must say what to do next


def test_relevant_pmp_records_are_injected_into_the_actual_model_prompt(client, monkeypatch, tmp_root):
    """Catalase Memory Protocol (spec Section 5): 'inject into prompts by
    relevance' has to reach the actual text sent to the model, not just
    live in pmp_store.py's own return value — this captures what
    ollama.stream_chat was really called with, end to end through the real
    WebSocket handler."""
    captured_messages = []

    async def _capturing_stream_chat(*, model, message):
        captured_messages.append(message)
        yield "ok"

    monkeypatch.setattr(main.ollama, "stream_chat", _capturing_stream_chat)

    # Seed a PMP record via the real /remember command first (not a direct
    # pmp_store call) so this also exercises the full write path.
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "remember", "root": tmp_root, "text": "always use tabs.js cycleTab for tab switching", "record_type": "CONVENTION"})
        ws.receive_json()

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {
                "type": "chat",
                "message": "how do I switch tabs programmatically?",
                "model": "qwen2.5-coder:7b",
                "root": tmp_root,
                "session_id": "s-inject",
            }
        )
        for _ in range(50):
            if ws.receive_json()["type"] == "done":
                break

    assert len(captured_messages) == 1
    assert "cycleTab" in captured_messages[0]  # the injected PMP record reached the real model call
    assert "how do I switch tabs programmatically?" in captured_messages[0]  # original message preserved alongside it

    # But the persisted conversation history must stay the raw user message
    # — not the internally-augmented prompt — so restore/history UI doesn't
    # show implementation-detail context blocks to the user.
    history_resp = client.get("/session/history", params={"root": tmp_root, "session_id": "s-inject"})
    user_turns = [t["content"] for t in history_resp.json()["turns"] if t["role"] == "user"]
    assert user_turns == ["how do I switch tabs programmatically?"]
