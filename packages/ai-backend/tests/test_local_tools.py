"""Tool calling for llama.cpp: prompt building, history conversion, reply parsing,
and the complete_chat orchestration (with a fake llama.cpp client)."""
import json

import pytest

import llamacpp_client
import local_inference
import local_tools
from errors import LocalBackendError

TOOLS = [
    {"type": "function", "function": {"name": "write_file", "description": "write", "parameters": {"type": "object"}}},
    {"type": "function", "function": {"name": "run_command", "description": "run", "parameters": {"type": "object"}}},
]


def test_parse_hermes_tool_call():
    text = 'I will create it.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "a.py", "content": "x=1"}}\n</tool_call>'
    out = local_tools.parse_response(text, TOOLS)
    assert out["content"] == "I will create it."
    assert len(out["tool_calls"]) == 1
    call = out["tool_calls"][0]
    assert call["name"] == "write_file" and call["id"].startswith("call_")
    assert json.loads(call["arguments"]) == {"path": "a.py", "content": "x=1"}


def test_parse_multiple_calls_and_think_block():
    text = (
        "<think>plan...</think><tool_call>{\"name\":\"write_file\",\"arguments\":{\"path\":\"a\"}}</tool_call>"
        "<tool_call>{\"name\":\"run_command\",\"arguments\":{\"command\":\"ls\"}}</tool_call>"
    )
    out = local_tools.parse_response(text, TOOLS)
    assert [c["name"] for c in out["tool_calls"]] == ["write_file", "run_command"]
    assert out["content"] == ""


def test_parse_bare_json_and_parameters_key_and_fence():
    out = local_tools.parse_response('{"name": "run_command", "parameters": {"command": "dir"}}', TOOLS)
    assert out["tool_calls"][0]["name"] == "run_command"
    assert json.loads(out["tool_calls"][0]["arguments"]) == {"command": "dir"}
    out = local_tools.parse_response('```json\n{"name": "write_file", "arguments": {"path": "p"}}\n```', TOOLS)
    assert out["tool_calls"][0]["name"] == "write_file"


def test_parse_plain_text_unknown_tool_and_broken_json_stay_text():
    assert local_tools.parse_response("All done.", TOOLS) == {"content": "All done.", "tool_calls": None}
    unknown = local_tools.parse_response('<tool_call>{"name": "delete_everything", "arguments": {}}</tool_call>', TOOLS)
    assert unknown["tool_calls"] is None
    broken = local_tools.parse_response("<tool_call>{not json</tool_call>", TOOLS)
    assert broken["tool_calls"] is None
    # JSON that merely looks like data is not a tool call.
    assert local_tools.parse_response('{"name": "Bob", "age": 3}', TOOLS)["tool_calls"] is None


def test_string_arguments_are_decoded():
    out = local_tools.parse_response('<tool_call>{"name":"write_file","arguments":"{\\"path\\": \\"a\\"}"}</tool_call>', TOOLS)
    assert json.loads(out["tool_calls"][0]["arguments"]) == {"path": "a"}


def test_prepare_messages_adds_tools_converts_history():
    history = [
        {"role": "system", "content": "You are an agent."},
        {"role": "user", "content": "make a.py"},
        {"role": "assistant", "content": "ok", "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "write_file", "arguments": '{"path": "a.py"}'}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "written"},
        {"role": "tool", "tool_call_id": "c2", "content": "second"},
    ]
    out = local_tools.prepare_messages(history, TOOLS)
    assert out[0]["role"] == "system" and "<tools>" in out[0]["content"] and "You are an agent." in out[0]["content"]
    assert "write_file" in out[0]["content"]
    assert out[2]["role"] == "assistant" and '"name": "write_file"' in out[2]["content"] and "<tool_call>" in out[2]["content"]
    assert out[3]["role"] == "user"
    assert out[3]["content"].count("<tool_response>") == 2  # consecutive results merge into one turn
    assert len(out) == 4
    assert all(m["role"] in ("system", "user", "assistant") for m in out)


def test_prepare_messages_without_system_prepends_one_and_without_tools_adds_none():
    out = local_tools.prepare_messages([{"role": "user", "content": "hi"}], TOOLS)
    assert out[0]["role"] == "system" and out[1] == {"role": "user", "content": "hi"}
    plain = local_tools.prepare_messages([{"role": "user", "content": "hi"}], [])
    assert plain == [{"role": "user", "content": "hi"}]


# ------------------------------------------------------- complete_chat

class FakeLlama:
    def __init__(self, reply="", error=None):
        self.reply, self.error, self.loaded, self.sent = reply, error, [], None

    def load(self, path, *, n_ctx):
        self.loaded.append((path, n_ctx))

    def complete(self, *, messages, max_tokens):
        self.sent = (messages, max_tokens)
        if self.error:
            raise self.error
        return self.reply


class FakeOllama:
    base_url = "http://127.0.0.1:1"


def _setup(monkeypatch, llama, size_gb=1.0, ram=32.0):
    from pathlib import Path

    import ollama_blobs
    import system_profile

    blob = ollama_blobs.BlobModel(tag="m:1", path=Path("/x/m.gguf"), size_bytes=int(size_gb * 1024**3))

    async def decide(client, model):
        return local_inference.Decision(local_inference.BACKEND_LLAMACPP, "", blob)
    monkeypatch.setattr(local_inference, "choose_backend", decide)
    monkeypatch.setattr(local_inference, "_client", lambda: llama)
    monkeypatch.setattr(llamacpp_client, "is_available", lambda: True)  # in-process path
    monkeypatch.setattr(system_profile, "detect_hardware", lambda: type("P", (), {"total_ram_gb": ram})())


@pytest.mark.asyncio
async def test_complete_chat_returns_parsed_tool_calls(monkeypatch):
    llama = FakeLlama('<tool_call>{"name":"write_file","arguments":{"path":"a"}}</tool_call>')
    _setup(monkeypatch, llama)
    out = await local_inference.complete_chat(
        FakeOllama(), model="m:1", messages=[{"role": "user", "content": "go"}], tools=TOOLS
    )
    assert out["tool_calls"][0]["name"] == "write_file"
    assert llama.loaded[0][1] == local_inference.AGENT_N_CTX
    sent, max_tokens = llama.sent
    assert sent[0]["role"] == "system" and max_tokens == local_inference.AGENT_MAX_TOKENS


@pytest.mark.asyncio
async def test_complete_chat_plain_turn_without_tools(monkeypatch):
    llama = FakeLlama("Here is the plan.")
    _setup(monkeypatch, llama)
    out = await local_inference.complete_chat(
        FakeOllama(), model="m:1", messages=[{"role": "user", "content": "plan"}], tools=[]
    )
    assert out == {"content": "Here is the plan.", "tool_calls": None}
    assert llama.sent[0] == [{"role": "user", "content": "plan"}]


@pytest.mark.asyncio
async def test_complete_chat_errors_are_typed(monkeypatch):
    _setup(monkeypatch, FakeLlama(error=ValueError("Requested tokens (9000) exceed context window of 8192")))
    with pytest.raises(LocalBackendError, match="context window"):
        await local_inference.complete_chat(FakeOllama(), model="m:1", messages=[{"role": "user", "content": "x"}], tools=TOOLS)
    _setup(monkeypatch, FakeLlama(error=RuntimeError("boom")))
    with pytest.raises(LocalBackendError, match="boom"):
        await local_inference.complete_chat(FakeOllama(), model="m:1", messages=[{"role": "user", "content": "x"}], tools=TOOLS)
    _setup(monkeypatch, FakeLlama("x"), size_gb=40, ram=16)
    with pytest.raises(LocalBackendError, match="needs about"):
        await local_inference.complete_chat(FakeOllama(), model="m:1", messages=[{"role": "user", "content": "x"}], tools=TOOLS)
