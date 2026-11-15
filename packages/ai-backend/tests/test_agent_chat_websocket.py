"""Covers the Manual-mode tool-calling protocol added to main.py's
websocket endpoint (type: 'agent_chat'). Mocks only the model call
(litellm_adapter.agent_completion, referenced as main.agent_completion)
so the actual accept/reject round-trip, tool execution, and multi-round
loop run for real."""
from __future__ import annotations

import json
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def workspace():
    with tempfile.TemporaryDirectory() as tmp:
        yield tmp
        # Agent mode now opens a PMPStore for `root` (session/conversation
        # memory -- see main.py's _handle_agent_chat), cached
        # module-globally by main._get_pmp_store and never closed for the
        # lifetime of the process (correct for a real server; a real
        # workspace root doesn't get deleted out from under it). In this
        # test's case it does: TemporaryDirectory is about to delete this
        # exact path on __exit__, but the cached PMPStore still holds an
        # open sqlite handle into it, which made Windows' directory
        # cleanup fail with "PermissionError: file is being used by
        # another process." Evicting and closing it here, still inside
        # the `with` block (before __exit__ attempts the delete), releases
        # the handle in time.
        store = main._pmp_stores.pop(main._normalize_root(tmp), None)
        if store:
            store.close()


def test_agent_chat_requires_open_workspace(client):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "hi", "model": "qwen2.5-coder:1.5b"})
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "BAD_REQUEST"


def test_agent_chat_no_tool_calls_returns_plain_text(client, monkeypatch, workspace):
    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        return {"content": "just a plain answer, no tools needed", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "what is 2+2?", "model": "qwen2.5-coder:1.5b", "root": workspace})
        msg = ws.receive_json()
        assert msg["type"] == "agent_text"
        assert "plain answer" in msg["delta"]
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def test_agent_chat_manual_mode_approved_write_executes(client, monkeypatch, workspace):
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "out.txt", "content": "hi"}'}],
            }
        return {"content": "Done, wrote the file.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "write a file", "model": "qwen2.5-coder:1.5b", "root": workspace})

        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        assert proposal["name"] == "write_file"
        assert proposal["arguments"]["path"] == "out.txt"
        assert proposal["risk"] == "low"

        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})

        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is True

        text = ws.receive_json()
        assert text["type"] == "agent_text"

        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert (Path(workspace) / "out.txt").read_text() == "hi"


def test_agent_chat_manual_mode_rejected_write_does_not_execute(client, monkeypatch, workspace):
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "out.txt", "content": "hi"}'}],
            }
        return {"content": "Okay, I won't write it.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "write a file", "model": "qwen2.5-coder:1.5b", "root": workspace})

        proposal = ws.receive_json()
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})

        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is False
        assert "rejected" in result["error"].lower()

        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert not (Path(workspace) / "out.txt").exists()


def test_agent_chat_auto_mode_low_risk_write_executes_without_decision(client, monkeypatch, workspace):
    """Auto mode: a low-risk write_file call must execute immediately —
    the backend must NOT block on websocket.receive_json() waiting for a
    tool_call_decision the client never sends, since a low-risk call in
    auto mode skips the accept/reject round trip entirely."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "out.txt", "content": "hi"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "write a file", "model": "qwen2.5-coder:1.5b", "root": workspace, "permission_mode": "auto"}
        )

        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        assert proposal["auto_approved"] is True

        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is True

        text = ws.receive_json()
        assert text["type"] == "agent_text"
        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert (Path(workspace) / "out.txt").read_text() == "hi"


def test_agent_chat_auto_mode_high_risk_write_still_requires_decision(client, monkeypatch, workspace):
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": ".env", "content": "SECRET=1"}'}],
            }
        return {"content": "Okay, skipped.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "write env file", "model": "qwen2.5-coder:1.5b", "root": workspace, "permission_mode": "auto"}
        )
        proposal = ws.receive_json()
        assert proposal["risk"] == "high"
        assert proposal["auto_approved"] is False
        # backend is now blocked awaiting a decision — reject to confirm
        # the round trip is real, not silently auto-approved anyway
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
        result = ws.receive_json()
        assert result["ok"] is False
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert not (Path(workspace) / ".env").exists()


def test_agent_chat_round_limit_emits_checkpoint_not_bare_error(client, monkeypatch, workspace):
    """Regression test (2026-10-01, user-reported live, TWICE on the same
    day): hitting the tool-round cap used to discard every tool call/result
    made so far and return a bare TOO_MANY_TOOL_ROUNDS error with no way to
    continue -- the user had to re-explain the entire task from scratch in a
    new message. Now: one more tools-disabled call asks the model to
    summarize real progress, which becomes a genuine persisted assistant
    reply (not an error) plus a distinct round_limit_reached event, so a
    follow-up "continue" has the summary available via this function's own
    existing cross-turn context injection."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if tools == []:
            # The checkpoint call itself -- tools explicitly disabled.
            return {"content": "Progress: wrote 3 files. Remaining: 2 more pages. Next: page 4.", "tool_calls": None}
        # Keeps proposing tool calls forever -- never returns a plain-text
        # finish, forcing the round budget to exhaust for real.
        return {
            "content": None,
            "tool_calls": [{"id": f"call_{calls['n']}", "name": "write_file", "arguments": f'{{"path": "out{calls["n"]}.txt", "content": "x"}}'}],
        }

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {
                "type": "agent_chat", "message": "do a long multi-file task",
                "model": "qwen2.5-coder:1.5b", "root": workspace,
                "permission_mode": "auto", "session_id": "sess-checkpoint",
            }
        )
        seen_types = []
        checkpoint_text = None
        while True:
            data = ws.receive_json()
            seen_types.append(data["type"])
            if data["type"] == "agent_text" and "Progress:" in (data.get("delta") or ""):
                checkpoint_text = data["delta"]
            if data["type"] == "agent_done":
                break

    assert "error" not in seen_types  # no bare TOO_MANY_TOOL_ROUNDS error
    assert "round_limit_reached" in seen_types
    assert checkpoint_text is not None
    assert "wrote 3 files" in checkpoint_text

    pmp = main._get_pmp_store(workspace)
    turns = pmp.history_with_ids("sess-checkpoint", limit=10)
    assistant_turns = [content for _id, role, content in turns if role == "assistant"]
    assert len(assistant_turns) == 1
    assert "wrote 3 files" in assistant_turns[0]  # the checkpoint summary, genuinely persisted


def test_agent_chat_plan_mode_first_round_proposes_plan_with_no_tools(client, monkeypatch, workspace):
    """Plan mode's first round must call agent_completion with an empty
    tools list (so it's structurally impossible for the model to act) and
    must not execute or propose any tool call — just return plan text."""
    captured_tools = {}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        captured_tools['tools'] = tools
        return {"content": "1. Create foo.py\n2. Run pytest", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "add a hello world script", "model": "qwen2.5-coder:1.5b", "root": workspace, "permission_mode": "plan"}
        )
        msg = ws.receive_json()
        assert msg["type"] == "plan_proposed"
        assert "foo.py" in msg["plan"]

    assert captured_tools["tools"] == []


def test_agent_chat_plan_mode_execute_runs_as_manual_tool_loop(client, monkeypatch, workspace):
    """The client re-sends with execute_plan:true after the user approves —
    this must now actually run tools, gated the same way manual mode always
    gates (approving a plan isn't a blank check for every individual write)."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            assert tools  # execution round must have real tools available, unlike the plan round
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "foo.py", "content": "print(1)"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {
                "type": "agent_chat",
                "message": "add a hello world script",
                "model": "qwen2.5-coder:1.5b",
                "root": workspace,
                "permission_mode": "plan",
                "execute_plan": True,
                "plan": "1. Create foo.py",
            }
        )
        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        assert proposal["auto_approved"] is False  # executing an approved plan still gates each call
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})

        result = ws.receive_json()
        assert result["ok"] is True
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert (Path(workspace) / "foo.py").read_text() == "print(1)"


def test_agent_chat_plan_execute_honors_edit_automatically_not_forced_manual(client, monkeypatch, workspace):
    """RCA regression test (2026-10-29, user-reported): the desktop client's
    executeApprovedPlan() used to hardcode permission_mode:'plan' on every
    Execute-plan request, no matter what the user had actually picked in the
    Agent permission dropdown. Because main.py's plan-execute branch only
    forces manual gating when the incoming permission_mode is literally
    "plan" (see test_agent_chat_plan_mode_execute_runs_as_manual_tool_loop
    above, whose behavior is unchanged and still correct for that case),
    a user who approved a plan and then chose "Don't ask — make changes
    right away" (edit_automatically) before clicking Execute was getting
    manual per-call gating anyway -- their selection was silently
    discarded in flight, never reaching this handler at all.
    The fix was entirely on the client (apps/desktop/renderer/src/chatPanel.js
    executeApprovedPlan now sends resolvePermissionMode() instead of a
    hardcoded 'plan') -- this test locks in that once a real non-'plan'
    mode DOES arrive alongside execute_plan:true, the backend honors it
    exactly like a normal edit_automatically turn: no gating at all, even
    for a call classify_tool_call_risk flags as high risk."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            assert tools  # execution round must have real tools available
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "run_shell_command", "arguments": '{"command": "echo hi"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    async def fake_execute_tool_call(*, name, arguments, workspace_root):
        return {"ok": True, "result": "hi\n"}

    monkeypatch.setattr(main, "execute_tool_call", fake_execute_tool_call)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {
                "type": "agent_chat",
                "message": "run a smoke command",
                "model": "qwen2.5-coder:1.5b",
                "root": workspace,
                "permission_mode": "edit_automatically",
                "execute_plan": True,
                "plan": "1. Run `echo hi` to smoke-test the shell.",
            }
        )
        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        assert proposal["name"] == "run_shell_command"
        # The real bug: this used to come back False because the backend
        # saw permission_mode forced to "manual", requiring a
        # tool_call_decision round trip the user never asked for.
        assert proposal["auto_approved"] is True

        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is True

        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def test_agent_chat_edit_automatically_executes_high_risk_without_decision(client, monkeypatch, workspace):
    """edit_automatically mode never blocks, even for a call
    classify_tool_call_risk flags as high risk — the whole point of the
    mode per TODO.md ('fastest, highest trust, no per-edit confirmation')
    is that it never pauses, unlike auto mode which still gates high-risk
    calls."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": ".env", "content": "SECRET=1"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {
                "type": "agent_chat",
                "message": "write env file",
                "model": "qwen2.5-coder:1.5b",
                "root": workspace,
                "permission_mode": "edit_automatically",
            }
        )
        proposal = ws.receive_json()
        assert proposal["risk"] == "high"
        assert proposal["auto_approved"] is True  # risk is reported but never gates in this mode

        result = ws.receive_json()
        assert result["ok"] is True

        text = ws.receive_json()
        assert text["type"] == "agent_text"
        done = ws.receive_json()
        assert done["type"] == "agent_done"

    assert (Path(workspace) / ".env").read_text() == "SECRET=1"


def test_agent_chat_unknown_permission_mode_falls_back_to_manual(client, monkeypatch, workspace):
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "out.txt", "content": "hi"}'}],
            }
        return {"content": "Okay, skipped.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "write a file", "model": "qwen2.5-coder:1.5b", "root": workspace, "permission_mode": "not_a_real_mode"}
        )
        proposal = ws.receive_json()
        assert proposal["auto_approved"] is False
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
        ws.receive_json()  # tool_call_result
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def test_agent_chat_high_risk_shell_command_flagged(client, monkeypatch, workspace):
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "run_shell_command", "arguments": '{"command": "rm -rf ."}'}],
            }
        return {"content": "Okay, skipped.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "clean up", "model": "qwen2.5-coder:1.5b", "root": workspace})
        proposal = ws.receive_json()
        assert proposal["risk"] == "high"
        # reject to end the test cleanly without actually running rm -rf
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})

        result = ws.receive_json()
        assert result["ok"] is False
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def test_undo_tool_call_restores_overwritten_file(client, monkeypatch, workspace):
    """Grouped undo (spec UX-06): a completed write_file's tool_call_result
    carries an `undo` payload the client sends back verbatim to reverse it —
    single action, no manual git rebase."""
    (Path(workspace) / "existing.txt").write_text("original", encoding="utf-8")
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "existing.txt", "content": "changed"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "edit file", "model": "qwen2.5-coder:1.5b", "root": workspace, "permission_mode": "edit_automatically"}
        )
        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is True
        assert result["undo"]["previous_content"] == "original"
        undo_info = result["undo"]
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"

        ws.send_json({"type": "undo_tool_call", "id": "call_1", "undo": undo_info, "root": workspace})
        undo_result = ws.receive_json()
        assert undo_result["type"] == "undo_result"
        assert undo_result["ok"] is True

    assert (Path(workspace) / "existing.txt").read_text() == "original"


def test_undo_tool_call_requires_root_and_undo(client, workspace):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "undo_tool_call", "id": "call_1"})
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "BAD_REQUEST"


def test_agent_chat_threads_thinking_flag_to_agent_completion(client, monkeypatch, workspace):
    """Item 5(b) audit fix (2026-09-28): the + menu's Thinking toggle was
    threaded through the plain-chat WS handler but silently dropped in
    agent mode -- the renderer's agent_chat payload omitted it, main.py's
    _handle_agent_chat never read it, and agent_completion had no thinking
    parameter at all. With Agent mode on and a thinking-capable Claude
    model selected, the toggle was a visible no-op. This pins the full
    path: thinking=true on the agent_chat message must arrive as
    thinking=True at the model-call seam, and default to False when absent.
    """
    seen = {}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        seen["thinking"] = thinking
        return {"content": "ok", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "think hard", "model": "anthropic/claude-sonnet-5", "root": workspace, "thinking": True}
        )
        msg = ws.receive_json()
        assert msg["type"] == "agent_text"
        ws.receive_json()  # agent_done
    assert seen["thinking"] is True

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "no thinking", "model": "anthropic/claude-sonnet-5", "root": workspace})
        msg = ws.receive_json()
        assert msg["type"] == "agent_text"
        ws.receive_json()  # agent_done
    assert seen["thinking"] is False


def test_set_permission_mode_applies_mid_turn(client, monkeypatch, workspace):
    """RCA regression test (2026-10-29, user-reported): switching the
    permission dropdown while an agent task is RUNNING used to be
    frontend-only -- the in-flight turn kept its turn-start snapshot, so
    e.g. flipping "Ask before every change" -> "Don't ask" mid-task still
    prompted for every remaining call. Now set_permission_mode updates the
    per-connection override map, which the tool loop re-reads before every
    call: a call proposed AFTER the switch must be auto-approved even
    though the turn itself started in manual mode."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "a.txt", "content": "A"}'}],
            }
        if calls["n"] == 2:
            return {
                "content": None,
                "tool_calls": [{"id": "call_2", "name": "write_file", "arguments": '{"path": "b.txt", "content": "B"}'}],
            }
        return {"content": "Done both.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "write two files", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "sess-midturn", "permission_mode": "manual"}
        )

        proposal_1 = ws.receive_json()
        assert proposal_1["type"] == "tool_call_proposed"
        assert proposal_1["auto_approved"] is False

        # The switch happens WHILE call_1 is still awaiting its decision --
        # exactly the mid-task moment the old design ignored.
        ws.send_json({"type": "set_permission_mode", "session_id": "sess-midturn", "mode": "edit_automatically"})
        ws.send_json({"type": "tool_call_decision", "id": proposal_1["id"], "approved": True})

        mode_ack = ws.receive_json()
        assert mode_ack["type"] == "permission_mode_changed"
        assert mode_ack["mode"] == "edit_automatically"

        result_1 = ws.receive_json()
        assert result_1["type"] == "tool_call_result"
        assert result_1["ok"] is True

        proposal_2 = ws.receive_json()
        assert proposal_2["type"] == "tool_call_proposed"
        # The real assertion: mid-turn switch honored, no decision round
        # trip for call_2 even though the turn started in manual mode.
        assert proposal_2["auto_approved"] is True

        result_2 = ws.receive_json()
        assert result_2["ok"] is True

        text = ws.receive_json()
        assert text["type"] == "agent_text"
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def test_set_permission_mode_rejects_unknown_mode(client):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "set_permission_mode", "session_id": "sess-x", "mode": "yolo"})
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "BAD_REQUEST"


def test_agent_chat_persists_tool_calls_and_text_on_error(client, monkeypatch, workspace):
    """RCA regression test (2026-10-29, user-reported): Resume Session only
    showed the user's own messages. Confirmed against a real sessions.db
    (6 user turns, 3 assistant replies): (1) tool-call activity was never
    persisted at all, and (2) an error-terminated turn persisted nothing --
    its user message was already in the log, its reply was not. Now the
    turn's tool calls go into the conversation log, and the error handler
    flushes whatever was accumulated before the crash."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": "Writing the file now.",
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "crash.txt", "content": "written before the crash"}'}],
            }
        raise RuntimeError("model exploded mid-turn")

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "do work then crash", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "sess-crash", "permission_mode": "edit_automatically"}
        )
        # edit_automatically still emits the proposal (for UI visibility)
        # before executing -- the turn then dies on round 2.
        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is True
        err = ws.receive_json()
        assert err["type"] == "error"

    # Fresh HTTP read of the same session's log -- what Resume Session
    # would actually restore. The tool call AND the pre-crash narration
    # must both be there, in order.
    res = client.get("/session/history", params={"root": workspace, "session_id": "sess-crash", "limit": 50})
    turns = res.json()["turns"]
    roles = [t["role"] for t in turns]
    assert "user" in roles
    tool_turns = [t for t in turns if t["role"] == "tool"]
    assert tool_turns, f"expected a persisted tool turn, got roles={roles}"
    assert '"name": "write_file"' in tool_turns[0]["content"] or '"name":"write_file"' in tool_turns[0]["content"].replace(", ", ",")
    assistant_turns = [t for t in turns if t["role"] == "assistant"]
    assert any("Writing the file now" in t["content"] for t in assistant_turns)


# --- Negative tests (2026-10-29 retest pass): actively try to break the
# live permission-switch and resume-persistence features. Each test exists
# because a plausible misuse or hostile input COULD have broken an
# invariant; if one fails, the invariant was real and the code was wrong. ---

def test_neg_set_permission_mode_rejects_plan(client):
    """Plan is a per-message choice, not a gating mode an in-flight task can
    be switched into -- requesting it here must be refused, not applied."""
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "set_permission_mode", "session_id": "s-neg", "mode": "plan"})
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "BAD_REQUEST"


def test_neg_set_permission_mode_rejects_missing_session(client):
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "set_permission_mode", "mode": "auto"})
        msg = ws.receive_json()
        assert msg["type"] == "error"
        assert msg["code"] == "BAD_REQUEST"


def test_neg_set_permission_mode_survives_non_string_mode(client):
    """A buggy/hostile client sends an object, list, number, or null as the
    mode. Must come back as a clean BAD_REQUEST every time, not raise
    TypeError from the membership check or corrupt the override map."""
    with client.websocket_connect("/") as ws:
        for bad_mode in ({"evil": "auto"}, ["auto"], 7, None):
            ws.send_json({"type": "set_permission_mode", "session_id": "s-neg", "mode": bad_mode})
            msg = ws.receive_json()
            assert msg["type"] == "error", f"mode={bad_mode!r} was not rejected"
            assert msg["code"] == "BAD_REQUEST"


def test_neg_override_for_one_session_does_not_leak_to_another(client, monkeypatch, workspace):
    """The override map is shared across sessions on one connection (that is
    what makes mid-task switching work); it must still be keyed strictly by
    session_id. Flipping a mode for session A must never un-gate session B,
    which started in manual and never got a flip of its own."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "leak.txt", "content": "x"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "set_permission_mode", "session_id": "s-unrelated", "mode": "edit_automatically"})
        ws.receive_json()  # permission_mode_changed ack for s-unrelated

        ws.send_json(
            {"type": "agent_chat", "message": "write it", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-victim", "permission_mode": "manual"}
        )
        proposal = ws.receive_json()
        assert proposal["type"] == "tool_call_proposed"
        # The unrelated session's edit_automatically must NOT un-gate this one.
        assert proposal["auto_approved"] is False
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
        ws.receive_json()  # tool_call_result
        ws.receive_json()  # agent_text
        done = ws.receive_json()
        assert done["type"] == "agent_done"


def _drain_until_done(ws):
    """Reads messages until agent_done, returning everything seen. Used
    instead of fixed-count reads where messages from an in-flight turn and
    control acks can legitimately interleave -- counting slots made the
    first draft of these tests order-fragile."""
    seen = []
    while True:
        m = ws.receive_json()
        seen.append(m)
        if m["type"] == "agent_done":
            return seen


def test_neg_flip_back_to_manual_mid_turn_re_gates(client, monkeypatch, workspace):
    """The point of re-reading the override per call, in the other
    direction: flipping TO manual mid-task must STOP an auto-approved run
    on the very next call, not only flipping toward more automation.
    execute_tool_call is artificially slow so the flip provably lands
    DURING call_1's execution -- removing the real-time race where the
    model's next proposal is evaluated a microsecond before the flip is
    processed (that one in-flight proposal is inherent to any asynchronous
    switch; the invariant under test is that everything AFTER it is
    re-gated)."""
    import asyncio as _asyncio

    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "a.txt", "content": "A"}'}],
            }
        if calls["n"] == 2:
            return {
                "content": None,
                "tool_calls": [{"id": "call_2", "name": "write_file", "arguments": '{"path": "b.txt", "content": "B"}'}],
            }
        return {"content": "Done both.", "tool_calls": None}

    async def slow_execute_tool_call(*, name, arguments, workspace_root):
        await _asyncio.sleep(0.3)  # flip lands here, mid-execution
        return {"ok": True, "result": "written"}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    monkeypatch.setattr(main, "execute_tool_call", slow_execute_tool_call)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "two writes", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-flip", "permission_mode": "edit_automatically"}
        )
        proposal_1 = ws.receive_json()
        assert proposal_1["auto_approved"] is True
        # Send the flip IMMEDIATELY after the proposal -- i.e. while call_1
        # is inside its (artificially slow) execution, so the override is
        # provably live before round 2's proposal is evaluated.
        ws.send_json({"type": "set_permission_mode", "session_id": "s-flip", "mode": "manual"})
        # The ack and call_1's result can legitimately interleave (the flip
        # is handled by the outer read loop while the turn task emits the
        # result) -- collect both and match by type instead of ordering.
        pair = [ws.receive_json(), ws.receive_json()]
        ack = next((m for m in pair if m["type"] == "permission_mode_changed"), None)
        result_1 = next((m for m in pair if m["type"] == "tool_call_result"), None)
        assert ack is not None, [m["type"] for m in pair]
        assert result_1 is not None and result_1["ok"] is True, [m["type"] for m in pair]

        proposal_2 = ws.receive_json()
        assert proposal_2["type"] == "tool_call_proposed"
        # Re-gated: the next call needs an explicit decision again.
        assert proposal_2["auto_approved"] is False
        ws.send_json({"type": "tool_call_decision", "id": proposal_2["id"], "approved": True})
        rest = _drain_until_done(ws)
        assert any(m["type"] == "tool_call_result" and m["ok"] is True for m in rest)


def test_neg_next_turn_start_reseeds_override(client, monkeypatch, workspace):
    """A mid-turn flip must not outlive the turn against the user's explicit
    next-turn choice: turn 2 sends permission_mode manual, which reseeds the
    override at turn start, so its first call is gated even though turn 1
    ended under edit_automatically."""
    # One write_file call per turn, then plain text: the fake counts calls
    # WITHIN the current turn (reset between turns), since a scripted
    # global counter was the wrong model -- a turn that calls a tool burns
    # TWO model rounds (the call, then the closing text).
    turn_state = {"calls_this_turn": 0}
    call_counter = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if turn_state["calls_this_turn"] < 1:
            turn_state["calls_this_turn"] += 1
            call_counter["n"] += 1
            return {
                "content": None,
                "tool_calls": [{"id": f"call_{call_counter['n']}", "name": "write_file", "arguments": '{"path": "reseed.txt", "content": "x"}'}],
            }
        return {"content": "Done.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "turn one", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-reseed", "permission_mode": "edit_automatically"}
        )
        turn1 = _drain_until_done(ws)
        assert any(m["type"] == "tool_call_proposed" and m.get("auto_approved") is True for m in turn1)

        # Belt-and-braces flip (the override also holds this from turn 1).
        ws.send_json({"type": "set_permission_mode", "session_id": "s-reseed", "mode": "edit_automatically"})
        ack = ws.receive_json()
        assert ack["type"] == "permission_mode_changed"

        # Turn 2 explicitly says manual -- the newest selection wins.
        turn_state["calls_this_turn"] = 0
        ws.send_json(
            {"type": "agent_chat", "message": "turn two", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-reseed", "permission_mode": "manual"}
        )
        # Read up to the proposal (the turn is blocked on our decision after
        # that -- draining for agent_done here would deadlock the test), assert
        # the re-gating, THEN approve and drain to completion.
        seen = []
        while True:
            m = ws.receive_json()
            seen.append(m)
            if m["type"] == "tool_call_proposed":
                break
            assert m["type"] not in ("agent_done", "error"), seen
        assert seen[-1]["auto_approved"] is False, "turn 2's explicit manual must reseed the override and re-gate its first call"
        ws.send_json({"type": "tool_call_decision", "id": seen[-1]["id"], "approved": True})
        rest = _drain_until_done(ws)
        assert any(m["type"] == "tool_call_result" and m["ok"] is True for m in rest)


def test_neg_rejected_call_is_persisted_as_failed(client, monkeypatch, workspace):
    """Resume completeness: a call the user REJECTED is part of what
    actually happened -- a resumed session must show it as failed, not
    pretend the call never existed."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": '{"path": "nope.txt", "content": "never written"}'}],
            }
        return {"content": "Understood, moving on.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "try to write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-reject", "permission_mode": "manual"}
        )
        proposal = ws.receive_json()
        ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
        result = ws.receive_json()
        assert result["ok"] is False
        ws.receive_json()  # agent_text
        ws.receive_json()  # agent_done

    turns = client.get("/session/history", params={"root": workspace, "session_id": "s-reject", "limit": 50}).json()["turns"]
    tool_rows = [t for t in turns if t["role"] == "tool"]
    assert tool_rows, "rejected call must be persisted for resume"
    row = json.loads(tool_rows[0]["content"])
    assert row["ok"] is False
    assert "Rejected" in row["detail"]


def test_neg_hallucinated_tool_name_is_persisted(client, monkeypatch, workspace):
    """Small local models invent tool names live ('create_calculator_html').
    The proposal is suppressed (nothing to approve), but the visible failure
    result must still reach the resumed transcript -- resume completeness
    means what the agent TRIED, not only what succeeded."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": None,
                "tool_calls": [{"id": "call_1", "name": "create_calculator_html", "arguments": '{"page": "calc"}'}],
            }
        return {"content": "Got it.", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "make a calculator", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-halluc", "permission_mode": "edit_automatically"}
        )
        # No proposal for a hallucinated name -- straight to the failure result.
        result = ws.receive_json()
        assert result["type"] == "tool_call_result"
        assert result["ok"] is False
        ws.receive_json()  # agent_text
        ws.receive_json()  # agent_done

    turns = client.get("/session/history", params={"root": workspace, "session_id": "s-halluc", "limit": 50}).json()["turns"]
    tool_rows = [t for t in turns if t["role"] == "tool"]
    assert tool_rows, "hallucinated call failure must be persisted for resume"
    row = json.loads(tool_rows[0]["content"])
    assert row["name"] == "create_calculator_html"
    assert row["ok"] is False


def test_neg_duplicate_failed_retry_is_persisted(client, monkeypatch, workspace):
    """The same failing call retried is short-circuited with a visible
    error result -- that dead end is real turn history too."""
    calls = {"n": 0}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["n"] += 1
        if calls["n"] in (1, 2):
            return {
                "content": None,
                "tool_calls": [{"id": f"call_{calls['n']}", "name": "run_shell_command", "arguments": '{"command": "npm run calculator.html"}'}],
            }
        return {"content": "Giving up on that command.", "tool_calls": None}

    async def fake_execute_tool_call(*, name, arguments, workspace_root):
        return {"ok": False, "error": "npm error: missing script"}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    monkeypatch.setattr(main, "execute_tool_call", fake_execute_tool_call)

    with client.websocket_connect("/") as ws:
        ws.send_json(
            {"type": "agent_chat", "message": "run the build", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "s-dup", "permission_mode": "edit_automatically"}
        )
        # run_shell_command is high-risk, so even under edit_automatically a
        # proposal is still emitted first (visibility), then the result. The
        # RETRY, however, is short-circuited before the proposal stage --
        # deliberately, same as hallucinated names: there is nothing to
        # approve in a call already known to fail.
        proposal_a = ws.receive_json()
        assert proposal_a["type"] == "tool_call_proposed"
        first = ws.receive_json()
        assert first["type"] == "tool_call_result"
        assert first["ok"] is False
        second = ws.receive_json()
        assert second["type"] == "tool_call_result"
        assert second["ok"] is False
        assert "already tried" in second["error"]
        ws.receive_json()  # agent_text
        ws.receive_json()  # agent_done

    turns = client.get("/session/history", params={"root": workspace, "session_id": "s-dup", "limit": 50}).json()["turns"]
    tool_rows = [t for t in turns if t["role"] == "tool"]
    assert len(tool_rows) == 2, f"both the real failure and its short-circuited retry must persist, got {len(tool_rows)}"
    assert "already tried" in json.loads(tool_rows[1]["content"])["detail"]
