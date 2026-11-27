"""Integration tests for the HTTP routes added by TODO.md Phase 1's
"Claude Code CLI Provider" and "Marketplace: Model Catalog" — mocks only
the actual subprocess/network calls (claude CLI, npm, Ollama daemon), same
approach as the existing /ollama/pull and /settings/test-key tests."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import claude_code_cli
import main
from claude_code_cli import CliStatus


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture(autouse=True)
def _no_discovered_models(monkeypatch):
    # Isolate from this machine's real ~/.catalase/marketplace_cache.json --
    # see the identical fixture/comment in tests/test_marketplace.py.
    monkeypatch.setattr("model_discovery.load_cache", lambda: None)


def test_claude_code_cli_status_not_installed(client, monkeypatch):
    async def fake_detect():
        return CliStatus(installed=False, version=None, logged_in=False)

    monkeypatch.setattr(main, "claude_code_cli_detect", fake_detect)
    resp = client.get("/claude-code-cli/status")
    assert resp.status_code == 200
    assert resp.json() == {"installed": False, "version": None, "logged_in": False, "subscription_type": None}


def test_claude_code_cli_status_connected(client, monkeypatch):
    async def fake_detect():
        return CliStatus(installed=True, version="2.1.0", logged_in=True, subscription_type="pro")

    monkeypatch.setattr(main, "claude_code_cli_detect", fake_detect)
    resp = client.get("/claude-code-cli/status")
    assert resp.json() == {"installed": True, "version": "2.1.0", "logged_in": True, "subscription_type": "pro"}


def test_claude_code_cli_install_stream(client, monkeypatch):
    async def fake_install(**kwargs):
        yield {"status": "progress", "line": "added 1 package"}
        yield {"status": "done"}

    monkeypatch.setattr(main, "claude_code_cli_install", fake_install)
    resp = client.get("/claude-code-cli/install")
    assert resp.status_code == 200
    lines = [line for line in resp.text.strip().split("\n") if line]
    assert '"status": "done"' in lines[-1] or '"status":"done"' in lines[-1].replace(" ", "")


def test_chat_dispatches_to_claude_code_cli_for_that_model_id(client, monkeypatch):
    async def fake_stream_chat(*, message: str, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        yield "hello "
        yield "from claude code cli"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "hi", "model": "claude-code-cli"})
        tokens = []
        while True:
            data = ws.receive_json()
            if data["type"] == "token":
                tokens.append(data["delta"])
            elif data["type"] == "done":
                assert data["model"] == "claude-code-cli"
                break
            elif data["type"] == "error":
                pytest.fail(f"unexpected error: {data}")
        assert "".join(tokens) == "hello from claude code cli"


def test_chat_claude_code_cli_reports_zero_cost():
    from cost_tracker import PRICE_PER_1K_TOKENS

    assert PRICE_PER_1K_TOKENS[claude_code_cli.MODEL_ID] == 0.0


def test_marketplace_models_route_returns_full_catalog(client, monkeypatch):
    async def fake_list_models():
        return []

    monkeypatch.setattr(main.ollama, "list_models", fake_list_models)
    resp = client.get("/marketplace/models")
    assert resp.status_code == 200
    body = resp.json()
    assert "models" in body
    assert len(body["models"]) == len(main.MARKETPLACE_CATALOG)
    for entry in body["models"]:
        assert entry["fit"] in {"preferred", "will_run_slower", "not_recommended", "unknown"}


def test_marketplace_models_route_marks_installed_from_ollama_tags(client, monkeypatch):
    async def fake_list_models():
        return [{"name": "qwen2.5-coder:7b"}]

    monkeypatch.setattr(main.ollama, "list_models", fake_list_models)
    resp = client.get("/marketplace/models")
    body = resp.json()
    coder_7b = next(m for m in body["models"] if m["id"] == "qwen2.5-coder-7b")
    assert coder_7b["installed"] is True


def test_marketplace_install_unknown_model_id_returns_404(client):
    resp = client.get("/marketplace/models/not-a-real-model/install")
    assert resp.status_code == 404


def test_marketplace_install_known_model_streams_ollama_pull_progress(client, monkeypatch):
    async def fake_pull_model(tag):
        assert tag == "mistral:7b"
        yield {"status": "downloading", "completed": 50, "total": 100}
        yield {"status": "success"}

    # Installs are preflighted (Ollama reachable, enough disk/RAM) before any
    # download starts; pin those so this test exercises only the stream.
    import ollama_setup

    async def fake_probe(base_url=None):
        return True, []

    monkeypatch.setattr(ollama_setup, "probe_ollama", fake_probe)
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr(
        ollama_setup,
        "preflight_pull",
        lambda model, **kw: {"level": "ok", "can_override": False, "code": None, "message": ""},
    )
    monkeypatch.setattr(main.ollama, "pull_model", fake_pull_model)
    resp = client.get("/marketplace/models/mistral-7b/install")
    assert resp.status_code == 200
    assert "success" in resp.text


def test_marketplace_install_reports_ollama_not_installed(client, monkeypatch):
    """The Marketplace Install button used to stream nothing useful when
    Ollama was missing; it must now return an explicit, actionable error."""
    import json as _json

    import ollama_setup

    async def fake_probe(base_url=None):
        return False, []

    monkeypatch.setattr(ollama_setup, "probe_ollama", fake_probe)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    resp = client.get("/marketplace/models/mistral-7b/install")
    first = _json.loads(resp.text.splitlines()[0])
    assert first["status"] == "error" and first["code"] == "ollama_not_installed"


# ---------------------------------------------------------------------------
# T5-T9 - Negative tests for POST /claude-code-cli/auth-logout (Issue 3)
# ---------------------------------------------------------------------------

def test_auth_logout_route_returns_ok_false_when_cli_not_installed(client, monkeypatch):
    """T5: When the CLI is not installed, the route returns HTTP 200 with
    ok=False and a human-readable message — not a 5xx error."""
    async def fake_logout():
        return {"ok": False, "message": "Claude Code CLI is not installed."}

    monkeypatch.setattr(main, "claude_code_cli_auth_logout", fake_logout)
    resp = client.post("/claude-code-cli/auth-logout")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert "installed" in body["message"].lower()


def test_auth_logout_route_returns_ok_false_when_subprocess_times_out(client, monkeypatch):
    """T6: A subprocess timeout (or non-zero exit) is surfaced as ok=False
    with 'timed out' in the message — distinguishable from 'not installed'."""
    async def fake_logout():
        return {"ok": False, "message": "Sign-out failed or timed out. Try running `claude auth logout` in a terminal."}

    monkeypatch.setattr(main, "claude_code_cli_auth_logout", fake_logout)
    resp = client.post("/claude-code-cli/auth-logout")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert "timed out" in body["message"].lower()


def test_auth_logout_route_returns_ok_true_on_success(client, monkeypatch):
    """T7: Happy path — route returns HTTP 200 with ok=True and a non-empty
    confirmation message that the UI can display."""
    async def fake_logout():
        return {"ok": True, "message": "Signed out. Click Recheck to confirm."}

    monkeypatch.setattr(main, "claude_code_cli_auth_logout", fake_logout)
    resp = client.post("/claude-code-cli/auth-logout")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["message"]


def test_auth_logout_route_get_method_not_allowed(client):
    """T8: The route is POST-only — a GET must return 405 Method Not Allowed,
    not 404, confirming the route exists but rejects the wrong verb."""
    resp = client.get("/claude-code-cli/auth-logout")
    assert resp.status_code == 405


def test_auth_logout_route_response_is_json(client, monkeypatch):
    """T9: Content-Type must be application/json regardless of ok value —
    the frontend does resp.json() unconditionally."""
    async def fake_logout():
        return {"ok": True, "message": "Signed out."}

    monkeypatch.setattr(main, "claude_code_cli_auth_logout", fake_logout)
    resp = client.post("/claude-code-cli/auth-logout")
    assert "application/json" in resp.headers.get("content-type", "")
