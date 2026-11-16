"""Agent-mode routing and error clarity for non-litellm providers.

Three bugs a user hit in the packaged app, each covered here:
  1. Claude Code (Pro/Max) in agent mode died with a bare UNKNOWN_ERROR.
  2. GLM/Z.ai coding-plan models with no key also died with UNKNOWN_ERROR
     instead of saying a key was missing.
  3. Typing a new message while a tool call awaited approval killed the
     whole agent turn with "This is a bug in the client".
"""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

import claude_code_cli
import main
from errors import classify_exception


@pytest.fixture
def client():
    return TestClient(main.app)


# --- 1. Claude Code CLI in agent mode ---------------------------------

def test_claude_code_cli_is_not_sent_to_litellm(client, monkeypatch, tmp_path):
    """'claude-code-cli' is a synthetic model id. Passing it to litellm
    raises "LLM Provider NOT provided", which surfaced as a bare
    UNKNOWN_ERROR — it must be routed to the CLI adapter instead."""
    called = {"litellm": False}

    async def fake_agent_completion(**kwargs):
        called["litellm"] = True
        raise AssertionError("claude-code-cli must never reach litellm")

    async def fake_stream_agent_chat(*, message, root, permission_mode="manual", model=None, cli_profile_home=None):
        yield ("agent_text", "done")

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    monkeypatch.setattr(main, "claude_code_cli_stream_agent_chat", fake_stream_agent_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "make a file",
            "model": "claude-code-cli", "root": str(tmp_path),
            "permission_mode": "auto",
        })
        while True:
            if ws.receive_json()["type"] in ("agent_done", "error"):
                break

    assert called["litellm"] is False


def test_claude_code_cli_tool_events_reach_the_client(client, monkeypatch, tmp_path):
    """The CLI runs its own tools; their events must be translated into
    Catalase's protocol so the chat panel can render them."""

    async def fake_stream_agent_chat(*, message, root, permission_mode="manual", model=None, cli_profile_home=None):
        yield ("agent_text", "I will write that file.")
        yield ("tool_call_proposed", {
            "id": "t1", "name": "Write", "arguments": {"file_path": "a.txt"},
            "risk": "low", "auto_approved": True, "diff_preview": None,
        })
        yield ("tool_call_result", {"id": "t1", "ok": True, "result": "File created"})

    monkeypatch.setattr(main, "claude_code_cli_stream_agent_chat", fake_stream_agent_chat)

    seen = []
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "write a.txt",
            "model": "claude-code-cli", "root": str(tmp_path), "permission_mode": "auto",
        })
        while True:
            data = ws.receive_json()
            seen.append(data["type"])
            if data["type"] in ("agent_done", "error"):
                break

    assert "tool_call_proposed" in seen
    assert "tool_call_result" in seen
    assert "agent_done" in seen


def test_claude_code_cli_agent_turn_persists_the_assistant_reply(client, monkeypatch, tmp_path):
    """Regression test (2026-10-01, user-reported live): resuming a session
    restored every question but every answer came back blank. Root cause --
    the Claude Code CLI's agent-chat branch in _handle_agent_chat streamed
    agent_text deltas to the client and emitted agent_done, but (unlike
    _handle_chat's plain-chat path, and unlike the litellm-based agent
    branch) never once called pmp.append_turn(..., "assistant", ...). The
    user's own message WAS persisted (that call happens before this branch
    runs), so /session/history came back with real user turns and empty gaps
    where every reply should have been. Claude Code (Pro/Max) routes through
    exactly this branch, so any Agent-mode session using it lost its entire
    assistant-side history."""
    async def fake_stream_agent_chat(*, message, root, permission_mode="manual", model=None, cli_profile_home=None):
        yield ("agent_text", "I looked at the pages and found ")
        yield ("agent_text", "3 issues with the robots.txt file.")

    monkeypatch.setattr(main, "claude_code_cli_stream_agent_chat", fake_stream_agent_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "run the SEO audit",
            "model": "claude-code-cli", "root": str(tmp_path),
            "permission_mode": "auto", "session_id": "sess-1",
        })
        while True:
            if ws.receive_json()["type"] in ("agent_done", "error"):
                break

    pmp = main._get_pmp_store(str(tmp_path))
    turns = pmp.history_with_ids("sess-1", limit=10)
    roles_and_content = [(role, content) for _turn_id, role, content in turns]
    assert ("user", "run the SEO audit") in roles_and_content
    assistant_turns = [content for role, content in roles_and_content if role == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0] == "I looked at the pages and found 3 issues with the robots.txt file."


def test_cli_tool_calls_are_marked_auto_approved(client, monkeypatch, tmp_path):
    """The CLI executes internally — Catalase cannot gate each call, so a
    proposal must never render an Accept button that would do nothing."""

    async def fake_stream_agent_chat(*, message, root, permission_mode="manual", model=None, cli_profile_home=None):
        yield ("tool_call_proposed", {
            "id": "t1", "name": "Write", "arguments": {},
            "risk": "low", "auto_approved": True, "diff_preview": None,
        })

    monkeypatch.setattr(main, "claude_code_cli_stream_agent_chat", fake_stream_agent_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "x", "model": "claude-code-cli",
            "root": str(tmp_path), "permission_mode": "auto",
        })
        proposal = None
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_proposed":
                proposal = data
            if data["type"] in ("agent_done", "error"):
                break

    assert proposal is not None
    assert proposal["auto_approved"] is True


def test_manual_mode_grants_only_read_tools_to_the_cli():
    """Manual mode promises per-action approval, which this adapter cannot
    deliver. Granting write access anyway would silently break that
    promise, so it is limited to read-only tools instead."""
    _cli_mode, allowed = claude_code_cli._PERMISSION_MODE_MAP["manual"]
    assert "Write" not in allowed
    assert "Edit" not in allowed
    assert "Read" in allowed


def test_auto_mode_grants_write_but_not_shell():
    """Auto is documented as low-risk actions only — file edits qualify,
    arbitrary shell commands do not."""
    _cli_mode, allowed = claude_code_cli._PERMISSION_MODE_MAP["auto"]
    assert "Write" in allowed
    assert "Bash" not in allowed


# --- 2. Missing-credential errors -------------------------------------

@pytest.mark.parametrize("message", [
    "litellm.InternalServerError: OpenAIException - Missing credentials. Please pass an `api_key`",
    "Missing API Key for provider",
    "The api key not found in request",
    "set the OPENAI_API_KEY environment variable",
    "Incorrect API key provided",
])
def test_missing_credentials_is_classified_not_unknown(message):
    """litellm wraps a missing key as InternalServerError, so a check for
    one exact phrase let it fall through to UNKNOWN_ERROR — which told the
    user nothing about the actual fix."""
    err = classify_exception(Exception(message), model="openai/glm-4.6")
    assert err.code == "MISSING_API_KEY"
    assert "Settings" in err.hint


def test_a_genuinely_unknown_error_still_falls_back():
    """The broadened matching must not swallow unrelated failures."""
    err = classify_exception(Exception("disk exploded"), model="x")
    assert err.code != "MISSING_API_KEY"


# --- 3. Message sent while awaiting a tool decision --------------------

def test_typing_while_a_proposal_is_pending_does_not_kill_the_turn(client, monkeypatch, tmp_path):
    """A user typing mid-approval is normal, not a client bug. The turn
    must survive, and the user must be told why nothing happened."""

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        if not any(m.get("role") == "tool" for m in messages):
            return {"content": None, "tool_calls": [{
                "id": "call_1", "name": "write_file",
                "arguments": json.dumps({"path": "a.txt", "content": "x"}),
            }]}
        return {"content": "done", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "write a.txt", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "permission_mode": "manual",
        })
        while ws.receive_json()["type"] != "tool_call_proposed":
            pass

        # The user types instead of clicking Accept.
        ws.send_json({"type": "chat", "message": "actually, do something else"})
        nudge = ws.receive_json()
        assert nudge["type"] == "error"
        assert nudge["code"] == "AWAITING_TOOL_DECISION"

        # The original proposal is still live and still resolvable.
        ws.send_json({"type": "tool_call_decision", "id": "call_1", "approved": True})
        types = []
        while True:
            data = ws.receive_json()
            types.append(data["type"])
            if data["type"] in ("agent_done", "error"):
                break

    assert "tool_call_result" in types
    assert (tmp_path / "a.txt").read_text() == "x"


# --- 4. Repeated identical failing tool call (token-wastage RCA) -------

def test_repeating_a_failed_tool_call_short_circuits_without_reexecuting(client, monkeypatch, tmp_path):
    """Observed live: a small local model retried the exact same failing
    run_shell_command (npm run calculator.html -- not a valid invocation)
    across every round of the budget, burning a full model completion each
    time for zero progress. The second identical proposal must be rejected
    immediately with a message telling the model to stop repeating itself,
    without calling execute_tool_call again."""
    calls = {"count": 0}
    same_args = json.dumps({"command": "npm run calculator.html"})

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        calls["count"] += 1
        if calls["count"] >= 3:
            return {"content": "giving up", "tool_calls": None}
        return {"content": None, "tool_calls": [{
            "id": f"call_{calls['count']}", "name": "run_shell_command", "arguments": same_args,
        }]}

    executed = []

    async def fake_execute_tool_call(*, name, arguments, workspace_root):
        executed.append((name, arguments))
        return {"ok": False, "error": "npm error enoent"}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    monkeypatch.setattr(main, "execute_tool_call", fake_execute_tool_call)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "make a calculator", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "permission_mode": "edit_automatically",
        })
        results = []
        while True:
            data = ws.receive_json()
            if data["type"] == "tool_call_result":
                results.append(data)
            if data["type"] in ("agent_done", "error"):
                break

    # The tool actually ran once; the identical repeat was short-circuited
    # without a second call to execute_tool_call.
    assert len(executed) == 1
    assert len(results) == 2
    assert results[0]["ok"] is False
    assert results[1]["ok"] is False
    assert "already tried" in results[1]["error"]


# --- 5. Agent mode session continuity (context-loss RCA) ---------------

def test_agent_mode_carries_conversation_history_across_turns(client, monkeypatch, tmp_path):
    """Reported live: 'it does not maintain the context, it treats each
    message as a new request.' Root cause: _handle_agent_chat built
    messages=[{"role": "user", "content": message}] from scratch every
    turn and never touched PMP, unlike plain chat's _handle_chat. A
    second agent_chat with the same session_id must see the first turn's
    exchange in its prompt."""
    seen_messages = []

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        seen_messages.append(messages)
        return {"content": f"reply {len(seen_messages)}", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    session_id = "sess-1"

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "create a calculator", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "permission_mode": "manual", "session_id": session_id,
        })
        while ws.receive_json()["type"] != "agent_done":
            pass

        ws.send_json({
            "type": "agent_chat", "message": "now add a dark theme", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "permission_mode": "manual", "session_id": session_id,
        })
        while ws.receive_json()["type"] != "agent_done":
            pass

    assert len(seen_messages) == 2
    second_turn_prompt = seen_messages[1][0]["content"]
    assert "create a calculator" in second_turn_prompt
    assert "reply 1" in second_turn_prompt
    assert "now add a dark theme" in second_turn_prompt


# --- 6. Claude Code CLI model aliases + Plan mode -----------------------

def test_cli_model_alias_is_parsed_from_suffixed_id():
    assert main._parse_claude_code_cli_model("claude-code-cli") == (True, None)
    assert main._parse_claude_code_cli_model("claude-code-cli:opus") == (True, "opus")
    assert main._parse_claude_code_cli_model("claude-code-cli:sonnet") == (True, "sonnet")
    assert main._parse_claude_code_cli_model("openai/glm-4.6") == (False, None)


def test_plan_mode_with_a_cli_model_asks_the_cli_not_litellm(client, monkeypatch, tmp_path):
    """Plan mode used to pass the raw model string straight to
    agent_completion (litellm) regardless of which model was selected --
    picking a CLI model there reached litellm, which doesn't know what to
    do with a synthetic id, and failed with CONNECTION_FAILED instead of
    actually asking the CLI for a plan."""
    called = {"litellm": False}

    async def fake_agent_completion(**kwargs):
        called["litellm"] = True
        raise AssertionError("Plan mode with a CLI model must never reach litellm")

    async def fake_stream_chat(*, message, model=None, cli_profile_home=None):
        assert "design a widget" in message
        yield "1. Create widget.html\n2. Add styles"

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "design a widget", "model": "claude-code-cli:opus",
            "root": str(tmp_path), "permission_mode": "plan",
        })
        data = ws.receive_json()

    assert called["litellm"] is False
    assert data["type"] == "plan_proposed"
    assert "widget.html" in data["plan"]
