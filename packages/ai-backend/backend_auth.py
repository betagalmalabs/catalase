"""Shared-secret auth for every request to this backend.

Why this exists: the server binds 127.0.0.1, but loopback is not a trust
boundary against the user's own browser. Any web page can fetch() to
http://127.0.0.1:7432 (and CORS is wide open), and browsers do not apply
CORS to WebSockets at all -- so without this, any site the user visits
could open ws://127.0.0.1:7432/ and drive agent tools / undo writes, or
POST /system/inference-backend/interpreter to spawn an arbitrary binary.

The token is a per-run random secret. Electron generates it and passes it
in via CATALASE_BACKEND_TOKEN when it spawns the bundled backend; a
manually-started backend (dev mode) generates its own. Either way it is
also written to ~/.catalase/backend-token (user-private) so clients that
did not spawn this process -- dev-mode Electron, a reused backend, the VS
Code extension -- can read it. A web page cannot read that file.

Clients send it as the X-Catalase-Token header, or, for WebSockets from
runtimes that cannot set headers on the upgrade request (Node's global
WebSocket, used by the VS Code extension), as a "catalase-token.<token>"
subprotocol. Not as a query parameter: uvicorn's access log prints the
query string, and the token would end up in the log.
"""
from __future__ import annotations

import asyncio
import hmac
import ipaddress
import json
import logging
import os
import secrets
import sys
import time
from pathlib import Path

logger = logging.getLogger("catalase.ai-backend")

TOKEN_HEADER = b"x-catalase-token"
TOKEN_SUBPROTOCOL_PREFIX = "catalase-token."
TOKEN_FILE_PATH = Path.home() / ".catalase" / "backend-token"

# /health stays open: it is read-only, returns only a version string, and
# the desktop app's readiness probe and stale-port check use it before they
# know which token the running process holds.
EXEMPT_HTTP_PATHS = frozenset({"/health"})

BACKEND_TOKEN = os.environ.get("CATALASE_BACKEND_TOKEN") or secrets.token_hex(32)


def write_token_file() -> None:
    """Publishes the token for local clients. Called only once this process
    is known to be the one serving the port (publish_token_when_serving),
    never at import, so a test run can't clobber a real running backend's
    token file."""
    TOKEN_FILE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = TOKEN_FILE_PATH.with_suffix(".tmp")
    # Created owner-only from the start (no write-then-chmod window where
    # another local user could read it). On Windows the mode is ignored and
    # the file inherits the user profile's ACL, which is already private.
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(BACKEND_TOKEN)
    if os.name != "nt":
        os.chmod(tmp, 0o600)  # a leftover .tmp from a crash keeps its old mode through O_CREAT
    os.replace(tmp, TOKEN_FILE_PATH)


# An authenticated route in main.py that answers 204 only to a request that
# passed the token gate. A 204 therefore proves the server on the port both
# is a Catalase backend and holds THIS process's token; a 404 or anything
# else is some other service.
PROBE_PATH = "/auth/check"
PROBE_OK_STATUS = 204
DEFAULT_PORT = 7432
DEFAULT_HOST = "127.0.0.1"


async def _probe_status(host: str, port: int, budget: float = 7.0) -> int | None:
    """Status of an authenticated request to host:port carrying this
    process's token, or None if nothing accepts the connection yet. The whole
    probe is bounded by `budget` seconds: a listener that accepts the
    connection and never answers must not hold the caller past its deadline."""
    started = time.monotonic()

    def left() -> float:
        return max(0.05, budget - (time.monotonic() - started))

    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=min(2.0, left()))
    except (OSError, asyncio.TimeoutError):
        return None
    try:
        writer.write(
            (
                f"GET {PROBE_PATH} HTTP/1.1\r\nHost: {_host_header(host)}:{port}\r\n"
                f"X-Catalase-Token: {BACKEND_TOKEN}\r\nConnection: close\r\n\r\n"
            ).encode("latin-1")
        )
        await writer.drain()
        status_line = await asyncio.wait_for(reader.readline(), timeout=min(5.0, left()))
        parts = status_line.split()
        return int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else None
    except (OSError, asyncio.TimeoutError, ValueError):
        return None
    finally:
        writer.close()


async def publish_token_when_serving(
    host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, timeout: float = 60.0, interval: float = 0.1
) -> bool:
    """Writes the token file once the server on host:port is this process.

    Runs from a startup hook, so it covers both `python main.py` and the
    documented `uvicorn main:app` dev start (which never runs __main__).
    Startup hooks fire BEFORE uvicorn binds the port, so writing there
    directly would let a second instance that is about to fail with
    EADDRINUSE overwrite the token of the backend that is actually serving.
    Instead this waits for the port to answer and asks it to accept this
    process's token: a 204 means the server is us; a 401 means another
    backend owns the port, and its file is left alone; anything else is a
    different service (or not up yet) and is never trusted.

    The wait is bounded by a deadline (60 s by default, to cover a cold
    PyInstaller unpack), not by a count of probes, so a listener that hangs
    cannot stretch it. Probes start every `interval` seconds and back off to
    one per second after the first ten, so a foreign service is not hammered.
    Giving up is logged with the last thing seen: without the file, clients
    that adopt this backend get 401s.
    """
    deadline = time.monotonic() + timeout
    last_status: int | None = None
    probes = 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        status = await _probe_status(host, port, budget=min(7.0, remaining))
        if status == 401:
            logger.warning("[auth] port %s is held by a backend with a different token; token file left alone", port)
            return False
        if status == PROBE_OK_STATUS:
            write_token_file()
            return True
        if status is not None:
            last_status = status
        probes += 1
        await asyncio.sleep(max(0.0, min(interval if probes < 10 else 1.0, deadline - time.monotonic())))
    if last_status is None:
        seen = "nothing answered on the port"
    else:
        seen = f"another service on the port answered HTTP {last_status} (it is not this backend)"
    logger.warning(
        "[auth] gave up after %.0f s: %s, so the token file was not written. "
        "Clients that read ~/.catalase/backend-token will get 401. "
        "If this backend was started on another port, set CATALASE_BACKEND_PORT or pass --port.",
        timeout,
        seen,
    )
    return False


def _host_header(host: str) -> str:
    return f"[{host}]" if ":" in host else host


def _option_from_argv(argv: list[str], name: str, short: str | None = None) -> str | None:
    """Value of `--name value`, `--name=value`, or the short form
    (`-p value`, `-p=value`, `-pvalue`), or None."""
    for index, arg in enumerate(argv):
        if arg == name or (short and arg == short):
            if index + 1 < len(argv):
                return argv[index + 1]
            continue
        if arg.startswith(name + "="):
            return arg.split("=", 1)[1]
        if short and arg.startswith(short) and not arg.startswith("--"):
            return arg[len(short):].lstrip("=")
    return None


def _port_from_argv(argv: list[str]) -> int | None:
    """`--port N` or `--port=N` from the command line, as in
    `uvicorn main:app --port 8000` or `-p 8000`."""
    value = _option_from_argv(argv, "--port", "-p")
    if value is None:
        return None
    try:
        return int(value)
    except ValueError:
        return None


def configured_port(argv: list[str] | None = None) -> int:
    """The port this backend serves on: CATALASE_BACKEND_PORT if set, else
    `--port`/`-p` from the command line (a dev `uvicorn main:app --port X`
    start), else UVICORN_PORT (uvicorn's own variable), else 7432. main.py
    binds the same value, so the token probe and the server cannot disagree.
    Only TCP starts are understood: `--uds` has no port to probe."""
    env = os.environ.get("CATALASE_BACKEND_PORT")
    if env:
        try:
            return int(env)
        except ValueError:
            pass
    from_argv = _port_from_argv(sys.argv[1:] if argv is None else argv)
    if from_argv is not None:
        return from_argv
    try:
        return int(os.environ.get("UVICORN_PORT", ""))
    except ValueError:
        return DEFAULT_PORT


def configured_host(argv: list[str] | None = None) -> str:
    """The address to serve on and probe: `--host` from the command line (a
    dev `uvicorn main:app --host ::1` start), else UVICORN_HOST, else
    127.0.0.1. A wildcard bind address cannot be connected to, so it maps to
    loopback of the same family; that also means main.py never binds a
    wildcard address, whatever it is asked for."""
    value = _option_from_argv(sys.argv[1:] if argv is None else argv, "--host") or os.environ.get("UVICORN_HOST")
    if not value:
        return DEFAULT_HOST
    if value == "0.0.0.0":
        return DEFAULT_HOST
    if value in ("::", "[::]"):
        return "::1"
    return value.strip("[]")


def is_loopback_host(host: str) -> bool:
    """True for localhost and loopback addresses (127.0.0.0/8, ::1)."""
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def _auth_disabled() -> bool:
    # For the pytest suite only (tests/conftest.py). Honored only when pytest
    # is actually loaded, so a stray CATALASE_BACKEND_AUTH_DISABLED left in a
    # user's environment can't switch auth off in a real backend.
    return os.environ.get("CATALASE_BACKEND_AUTH_DISABLED") == "1" and "pytest" in sys.modules


def _subprotocol_token(scope: dict) -> str | None:
    for protocol in scope.get("subprotocols", []):
        if protocol.startswith(TOKEN_SUBPROTOCOL_PREFIX):
            return protocol[len(TOKEN_SUBPROTOCOL_PREFIX) :]
    return None


def _presented_token(scope: dict) -> str | None:
    for name, value in scope.get("headers", []):
        if name == TOKEN_HEADER:
            return value.decode("latin-1")
    if scope["type"] == "websocket":
        return _subprotocol_token(scope)
    return None


def is_authorized(scope: dict) -> bool:
    if _auth_disabled():
        return True
    presented = _presented_token(scope)
    if presented is None:
        return False
    # Bytes, not str: compare_digest raises TypeError on a str holding
    # non-ASCII characters, and a header can carry any byte (decoded latin-1).
    return hmac.compare_digest(presented.encode("utf-8"), BACKEND_TOKEN.encode("utf-8"))


class BackendTokenMiddleware:
    """Pure ASGI (not BaseHTTPMiddleware) so streaming responses -- the
    ndjson install/pull endpoints -- pass through untouched. Must be added
    BEFORE CORSMiddleware so CORS ends up outermost: preflights still get
    answered and a 401 still carries CORS headers the renderer can read."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http":
            if scope["method"] != "OPTIONS" and scope["path"] not in EXEMPT_HTTP_PATHS and not is_authorized(scope):
                body = json.dumps(
                    {
                        "ok": False,
                        "error": {
                            "code": "UNAUTHORIZED",
                            "message": "Missing or invalid backend token.",
                            "hint": "Restart Catalase. Local clients read the token from ~/.catalase/backend-token.",
                        },
                    }
                ).encode()
                await send(
                    {
                        "type": "http.response.start",
                        "status": 401,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        elif scope["type"] == "websocket":
            if not is_authorized(scope):
                await receive()  # the websocket.connect event; closing before accept answers the upgrade with 403
                await send({"type": "websocket.close", "code": 1008})
                return
            subprotocol_token = _subprotocol_token(scope)
            if subprotocol_token is not None:
                # A client that offers a subprotocol requires the server to
                # pick one, or it drops the connection. The app's endpoint
                # accepts without one, so select the token protocol here.
                send = _accept_with_subprotocol(send, TOKEN_SUBPROTOCOL_PREFIX + subprotocol_token)
        await self.app(scope, receive, send)


def _accept_with_subprotocol(send, subprotocol: str):
    async def wrapped(message: dict) -> None:
        if message["type"] == "websocket.accept" and not message.get("subprotocol"):
            message = {**message, "subprotocol": subprotocol}
        await send(message)

    return wrapped
