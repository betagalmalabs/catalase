"""Multiple concurrent conversations (session browser) and checkpoints/
rewind -- Claude Code VS Code extension parity gaps. Catalase previously had
exactly one implicit session per workspace and only per-tool-call undo, with
no conversation-wide rewind/fork."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


# --- Sessions ------------------------------------------------------------

def test_create_and_list_sessions(client, tmp_path):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "create_session", "root": str(tmp_path), "session_id": "s1", "title": "First chat"})
        created = ws.receive_json()
        assert created["type"] == "session_created"
        assert created["session_id"] == "s1"

        ws.send_json({"type": "list_sessions", "root": str(tmp_path)})
        listed = ws.receive_json()
        assert listed["type"] == "sessions_list"
        assert any(s["id"] == "s1" and s["title"] == "First chat" for s in listed["sessions"])


def test_session_gets_a_derived_title_from_first_user_turn_when_untitled(client, monkeypatch, tmp_path):
    # Mocked at the model seam like every other test in this file -- this one
    # previously called the REAL agent_completion (plan mode), so on any
    # machine without a live Ollama serving qwen2.5-coder:1.5b the call
    # errored, plan_proposed never arrived, and this test's
    # `while ... != "plan_proposed"` loop blocked forever: the whole suite
    # hung at this exact test on Ollama-less machines (found 2026-10-29 while
    # verifying the live permission-switch fix; also means CI's pytest job
    # could never have completed this file either).
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        return {"content": "Plan: open calculator.html and fix the bug.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "create_session", "root": str(tmp_path), "session_id": "s1"})
        ws.receive_json()

        ws.send_json({
            "type": "agent_chat", "message": "fix the bug in calculator.html", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "s1", "permission_mode": "plan",
        })
        while ws.receive_json()["type"] != "plan_proposed":
            pass

        ws.send_json({"type": "list_sessions", "root": str(tmp_path)})
        listed = ws.receive_json()
    session = next(s for s in listed["sessions"] if s["id"] == "s1")
    assert "fix the bug" in session["title"]


def test_rename_session(client, tmp_path):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "create_session", "root": str(tmp_path), "session_id": "s1"})
        ws.receive_json()
        ws.send_json({"type": "rename_session", "root": str(tmp_path), "session_id": "s1", "title": "Renamed"})
        renamed = ws.receive_json()
        assert renamed == {"type": "session_renamed", "session_id": "s1", "title": "Renamed"}

        ws.send_json({"type": "list_sessions", "root": str(tmp_path)})
        listed = ws.receive_json()
    assert any(s["id"] == "s1" and s["title"] == "Renamed" for s in listed["sessions"])


def test_rename_session_rejects_empty_title(client, tmp_path):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "rename_session", "root": str(tmp_path), "session_id": "s1", "title": "  "})
        result = ws.receive_json()
    assert result["type"] == "error"
    assert result["code"] == "BAD_REQUEST"


def test_archive_and_unarchive_session(client, tmp_path):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "create_session", "root": str(tmp_path), "session_id": "s1"})
        ws.receive_json()

        ws.send_json({"type": "archive_session", "root": str(tmp_path), "session_id": "s1"})
        archived = ws.receive_json()
        assert archived == {"type": "session_archived", "session_id": "s1", "archived": True}

        ws.send_json({"type": "list_sessions", "root": str(tmp_path)})
        listed = ws.receive_json()
        assert not any(s["id"] == "s1" for s in listed["sessions"])  # excluded by default

        ws.send_json({"type": "list_sessions", "root": str(tmp_path), "include_archived": True})
        listed_all = ws.receive_json()
        assert any(s["id"] == "s1" and s["archived"] for s in listed_all["sessions"])

        ws.send_json({"type": "archive_session", "root": str(tmp_path), "session_id": "s1", "unarchive": True})
        unarchived = ws.receive_json()
        assert unarchived == {"type": "session_archived", "session_id": "s1", "archived": False}


def test_a_plain_chat_turn_creates_a_session_row_even_without_create_session(client, monkeypatch, tmp_path):
    """A session_id minted client-side before ever calling create_session
    (the pre-multi-session default-session path) must still show up in the
    session browser once a turn happens against it -- touch_session's
    INSERT OR IGNORE covers this."""
    async def fake_stream_chat(*, model, message):
        yield "hi"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "hello", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "legacy-session",
        })
        while ws.receive_json()["type"] != "done":
            pass

        ws.send_json({"type": "list_sessions", "root": str(tmp_path)})
        listed = ws.receive_json()
    assert any(s["id"] == "legacy-session" for s in listed["sessions"])


# --- Checkpoints / rewind --------------------------------------------------

def test_rewind_reverts_a_file_write_and_truncates_conversation(client, monkeypatch, tmp_path):
    call_count = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return {"content": None, "tool_calls": [{
                "id": "call_1", "name": "write_file",
                "arguments": json.dumps({"path": "a.txt", "content": "version 1"}),
            }]}
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "write a.txt", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "s1", "permission_mode": "edit_automatically",
        })
        turn_id = None
        while True:
            data = ws.receive_json()
            if data["type"] == "agent_done":
                break

        # Find the turn_id for the user turn via session history.
        history_resp = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1"})
        user_turn = next(t for t in history_resp.json()["turns"] if t["role"] == "user")
        turn_id = user_turn["turn_id"]

        assert (tmp_path / "a.txt").read_text() == "version 1"

        ws.send_json({
            "type": "rewind_to_turn", "root": str(tmp_path), "session_id": "s1",
            "turn_id": turn_id - 1, "mode": "code_only",
        })
        rewind_result = ws.receive_json()

    assert rewind_result["type"] == "rewind_result"
    assert rewind_result["failed"] is None
    assert "call_1" in rewind_result["reverted_call_ids"]
    assert not (tmp_path / "a.txt").exists()  # file was newly created -- undo removes it


def test_rewind_both_mode_also_truncates_conversation_history(client, monkeypatch, tmp_path):
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {"content": None, "tool_calls": [{
                "id": "call_1", "name": "write_file",
                "arguments": json.dumps({"path": "a.txt", "content": "hello"}),
            }]}
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "write a.txt", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "s1", "permission_mode": "edit_automatically",
        })
        while ws.receive_json()["type"] != "agent_done":
            pass

        history_resp = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1"})
        turns_before = history_resp.json()["turns"]
        assert len(turns_before) >= 1
        user_turn_id = next(t["turn_id"] for t in turns_before if t["role"] == "user")

        ws.send_json({
            "type": "rewind_to_turn", "root": str(tmp_path), "session_id": "s1",
            "turn_id": user_turn_id - 1, "mode": "both",
        })
        rewind_result = ws.receive_json()

    assert rewind_result["conversation_truncated"] is True
    history_resp_after = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1"})
    assert history_resp_after.json()["turns"] == []


def test_rewind_skips_calls_with_no_undo_payload(client, monkeypatch, tmp_path):
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {"content": None, "tool_calls": [{
                "id": "call_1", "name": "run_shell_command",
                "arguments": json.dumps({"command": "echo hi"}),
            }]}
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "run echo", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "s1", "permission_mode": "edit_automatically",
        })
        while ws.receive_json()["type"] != "agent_done":
            pass

        history_resp = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1"})
        user_turn_id = next(t["turn_id"] for t in history_resp.json()["turns"] if t["role"] == "user")

        ws.send_json({
            "type": "rewind_to_turn", "root": str(tmp_path), "session_id": "s1",
            "turn_id": user_turn_id - 1, "mode": "code_only",
        })
        rewind_result = ws.receive_json()

    assert rewind_result["failed"] is None
    assert rewind_result["reverted_call_ids"] == []
    assert "call_1" in rewind_result["skipped_call_ids"]


def test_fork_from_turn_creates_a_new_session_with_history_copied(client, monkeypatch, tmp_path):
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        return {"content": "the answer", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "explain decorators", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "session_id": "s1", "permission_mode": "manual",
        })
        while ws.receive_json()["type"] != "agent_done":
            pass

        history_resp = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1"})
        user_turn_id = next(t["turn_id"] for t in history_resp.json()["turns"] if t["role"] == "user")

        ws.send_json({
            "type": "fork_from_turn", "root": str(tmp_path), "session_id": "s1",
            "turn_id": user_turn_id, "new_session_id": "s1-fork", "mode": "code_only",
        })
        fork_result = ws.receive_json()

    assert fork_result["type"] == "fork_created"
    assert fork_result["session_id"] == "s1-fork"
    forked_history = client.get("/session/history", params={"root": str(tmp_path), "session_id": "s1-fork"})
    assert any(t["content"] == "explain decorators" for t in forked_history.json()["turns"])


# --- /usage cost/limit dashboard -----------------------------------------

def test_get_usage_reports_per_model_breakdown(client, monkeypatch):
    async def fake_stream_chat(*, model, message):
        yield "hi there"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "hello", "model": "qwen2.5-coder:7b", "budget_cap": 5.0})
        while ws.receive_json()["type"] != "done":
            pass

        ws.send_json({"type": "get_usage", "budget_cap": 5.0})
        report = ws.receive_json()

    assert report["type"] == "usage_report"
    assert report["budget_cap"] == 5.0
    assert any(m["model"] == "qwen2.5-coder:7b" and m["turns"] == 1 for m in report["per_model"])


def test_get_usage_with_no_turns_yet_reports_empty(client):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "get_usage"})
        report = ws.receive_json()
    assert report["type"] == "usage_report"
    assert report["per_model"] == []
