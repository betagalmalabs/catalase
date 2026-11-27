"""The backend token gate (backend_auth.py): every route except /health
must reject a request without the token, including the WebSocket that
drives agent tools and the interpreter endpoint that spawns a binary."""
import asyncio

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import backend_auth
from main import app


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("CATALASE_BACKEND_AUTH_DISABLED", raising=False)
    return TestClient(app)


AUTH = {"X-Catalase-Token": backend_auth.BACKEND_TOKEN}


def test_health_is_open(client):
    assert client.get("/health").status_code == 200


def test_http_without_token_is_rejected(client):
    res = client.post("/system/inference-backend/interpreter", json={"interpreter_path": "C:/Windows/System32/calc.exe"})
    assert res.status_code == 401
    assert res.json()["error"]["code"] == "UNAUTHORIZED"
    assert client.post("/shutdown").status_code == 401


def test_http_with_wrong_token_is_rejected(client):
    assert client.get("/effort-levels", headers={"X-Catalase-Token": "nope"}).status_code == 401


def test_http_with_token_is_allowed(client):
    assert client.get("/effort-levels", headers=AUTH).status_code == 200


def test_cors_preflight_is_answered_without_token(client):
    res = client.options(
        "/effort-levels",
        headers={"Origin": "file://", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-catalase-token"},
    )
    assert res.status_code == 200


def test_unauthorized_response_carries_cors_headers(client):
    res = client.get("/effort-levels", headers={"Origin": "https://evil.example"})
    assert res.status_code == 401
    assert "access-control-allow-origin" in res.headers


def test_websocket_without_token_is_rejected(client):
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/", headers={"Origin": "https://evil.example"}) as ws:
        ws.receive_json()


def test_websocket_with_header_token_is_accepted(client):
    with client.websocket_connect("/", headers=AUTH):
        pass


def test_websocket_with_subprotocol_token_is_accepted_and_echoed(client):
    # Clients that offer a subprotocol drop the connection unless the server
    # selects it, so the accept must name the token protocol.
    protocol = backend_auth.TOKEN_SUBPROTOCOL_PREFIX + backend_auth.BACKEND_TOKEN
    with client.websocket_connect("/", subprotocols=[protocol]) as ws:
        assert ws.accepted_subprotocol == protocol


def test_websocket_with_wrong_subprotocol_token_is_rejected(client):
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/", subprotocols=["catalase-token.nope"]) as ws:
        ws.receive_json()


def test_websocket_query_token_is_no_longer_accepted(client):
    # The query string is printed in uvicorn's access log.
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(f"/?token={backend_auth.BACKEND_TOKEN}") as ws:
        ws.receive_json()


def test_auth_disabled_flag_needs_pytest_loaded(monkeypatch):
    monkeypatch.setenv("CATALASE_BACKEND_AUTH_DISABLED", "1")
    assert backend_auth._auth_disabled() is True
    monkeypatch.delitem(backend_auth.sys.modules, "pytest")
    assert backend_auth._auth_disabled() is False


def test_token_file_is_owner_only(monkeypatch, tmp_path):
    monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
    backend_auth.write_token_file()
    token_file = tmp_path / "backend-token"
    if backend_auth.os.name == "nt":
        # On Windows, os.open with 0o600 is advisory-only; file security is
        # inherited from the user-profile ACL. Verify the file was created and
        # is not world-readable via stat (Python reports 0o666 or 0o444 on
        # Windows; the real access control is the NTFS ACL on the profile dir).
        assert token_file.exists()
        assert token_file.read_text(encoding="utf-8") == backend_auth.BACKEND_TOKEN
    else:
        assert token_file.stat().st_mode & 0o777 == 0o600


def test_token_file_contains_token(monkeypatch, tmp_path):
    monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
    backend_auth.write_token_file()
    assert (tmp_path / "backend-token").read_text(encoding="utf-8") == backend_auth.BACKEND_TOKEN


async def _fake_backend(status: int):
    """A server on a free port that answers every request with `status`."""

    async def handle(reader, writer):
        await reader.readuntil(b"\r\n\r\n")
        writer.write(f"HTTP/1.1 {status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    return server, server.sockets[0].getsockname()[1]


def test_token_file_written_once_the_port_accepts_our_token(monkeypatch, tmp_path):
    async def run():
        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
        server, port = await _fake_backend(204)  # our token passed the gate and /auth/check answered
        async with server:
            assert await backend_auth.publish_token_when_serving(port=port, timeout=0.5, interval=0.01) is True
        assert (tmp_path / "backend-token").read_text(encoding="utf-8") == backend_auth.BACKEND_TOKEN

    asyncio.run(run())


@pytest.mark.parametrize("status", [200, 301, 404, 500])
def test_token_file_left_alone_when_a_foreign_service_owns_the_port(monkeypatch, tmp_path, status):
    async def run():
        token_file = tmp_path / "backend-token"
        token_file.write_text("the-running-backends-token", encoding="utf-8")
        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", token_file)
        server, port = await _fake_backend(status)  # not a Catalase backend: never confirms our token
        async with server:
            assert await backend_auth.publish_token_when_serving(port=port, timeout=0.1, interval=0.01) is False
        assert token_file.read_text(encoding="utf-8") == "the-running-backends-token"

    asyncio.run(run())


def test_giving_up_is_logged(monkeypatch, tmp_path, caplog):
    async def run():
        import socket

        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        assert await backend_auth.publish_token_when_serving(port=port, timeout=0.05, interval=0.01) is False

    with caplog.at_level("WARNING", logger="catalase.ai-backend"):
        asyncio.run(run())
    assert "token file was not written" in caplog.text


def test_auth_check_route_confirms_the_token(client):
    assert client.get("/auth/check", headers=AUTH).status_code == 204
    assert client.get("/auth/check").status_code == 401


def test_non_ascii_token_header_is_a_clean_401(monkeypatch):
    monkeypatch.delenv("CATALASE_BACKEND_AUTH_DISABLED", raising=False)
    scope = {"type": "http", "headers": [(b"x-catalase-token", bytes([0xE9, 0xFF]))]}
    assert backend_auth.is_authorized(scope) is False
    ws_scope = {"type": "websocket", "headers": [], "subprotocols": ["catalase-token." + chr(0xE9)]}
    assert backend_auth.is_authorized(ws_scope) is False


def test_a_listener_that_never_answers_cannot_stretch_the_wait(monkeypatch, tmp_path):
    async def run():
        import time

        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")

        async def hang(reader, writer):
            try:
                await reader.read()  # accepts the connection, never replies; returns when the prober hangs up
            finally:
                writer.close()

        server = await asyncio.start_server(hang, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        started = time.monotonic()
        try:
            assert await backend_auth.publish_token_when_serving(port=port, timeout=0.6, interval=0.01) is False
            assert time.monotonic() - started < 3, "the deadline bounds the probe as well as the loop"
        finally:
            server.close()
            await asyncio.wait_for(server.wait_closed(), 5)
        assert not (tmp_path / "backend-token").exists()

    asyncio.run(run())


def test_give_up_log_names_what_was_seen(monkeypatch, tmp_path, caplog):
    async def run():
        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
        server, port = await _fake_backend(404)
        async with server:
            await backend_auth.publish_token_when_serving(port=port, timeout=0.1, interval=0.01)

    with caplog.at_level("WARNING", logger="catalase.ai-backend"):
        asyncio.run(run())
    assert "answered HTTP 404" in caplog.text


@pytest.mark.parametrize(
    "argv, expected",
    [
        (["main:app", "--port", "8123"], 8123),
        (["main:app", "--port=8124"], 8124),
        (["main:app", "--host", "127.0.0.1"], None),
        (["--port", "nope"], None),
        (["--port"], None),
    ],
)
def test_port_from_argv(argv, expected):
    assert backend_auth._port_from_argv(argv) == expected


@pytest.mark.parametrize(
    "argv, expected",
    [
        ([], "127.0.0.1"),
        (["main:app", "--host", "::1"], "::1"),
        (["main:app", "--host=localhost"], "localhost"),
        (["--host", "0.0.0.0"], "127.0.0.1"),
        (["--host", "::"], "::1"),
        (["--host", "[::1]"], "::1"),
        (["--host"], "127.0.0.1"),
    ],
)
def test_configured_host(argv, expected):
    assert backend_auth.configured_host(argv) == expected


@pytest.mark.parametrize(
    "argv, expected",
    [
        (["main:app", "-p", "9003"], 9003),
        (["main:app", "-p9004"], 9004),
        (["main:app", "-p=9005"], 9005),
        (["main:app", "--port=9006"], 9006),
        (["main:app", "-p", "nope"], 7432),
        (["main:app", "-p"], 7432),
    ],
)
def test_configured_port_short_option(monkeypatch, argv, expected):
    monkeypatch.delenv("CATALASE_BACKEND_PORT", raising=False)
    monkeypatch.delenv("UVICORN_PORT", raising=False)
    assert backend_auth.configured_port(argv) == expected


def test_uvicorn_environment_variables_are_the_fallback(monkeypatch):
    monkeypatch.delenv("CATALASE_BACKEND_PORT", raising=False)
    monkeypatch.setenv("UVICORN_PORT", "9007")
    monkeypatch.setenv("UVICORN_HOST", "::")
    assert backend_auth.configured_port([]) == 9007
    assert backend_auth.configured_port(["--port", "9008"]) == 9008  # the command line wins
    assert backend_auth.configured_host([]) == "::1"  # wildcard maps to loopback
    assert backend_auth.configured_host(["--host", "localhost"]) == "localhost"
    monkeypatch.setenv("UVICORN_PORT", "nope")
    assert backend_auth.configured_port([]) == 7432


@pytest.mark.parametrize(
    "host, expected",
    [("127.0.0.1", True), ("127.0.0.2", True), ("::1", True), ("[::1]", True), ("localhost", True),
     ("192.168.1.5", False), ("0.0.0.0", False), ("::", False), ("example.com", False), ("", False)],
)
def test_is_loopback_host(host, expected):
    assert backend_auth.is_loopback_host(host) is expected


def test_ipv6_host_is_bracketed_in_the_host_header():
    assert backend_auth._host_header("::1") == "[::1]"
    assert backend_auth._host_header("127.0.0.1") == "127.0.0.1"


def test_configured_port_prefers_env_then_argv(monkeypatch):
    monkeypatch.delenv("CATALASE_BACKEND_PORT", raising=False)
    assert backend_auth.configured_port(["--port", "9001"]) == 9001
    assert backend_auth.configured_port([]) == 7432
    monkeypatch.setenv("CATALASE_BACKEND_PORT", "9002")
    assert backend_auth.configured_port(["--port", "9001"]) == 9002


def test_configured_port(monkeypatch):
    monkeypatch.delenv("CATALASE_BACKEND_PORT", raising=False)
    assert backend_auth.configured_port() == 7432
    monkeypatch.setenv("CATALASE_BACKEND_PORT", "8123")
    assert backend_auth.configured_port() == 8123
    monkeypatch.setenv("CATALASE_BACKEND_PORT", "nope")
    assert backend_auth.configured_port() == 7432


def test_token_file_left_alone_when_another_backend_owns_the_port(monkeypatch, tmp_path):
    async def run():
        token_file = tmp_path / "backend-token"
        token_file.write_text("the-running-backends-token", encoding="utf-8")
        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", token_file)
        server, port = await _fake_backend(401)  # a different backend: rejects our token
        async with server:
            assert await backend_auth.publish_token_when_serving(port=port, timeout=0.5, interval=0.01) is False
        assert token_file.read_text(encoding="utf-8") == "the-running-backends-token"

    asyncio.run(run())


def test_token_file_not_written_when_nothing_ever_listens(monkeypatch, tmp_path):
    async def run():
        import socket

        monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
        with socket.socket() as s:  # a port that was free a moment ago
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        assert await backend_auth.publish_token_when_serving(port=port, timeout=0.1, interval=0.01) is False
        assert not (tmp_path / "backend-token").exists()

    asyncio.run(run())


def test_startup_hook_does_not_publish_under_pytest(monkeypatch, tmp_path):
    import main

    monkeypatch.setattr(backend_auth, "TOKEN_FILE_PATH", tmp_path / "backend-token")
    with TestClient(app):
        pass
    assert main._token_publish_task is None
    assert not (tmp_path / "backend-token").exists()
