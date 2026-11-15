"""A small local model observably invents plausible-sounding tool names
instead of calling the real ones it was given — seen live:
qwen2.5-coder:1.5b called 'create_calculator_html' when only
read_file/write_file/run_shell_command exist. Before this, that reached
the user as a real approval prompt ("waiting for your approval —
create_calculator_html") and only failed with "Unknown tool" *after* they
clicked Accept — confusing, and wastes the approval step on something that
could never succeed."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

import main
from agent_tools import KNOWN_TOOL_NAMES, is_known_tool


def test_known_tools_are_recognized():
    assert is_known_tool("read_file")
    assert is_known_tool("write_file")
    assert is_known_tool("run_shell_command")


def test_hallucinated_tool_name_is_not_known():
    assert not is_known_tool("create_calculator_html")
    assert not is_known_tool("make_file")
    assert not is_known_tool("")


def test_known_tool_names_matches_the_real_tool_definitions():
    """Derived, not hand-duplicated — this must never silently drift from
    what is actually offered to the model."""
    from agent_tools import TOOL_DEFINITIONS

    assert {t["function"]["name"] for t in TOOL_DEFINITIONS} == KNOWN_TOOL_NAMES


@pytest.fixture
def client():
    return TestClient(main.app)


def test_hallucinated_tool_is_never_proposed_for_approval(client, monkeypatch, tmp_path):
    """The core fix: a fake tool name must not reach the UI as a real
    tool_call_proposed event — the user should never be asked to approve
    something that cannot possibly succeed."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "create_calculator_html", "arguments": json.dumps({"path": "calc.html"})}],
            }
        return {"content": "Understood, using write_file instead.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    proposed_names = []
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat",
            "message": "create a calculator in HTML",
            "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path),
            "permission_mode": "manual",
        })
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_proposed":
                proposed_names.append(data["name"])
            if data["type"] in ("agent_done", "error"):
                break

    assert "create_calculator_html" not in proposed_names, (
        "a hallucinated tool name reached the user as a real approval prompt"
    )


def test_hallucinated_tool_reports_a_clear_error_naming_the_real_tools(client, monkeypatch, tmp_path):
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "create_calculator_html", "arguments": "{}"}],
            }
        return {"content": "ok", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    results = []
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "make a calculator",
            "model": "qwen2.5-coder:1.5b", "root": str(tmp_path),
            "permission_mode": "manual",
        })
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_result":
                results.append(data)
            if data["type"] in ("agent_done", "error"):
                break

    assert len(results) == 1
    assert results[0]["ok"] is False
    assert "not a real tool" in results[0]["error"]
    assert "write_file" in results[0]["error"], "error should name the real available tools"


def test_the_model_gets_a_chance_to_self_correct_after_a_hallucinated_call(client, monkeypatch, tmp_path):
    """The corrective message must actually reach the model as a tool
    result, not just the UI — otherwise the model has no way to learn what
    went wrong and will just hallucinate again next round."""
    seen_messages = []

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        seen_messages.append([m.get("role") for m in messages])
        if len(seen_messages) == 1:
            return {"content": None, "tool_calls": [{"id": "call_1", "name": "fake_tool", "arguments": "{}"}]}
        # Second round: prove the tool-result correction was actually
        # appended to the conversation the model sees.
        assert any(m.get("role") == "tool" and "not a real tool" in (m.get("content") or "") for m in messages)
        return {"content": "Retrying with write_file.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "do it", "model": "x",
            "root": str(tmp_path), "permission_mode": "manual",
        })
        while ws.receive_json()["type"] not in ("agent_done", "error"):
            pass

    assert len(seen_messages) == 2, "model was not given a second round to self-correct"
