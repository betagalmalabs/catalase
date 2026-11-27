"""Cancelling a Marketplace model install/pull.

Ollama has no dedicated cancel endpoint — the documented way to stop a pull
is to close the client connection, which the daemon detects and aborts.
This verifies that cancelling the generator's asyncio task actually closes
the underlying httpx stream/connection rather than leaving Ollama pulling
in the background after the UI has moved on — a real bug if it happened."""
from __future__ import annotations

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

import main
import ollama_client


@pytest.mark.asyncio
async def test_cancelling_pull_closes_the_underlying_stream(monkeypatch):
    closed = {"stream_exited": False}

    class _FakeStreamCtx:
        status_code = 200  # a real httpx response always has one; pull_model checks it

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            # This is what proves the connection is actually released:
            # __aexit__ must run during cancellation unwind, not be skipped.
            closed["stream_exited"] = True
            return False

        async def aiter_lines(self):
            yield '{"status": "pulling", "completed": 1, "total": 100}'
            # Simulate a long-running download: hangs until cancelled.
            await asyncio.sleep(3600)
            yield '{"status": "success"}'  # pragma: no cover - never reached

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, method, url, json=None):
            return _FakeStreamCtx()

    monkeypatch.setattr(ollama_client.httpx, "AsyncClient", lambda **k: _FakeClient())

    client = ollama_client.OllamaClient()
    gen = client.pull_model("gemma4:e2b")

    first = await gen.__anext__()
    assert first["status"] == "pulling"

    task = asyncio.ensure_future(gen.__anext__())
    await asyncio.sleep(0.05)  # let it reach the sleep(3600)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert closed["stream_exited"], (
        "cancelling the pull did not close the underlying stream — Ollama "
        "would keep downloading in the background after the UI cancelled"
    )


def test_marketplace_install_route_streams_real_progress_from_the_generator(monkeypatch):
    """The HTTP layer's contract: /marketplace/models/{id}/install streams
    exactly what ollama_client.pull_model yields, as newline-delimited JSON,
    for a real (non-hallucinated) catalog id.

    Note on scope: whether Starlette's StreamingResponse actually cancels
    this generator's task when a real network client disconnects mid-stream
    is a genuine, separate guarantee — but TestClient runs the ASGI app
    synchronously in a background thread and does not simulate a real
    client-initiated disconnect, so a test built on TestClient.stream() to
    prove that claim hangs forever waiting on the generator's next yield
    instead of failing (confirmed directly: the previous version of this
    test blocked indefinitely and had to be killed). The generator-level
    cancellation guarantee itself is what
    test_cancelling_pull_closes_the_underlying_stream above proves — that is
    the correct layer to test it at."""
    async def fake_pull_model(model):
        assert model == "gemma4:e2b"
        yield {"status": "pulling", "completed": 1, "total": 100}
        yield {"status": "success"}

    import ollama_setup

    async def fake_probe(base_url=None):
        return True, []

    # Installs are preflighted before streaming; pin the machine state so this
    # test exercises only the stream contract.
    monkeypatch.setattr(ollama_setup, "probe_ollama", fake_probe)
    monkeypatch.setattr(
        ollama_setup,
        "preflight_pull",
        lambda model, **kw: {"level": "ok", "can_override": False, "code": None, "message": ""},
    )
    client = TestClient(main.app)
    monkeypatch.setattr(main.ollama, "pull_model", fake_pull_model)

    resp = client.get("/marketplace/models/gemma4-e2b/install")
    assert resp.status_code == 200
    lines = [json.loads(line) for line in resp.text.strip().split("\n") if line]
    assert lines == [
        {"status": "pulling", "completed": 1, "total": 100},
        {"status": "success"},
    ]
