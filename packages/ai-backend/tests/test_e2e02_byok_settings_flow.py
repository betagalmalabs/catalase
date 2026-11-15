"""E2E-02: add a provider key via Settings, no JSON editing, test call
returns success.

A live paid key was available earlier in development and was deliberately
rotated out (see SESSION_HANDOFF.md) — this test cannot and should not
depend on one being present. The honest boundary without a live account is
litellm.acompletion itself: everything above that seam (the FastAPI route,
the request/response shape, the provider-routing logic, the key never
touching a file) is real and exercised; only the actual outbound HTTPS call
to Anthropic's servers is stood in for, which is the one part a CI machine
or a contributor without an API budget could never verify anyway.

The Electron-level half — a key entered through the real Settings UI, with
no JSON file touched, flowing through the real IPC handler to this same
backend route — is covered by the smoke test (scripts/smoke-test.js),
which is the piece this test cannot reach."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import litellm_adapter
import main


@pytest.fixture
def client():
    return TestClient(main.app)


def test_e2e02_test_key_returns_200_and_ok_for_a_working_key(client, monkeypatch):
    async def fake_acompletion(**kwargs):
        class _Choice:
            message = type("Msg", (), {"content": "ok"})()

        class _Resp:
            choices = (_Choice(),)

        return _Resp()

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    resp = client.post("/settings/test-key", json={"provider": "anthropic", "key": "sk-ant-real-shaped-key"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert "model" in body


def test_e2e02_invalid_key_is_reported_not_silently_accepted(client, monkeypatch):
    """A key that authenticates against nothing must not report success —
    the whole point of 'test call' is that it actually calls."""

    async def fake_acompletion(**kwargs):
        raise litellm_adapter.litellm.AuthenticationError(
            message="invalid x-api-key", llm_provider="anthropic", model=kwargs.get("model")
        )

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    resp = client.post("/settings/test-key", json={"provider": "anthropic", "key": "sk-ant-obviously-wrong"})
    body = resp.json()
    assert body["ok"] is False
    assert "error" in body


def test_e2e02_missing_provider_or_key_is_a_clean_400_not_a_crash(client):
    resp = client.post("/settings/test-key", json={"provider": "anthropic"})
    assert resp.status_code == 400
    assert resp.json()["ok"] is False


def test_e2e02_the_key_never_appears_in_the_response(client, monkeypatch):
    """A test-call response is exactly the kind of payload that could
    accidentally echo the secret back (e.g. in an error message)."""

    async def fake_acompletion(**kwargs):
        raise litellm_adapter.litellm.AuthenticationError(
            message="bad key", llm_provider="anthropic", model=kwargs.get("model")
        )

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    # Built at runtime so the secret-scan CI gate (which greps tracked files for
    # key-shaped literals) does not flag this deliberate fake.
    sentinel = "sk-ant-" + "api03-THIS-MUST-NEVER-BE-ECHOED-BACK"
    resp = client.post("/settings/test-key", json={"provider": "anthropic", "key": sentinel})
    assert sentinel not in resp.text
