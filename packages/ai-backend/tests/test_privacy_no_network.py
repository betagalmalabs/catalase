"""UX-07: privacy mode must make zero outbound network calls.

The existing test asserted the *response* never came from a paid model
(cost stayed $0.00), which is a strong proxy but not the same claim. This
observes the socket layer directly: any attempt to open a connection to a
non-local address fails the test, whether or not it would have cost money.
"""
from __future__ import annotations

import socket

import pytest
from fastapi.testclient import TestClient

import main

LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "0.0.0.0"}


@pytest.fixture
def block_external_sockets(monkeypatch):
    """Fails the test on any connection to a non-local address.

    Patching socket itself, rather than trusting the code under test to
    route correctly, is the point: this catches an outbound call made by
    any layer — litellm, httpx, a transitive dependency — not just the ones
    the author remembered to check.
    """
    attempts = []
    real_connect = socket.socket.connect
    real_create = socket.create_connection

    def _is_local(address):
        host = address[0] if isinstance(address, tuple) else str(address)
        return host in LOCAL_HOSTS or str(host).startswith("127.")

    def guarded_connect(self, address, *a, **k):
        if not _is_local(address):
            attempts.append(address)
            raise AssertionError(f"privacy mode attempted an outbound connection to {address}")
        return real_connect(self, address, *a, **k)

    def guarded_create(address, *a, **k):
        if not _is_local(address):
            attempts.append(address)
            raise AssertionError(f"privacy mode attempted an outbound connection to {address}")
        return real_create(address, *a, **k)

    monkeypatch.setattr(socket.socket, "connect", guarded_connect)
    monkeypatch.setattr(socket, "create_connection", guarded_create)
    return attempts


@pytest.fixture
def client():
    return TestClient(main.app)


def test_ux07_privacy_mode_makes_no_outbound_connections(client, block_external_sockets, monkeypatch):
    """A cloud model is requested WITH a key configured — the case where a
    non-enforcing implementation would happily call out."""
    streamed = []

    async def fake_local_stream(*, model, message):
        streamed.append(model)
        yield "local answer"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_local_stream)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat",
            "message": "summarise this repository",
            "model": "anthropic/claude-sonnet-5",
            "local_only": True,
            "api_keys": {"anthropic": "sk-ant-would-work-if-used"},
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert block_external_sockets == [], f"outbound connections attempted: {block_external_sockets}"
    assert streamed, "privacy mode did not fall back to a local model"
    assert all(main.is_local_model(m) for m in streamed), f"non-local model used under privacy mode: {streamed}"


def test_ux07_is_enforced_server_side_not_just_in_the_ui(client, block_external_sockets, monkeypatch):
    """A modified or buggy client must not be able to bypass privacy mode,
    so enforcement cannot live only in the renderer."""
    used = []

    async def fake_local_stream(*, model, message):
        used.append(model)
        yield "ok"

    monkeypatch.setattr(main.ollama, "stream_chat", fake_local_stream)

    with client.websocket_connect("/") as ws:
        # A client that "forgot" to downgrade the model itself.
        ws.send_json({
            "type": "chat", "message": "hi",
            "model": "openai/gpt-4o",
            "local_only": True,
            "api_keys": {"openai": "sk-real-looking-key"},
        })
        while True:
            if ws.receive_json()["type"] in ("done", "error"):
                break

    assert block_external_sockets == []
    assert used and all(main.is_local_model(m) for m in used)


def test_the_guard_itself_actually_catches_an_outbound_call():
    """A test that cannot fail proves nothing — verify the socket guard
    trips on a real external connection attempt."""
    import socket as socket_module

    attempts = []
    real_create = socket_module.create_connection

    def guarded(address, *a, **k):
        host = address[0] if isinstance(address, tuple) else str(address)
        if host not in LOCAL_HOSTS and not str(host).startswith("127."):
            attempts.append(address)
            raise AssertionError("blocked")
        return real_create(address, *a, **k)

    socket_module.create_connection = guarded
    try:
        with pytest.raises(AssertionError):
            socket_module.create_connection(("api.anthropic.com", 443))
    finally:
        socket_module.create_connection = real_create

    assert attempts == [("api.anthropic.com", 443)]
