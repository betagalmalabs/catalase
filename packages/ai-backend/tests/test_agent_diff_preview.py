"""Inline diff preview at tool-call proposal time (matches the Claude Code
VS Code extension's review flow: a real diff appears before you approve,
not a raw JSON args dump)."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


def test_preview_for_a_new_file(tmp_path):
    preview = main._build_write_file_preview(str(tmp_path), {"path": "new.py", "content": "print('hi')"})
    assert preview["existed"] is False
    assert preview["before"] == ""
    assert preview["after"] == "print('hi')"
    assert preview["path"] == "new.py"


def test_preview_for_an_existing_file_shows_real_before_content(tmp_path):
    (tmp_path / "existing.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    preview = main._build_write_file_preview(
        str(tmp_path), {"path": "existing.py", "content": "def f():\n    return 2\n"}
    )
    assert preview["existed"] is True
    assert preview["before"] == "def f():\n    return 1\n"
    assert preview["after"] == "def f():\n    return 2\n"


def test_preview_refuses_a_path_that_escapes_the_workspace(tmp_path):
    """Must use the exact same traversal guard execute_tool_call enforces —
    a preview that disagrees with what will actually be written would be
    worse than no preview."""
    preview = main._build_write_file_preview(str(tmp_path), {"path": "../../etc/passwd", "content": "x"})
    assert preview is None


def test_preview_is_none_when_no_workspace_is_open():
    preview = main._build_write_file_preview(None, {"path": "a.py", "content": "x"})
    assert preview is None


def test_preview_is_none_for_a_binary_or_undecodable_existing_file(tmp_path):
    (tmp_path / "bin.dat").write_bytes(b"\xff\xfe\x00\x01binary")
    preview = main._build_write_file_preview(str(tmp_path), {"path": "bin.dat", "content": "replacement"})
    assert preview is None


def test_preview_is_truncated_for_a_very_large_file(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "MAX_DIFF_PREVIEW_CHARS", 100)
    big_content = "x" * 500
    preview = main._build_write_file_preview(str(tmp_path), {"path": "big.txt", "content": big_content})
    assert preview["truncated"] is True
    assert len(preview["after"]) == 100


def test_tool_call_proposed_carries_diff_preview_for_write_file(client, monkeypatch, tmp_path):
    (tmp_path / "app.py").write_text("def main():\n    pass\n", encoding="utf-8")

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {
                "content": None,
                "tool_calls": [{
                    "id": "call_1", "name": "write_file",
                    "arguments": json.dumps({"path": "app.py", "content": "def main():\n    return 42\n"}),
                }],
            }
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    proposals = []
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "update app.py",
            "model": "x", "root": str(tmp_path), "permission_mode": "manual",
        })
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_proposed":
                proposals.append(data)
                ws.send_json({"type": "tool_call_decision", "id": data["id"], "approved": False})
            if data["type"] in ("agent_done", "error"):
                break

    assert len(proposals) == 1
    preview = proposals[0]["diff_preview"]
    assert preview is not None
    assert preview["before"] == "def main():\n    pass\n"
    assert preview["after"] == "def main():\n    return 42\n"


def test_tool_call_proposed_has_no_diff_preview_for_non_write_tools(client, monkeypatch, tmp_path):
    (tmp_path / "app.py").write_text("x = 1\n", encoding="utf-8")

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {"content": None, "tool_calls": [{"id": "call_1", "name": "read_file", "arguments": json.dumps({"path": "app.py"})}]}
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    proposals = []
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "read app.py",
            "model": "x", "root": str(tmp_path), "permission_mode": "auto",
        })
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_proposed":
                proposals.append(data)
            if data["type"] in ("agent_done", "error"):
                break

    assert len(proposals) == 1
    assert proposals[0]["diff_preview"] is None
