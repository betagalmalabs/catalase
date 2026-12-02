"""Chat image attachment (parity with the Claude Code VS Code extension's
attach button, which Catalase never had). Covers:
  1. Images reach litellm as vision content for a cloud model.
  2. Local Ollama and CLI-subscription models reject attachments with a
     clear, actionable error instead of silently ignoring the image.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import litellm_adapter
import main


@pytest.fixture
def client():
    return TestClient(main.app)


def test_images_reach_litellm_as_vision_content(client, monkeypatch):
    seen = {}

    async def fake_stream_completion_with_fallback(*, model, message, api_keys, images=None, effort=None, thinking=False):
        seen["images"] = images
        yield (model, "described")

    monkeypatch.setattr(main, "stream_completion_with_fallback", fake_stream_completion_with_fallback)

    data_url = "data:image/png;base64,aGVsbG8="
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "anthropic/claude-sonnet-5",
            "api_keys": {"anthropic": "fake-key"}, "images": [data_url],
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert seen["images"] == [data_url]


def test_build_user_content_includes_image_url_parts():
    content = litellm_adapter._build_user_content("what is this?", ["data:image/png;base64,aGVsbG8="])
    assert content[0] == {"type": "text", "text": "what is this?"}
    assert content[1]["type"] == "image_url"
    assert content[1]["image_url"]["url"].startswith("data:image/png")


def test_build_user_content_stays_a_plain_string_without_images():
    """Requests that never attach an image must keep the exact same request
    shape as before this feature existed -- a content array with only a
    text part risks providers that only accept a bare string."""
    assert litellm_adapter._build_user_content("hello", None) == "hello"
    assert litellm_adapter._build_user_content("hello", []) == "hello"


def test_images_are_rejected_for_ollama(client, monkeypatch):
    """Ollama's plain chat path has no structured-multimodal-content or
    file-path-reference mechanism -- attaching an image must fail loudly,
    not silently answer as if there were no image."""

    async def fail_if_called(*args, **kwargs):
        raise AssertionError("ollama.stream_chat must never be called when an image was rejected")
        yield  # pragma: no cover - unreachable, keeps this an async generator

    monkeypatch.setattr(main.ollama, "stream_chat", fail_if_called)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "qwen2.5-coder:1.5b",
            "images": ["data:image/png;base64,aGVsbG8="],
        })
        data = ws.receive_json()

    assert data["type"] == "error"
    assert data["code"] == "IMAGES_NOT_SUPPORTED"


def test_images_reach_claude_code_cli_as_temp_file_paths(client, monkeypatch, tmp_path):
    """The Claude Code CLI has no image-attachment flag (verified against
    `claude --help`) but reads a real file when its path is referenced in
    the prompt text (verified live against the installed CLI) --
    claude_code_cli_stream_chat must actually receive the images list, not
    be rejected the way it used to be before this was wired up."""
    seen = {}

    async def fake_claude_code_cli_stream_chat(*, message, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        seen["images"] = images
        seen["message"] = message
        seen["root"] = root
        yield "described"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_claude_code_cli_stream_chat)

    data_url = "data:image/png;base64,aGVsbG8="
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "claude-code-cli",
            "images": [data_url], "root": str(tmp_path),
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert data["type"] == "done"
    assert seen["images"] == [data_url]


def test_images_reach_claude_code_cli_with_model_alias_suffix(client, monkeypatch, tmp_path):
    """Regression test: 'claude-code-cli:sonnet' (the alias-suffixed id the
    real model selector actually sends -- see modelSelector.js's
    CLAUDE_CODE_CLI_ALIASES) independently matches litellm_adapter's
    is_local_model() heuristic ('has a colon, no slash') the same way any
    Ollama tag does. main.py's images-rejection check originally excluded
    is_cli_model from being tested directly but still included
    is_local_model(model) in the same OR, which fired anyway for this
    exact string shape -- caught live via Playwright after the bare
    'claude-code-cli' id (tested above) had already passed and hid the
    bug, since it has no colon at all."""
    seen = {}

    async def fake_claude_code_cli_stream_chat(*, message, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        seen["images"] = images
        yield "described"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_claude_code_cli_stream_chat)

    data_url = "data:image/png;base64,aGVsbG8="
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "claude-code-cli:sonnet",
            "images": [data_url], "root": str(tmp_path),
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert data["type"] == "done", f"expected success, got: {data}"
    assert seen["images"] == [data_url]


# ---- Agent / Plan mode image attachments (images work in every mode) ----

def test_agent_chat_sends_images_as_vision_content(client, monkeypatch, tmp_path):
    seen = {}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        seen["content"] = messages[0]["content"]
        return {"content": "I see it", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    data_url = "data:image/png;base64,aGVsbG8="
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "what is this?", "model": "claude-sonnet-4-5",
            "api_keys": {"anthropic": "fake-key"}, "root": str(tmp_path), "images": [data_url],
        })
        while ws.receive_json()["type"] != "agent_done":
            pass
    parts = seen["content"]
    assert isinstance(parts, list)
    assert parts[0]["type"] == "text" and "what is this?" in parts[0]["text"]
    assert parts[1] == {"type": "image_url", "image_url": {"url": data_url}}
    store = main._pmp_stores.pop(main._normalize_root(str(tmp_path)), None)
    if store:
        store.close()


def test_agent_chat_rejects_images_for_local_models(client, tmp_path):
    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "agent_chat", "message": "what is this?", "model": "qwen2.5-coder:1.5b",
            "root": str(tmp_path), "images": ["data:image/png;base64,aGVsbG8="],
        })
        data = ws.receive_json()
    assert data["type"] == "error"
    assert data["code"] == "IMAGES_NOT_SUPPORTED"
    store = main._pmp_stores.pop(main._normalize_root(str(tmp_path)), None)
    if store:
        store.close()


def test_agent_chat_without_images_keeps_plain_string_content(client, monkeypatch, tmp_path):
    seen = {}

    async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
        seen["content"] = messages[0]["content"]
        return {"content": "ok", "tool_calls": None}

    monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "hi", "model": "claude-sonnet-4-5",
                      "api_keys": {"anthropic": "k"}, "root": str(tmp_path)})
        while ws.receive_json()["type"] != "agent_done":
            pass
    assert isinstance(seen["content"], str)
    store = main._pmp_stores.pop(main._normalize_root(str(tmp_path)), None)
    if store:
        store.close()


def test_agent_chat_images_reach_claude_code_cli_agent(client, monkeypatch, tmp_path):
    seen = {}

    async def fake_cli_agent(*, message, root, permission_mode="manual", model=None, timeout=300.0, cli_profile_home=None, images=None):
        seen["images"] = images
        yield ("agent_text", "done")

    monkeypatch.setattr(main, "claude_code_cli_stream_agent_chat", fake_cli_agent)
    data_url = "data:image/png;base64,aGVsbG8="
    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "agent_chat", "message": "look", "model": "claude-code-cli",
                      "root": str(tmp_path), "permission_mode": "auto", "images": [data_url]})
        while ws.receive_json()["type"] != "agent_done":
            pass
    assert seen["images"] == [data_url]
    store = main._pmp_stores.pop(main._normalize_root(str(tmp_path)), None)
    if store:
        store.close()
