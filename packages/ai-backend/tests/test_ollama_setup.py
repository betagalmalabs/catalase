"""First-run / health handling for the local Ollama daemon (ollama_setup.py),
the guarded pull route, and the pull stall/error reporting in ollama_client.py.

Covers the four failure modes users hit on a fresh machine:
  not installed, installed-but-stopped, running-with-no-models, and a model
  too big for the hardware (disk or RAM) -- each must produce an explicit,
  actionable result rather than a silent empty list or a hang."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import main
import ollama_client
import ollama_setup
from system_profile import HardwareProfile


def _profile(total=16.0, available=12.0):
    return HardwareProfile(
        total_ram_gb=total, available_ram_gb=available, gpu_name=None,
        total_vram_gb=None, available_vram_gb=None, is_ssd=True,
    )


def _patch_probe(monkeypatch, reachable, models=()):
    """Pin Ollama's reachability under both names it is bound to:
    `ollama_setup` imports `probe_ollama` by value, while `local_inference`
    (which `/ollama/pull` consults to pick a backend) calls it through
    `ollama_client`. Patching only the first leaves the pull route deciding
    from the real daemon's state."""
    async def fake_probe(base_url=ollama_client.OLLAMA_BASE_URL):
        return reachable, list(models)

    monkeypatch.setattr(ollama_setup, "probe_ollama", fake_probe)
    monkeypatch.setattr(ollama_client, "probe_ollama", fake_probe)


# ---------------------------------------------------------------- status

def test_status_not_installed(monkeypatch):
    _patch_probe(monkeypatch, False)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    status = asyncio.run(ollama_setup.get_status())
    assert status["state"] == "not_installed"
    assert status["installed"] is False and status["running"] is False
    assert "ollama.com/download" in status["message"]


def test_status_installed_but_not_running(monkeypatch):
    _patch_probe(monkeypatch, False)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: "/usr/bin/ollama")
    status = asyncio.run(ollama_setup.get_status())
    assert status["state"] == "not_running"
    assert status["installed"] is True


def test_status_running_without_models(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    status = asyncio.run(ollama_setup.get_status())
    # Reachable means installed, even if the binary is not on PATH (GUI install).
    assert status["state"] == "no_models" and status["installed"] is True
    assert status["model_count"] == 0


def test_status_ready_lists_models(monkeypatch):
    _patch_probe(monkeypatch, True, [{"name": "qwen2.5-coder:1.5b"}, {"model": "llama3:8b"}])
    status = asyncio.run(ollama_setup.get_status())
    assert status["state"] == "ready"
    assert status["models"] == ["qwen2.5-coder:1.5b", "llama3:8b"]


def test_status_route_never_errors_when_ollama_is_down(monkeypatch):
    _patch_probe(monkeypatch, False)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    resp = TestClient(main.app).get("/ollama/status")
    assert resp.status_code == 200
    assert resp.json()["state"] == "not_installed"
    assert "recommended" not in resp.json()


def test_status_route_recommends_a_model_when_empty(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    monkeypatch.setattr("system_profile.detect_hardware", lambda: _profile(total=16, available=12))
    body = TestClient(main.app).get("/ollama/status").json()
    assert body["state"] == "no_models"
    assert body["recommended"]["ollama_tag"]
    assert body["recommended"]["fits"] is True


# -------------------------------------------------------- recommendation

def test_recommendation_never_exceeds_free_memory():
    low = ollama_setup.recommend_model(_profile(total=4, available=3))
    assert low["min_ram_gb"] <= 3
    big = ollama_setup.recommend_model(_profile(total=64, available=48))
    assert big["min_ram_gb"] <= 48


def test_recommendation_falls_back_to_smallest_when_nothing_fits():
    rec = ollama_setup.recommend_model(_profile(total=0.5, available=0.4))
    assert rec["fits"] is False
    from marketplace import CATALOG

    assert rec["size_gb"] == min(m.size_gb for m in CATALOG)


# ------------------------------------------------------------- preflight

def test_preflight_blocks_when_disk_too_small(monkeypatch):
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 2.0)
    v = ollama_setup.preflight_pull("big:70b", size_gb=40.0, min_ram_gb=8, profile=_profile(64, 48))
    assert v["level"] == "block" and v["code"] == "insufficient_disk"
    assert v["can_override"] is False
    assert "GB" in v["message"]


def test_preflight_blocks_when_total_ram_below_minimum_but_allows_override(monkeypatch):
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    v = ollama_setup.preflight_pull("big:70b", size_gb=40.0, min_ram_gb=40, profile=_profile(8, 6))
    assert v["level"] == "block" and v["code"] == "insufficient_ram"
    assert v["can_override"] is True


def test_preflight_warns_when_only_free_ram_is_short(monkeypatch):
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    v = ollama_setup.preflight_pull("mid:7b", size_gb=4.7, min_ram_gb=8, profile=_profile(16, 5))
    assert v["level"] == "warn" and v["code"] == "low_free_ram"


def test_preflight_ok(monkeypatch):
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    v = ollama_setup.preflight_pull("qwen2.5-coder:1.5b", profile=_profile(16, 12))
    assert v["level"] == "ok"


def test_preflight_unknown_size_does_not_block(monkeypatch):
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 0.1)
    v = ollama_setup.preflight_pull("someone/unlisted:latest", profile=_profile(4, 2))
    assert v["level"] == "ok"  # no size known: cannot honestly predict, so do not refuse


# ---------------------------------------------------------- friendly text

@pytest.mark.parametrize(
    "raw,code",
    [
        ("model requires more system memory (12.0 GiB) than is available (6.1 GiB)", "insufficient_ram"),
        ("write /root/.ollama: no space left on device", "insufficient_disk"),
        ("pull model manifest: file does not exist", "model_not_found"),
        ("model 'foo' not found", "model_not_found"),
        ("dial tcp 127.0.0.1:11434: connection refused", "ollama_not_running"),
        ("context deadline exceeded", "timeout"),
        ("something odd", "ollama_error"),
    ],
)
def test_friendly_error_classification(raw, code):
    assert ollama_setup.friendly_error(raw, "m:1b")[0] == code


# -------------------------------------------------------- guarded pull route

def _ndjson(resp):
    return [json.loads(line) for line in resp.text.splitlines() if line.strip()]


def test_pull_route_reports_not_installed_instead_of_streaming_nothing(monkeypatch):
    _patch_probe(monkeypatch, False)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    events = _ndjson(TestClient(main.app).get("/ollama/pull?model=qwen2.5-coder:1.5b"))
    assert events[0]["status"] == "error" and events[0]["code"] == "ollama_not_installed"
    assert events[0]["download_url"].startswith("https://ollama.com")


def test_pull_route_refuses_doomed_pull_with_reason(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 1.0)
    pulled = []

    async def fake_pull(self, model):
        pulled.append(model)
        yield {"status": "success"}

    monkeypatch.setattr(main.ollama.__class__, "pull_model", fake_pull)
    events = _ndjson(TestClient(main.app).get("/ollama/pull?model=qwen2.5-coder:7b"))
    assert events == [events[0]] and events[0]["code"] == "insufficient_disk"
    assert pulled == []  # never started the download


def test_pull_route_force_overrides_ram_block_but_not_disk(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr("system_profile.detect_hardware", lambda: _profile(total=4, available=3))

    async def fake_pull(self, model):
        yield {"status": "success"}

    monkeypatch.setattr(main.ollama.__class__, "pull_model", fake_pull)
    client = TestClient(main.app)
    blocked = _ndjson(client.get("/ollama/pull?model=qwen2.5-coder:7b"))
    assert blocked[0]["code"] == "insufficient_ram" and blocked[0]["can_override"] is True
    forced = _ndjson(client.get("/ollama/pull?model=qwen2.5-coder:7b&force=true"))
    assert forced[-1]["status"] == "success"

    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 0.2)
    still_blocked = _ndjson(client.get("/ollama/pull?model=qwen2.5-coder:7b&force=true"))
    assert still_blocked[0]["code"] == "insufficient_disk"


def test_pull_route_streams_warning_then_progress(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr("system_profile.detect_hardware", lambda: _profile(total=16, available=4))

    async def fake_pull(self, model):
        yield {"status": "success"}

    monkeypatch.setattr(main.ollama.__class__, "pull_model", fake_pull)
    events = _ndjson(TestClient(main.app).get("/ollama/pull?model=qwen2.5-coder:7b"))
    assert events[0]["status"] == "warning" and events[0]["code"] == "low_free_ram"
    assert events[-1]["status"] == "success"


def test_start_route_when_not_installed(monkeypatch):
    _patch_probe(monkeypatch, False)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    body = TestClient(main.app).post("/ollama/start").json()
    assert body["started"] is False and "not installed" in body["error"].lower()


# ------------------------------------------------ pull stall / error events

class _FakeResponse:
    def __init__(self, lines, status_code=200, delay=0.0, hang_after=None):
        self._lines, self.status_code, self._delay, self._hang_after = lines, status_code, delay, hang_after

    async def aread(self):
        return "\n".join(self._lines).encode()

    async def aiter_lines(self):
        for i, line in enumerate(self._lines):
            if self._hang_after is not None and i >= self._hang_after:
                await asyncio.sleep(3600)
            yield line

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


def _client_with(monkeypatch, response=None, raises=None):
    class FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        def stream(self, *a, **k):
            if raises:
                raise raises
            return response

    monkeypatch.setattr(ollama_client.httpx, "AsyncClient", FakeClient)


def _collect(model="m:1b"):
    async def run():
        return [e async for e in ollama_client.OllamaClient().pull_model(model)]

    return asyncio.run(run())


def test_pull_stall_is_reported_not_hung(monkeypatch):
    monkeypatch.setattr(ollama_client, "PULL_STALL_SECONDS", 0.2)
    line = json.dumps({"status": "pulling abc", "total": 100, "completed": 1})
    _client_with(monkeypatch, _FakeResponse([line, line], hang_after=1))
    events = _collect()
    assert events[0]["completed"] == 1
    assert events[-1]["status"] == "error" and events[-1]["code"] == "stalled"
    assert "No download progress" in events[-1]["error"]


def test_pull_stream_error_event_is_translated(monkeypatch):
    line = json.dumps({"error": "write blob: no space left on device"})
    _client_with(monkeypatch, _FakeResponse([line]))
    events = _collect()
    assert events[-1]["code"] == "insufficient_disk"
    assert "disk" in events[-1]["error"].lower()


def test_pull_http_error_status_is_reported(monkeypatch):
    _client_with(monkeypatch, _FakeResponse(['{"error":"pull model manifest: file does not exist"}'], status_code=500))
    events = _collect("nope:1b")
    assert events == [events[0]] and events[0]["code"] == "model_not_found"


def test_pull_connection_dropped_mid_download(monkeypatch):
    _client_with(monkeypatch, raises=ollama_client.httpx.RemoteProtocolError("peer closed"))
    events = _collect()
    assert events[-1]["code"] == "connection_lost"


def test_pull_unreachable_distinguishes_not_installed(monkeypatch):
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    _client_with(monkeypatch, raises=ollama_client.httpx.ConnectError("refused"))
    events = _collect()
    assert events[0]["code"] == "ollama_not_running"
    assert "not installed" in events[0]["error"]


# ------------------------------------------------------------- chat path

def test_chat_reports_memory_error_not_pull_advice(monkeypatch):
    import airllm_scheduler

    line = json.dumps({"error": "model requires more system memory (12.0 GiB) than is available (6.1 GiB)"})
    _client_with(monkeypatch, _FakeResponse([line]))
    monkeypatch.setattr(airllm_scheduler, "get_scheduler", lambda: SimpleNamespace(
        budgeted_options=lambda o: o or {},
        run=lambda fn: fn(),
    ))
    monkeypatch.setattr(ollama_client, "get_scheduler", airllm_scheduler.get_scheduler)

    async def run():
        return [t async for t in ollama_client.OllamaClient().stream_chat(model="big:70b", message="hi")]

    out = "".join(asyncio.run(run()))
    assert "too large" in out and "ollama pull" not in out


def test_chat_unreachable_says_install_when_missing(monkeypatch):

    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    _client_with(monkeypatch, raises=ollama_client.httpx.ConnectError("refused"))
    monkeypatch.setattr(ollama_client, "get_scheduler", lambda: SimpleNamespace(
        budgeted_options=lambda o: o or {}, run=lambda fn: fn()))

    async def run():
        return [t async for t in ollama_client.OllamaClient().stream_chat(model="m:1b", message="hi")]

    out = "".join(asyncio.run(run()))
    assert "not installed" in out and "ollama.com/download" in out


# --------------------------------------------- Marketplace: RAM block is final

def _biggest_catalog_model():
    from marketplace import CATALOG

    return max(CATALOG, key=lambda m: m.min_ram_gb)


def test_marketplace_install_blocked_when_ram_too_small_and_force_is_ignored(monkeypatch):
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr("system_profile.detect_hardware", lambda: _profile(total=4, available=3))
    pulled = []

    async def fake_pull(self, model):
        pulled.append(model)
        yield {"status": "success"}

    monkeypatch.setattr(main.ollama.__class__, "pull_model", fake_pull)
    big = _biggest_catalog_model()
    client = TestClient(main.app)
    for suffix in ("", "?force=true"):
        events = _ndjson(client.get(f"/marketplace/models/{big.id}/install{suffix}"))
        assert events == [events[0]]
        assert events[0]["code"] == "insufficient_ram"
        assert events[0]["can_override"] is False  # the Marketplace never offers an override
    assert pulled == []


def test_generic_pull_route_still_offers_the_ram_override(monkeypatch):
    """Only the Marketplace is final; the first-run wizard's route keeps its
    explicit 'Install anyway' escape hatch."""
    _patch_probe(monkeypatch, True, [])
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr("system_profile.detect_hardware", lambda: _profile(total=4, available=3))
    big = _biggest_catalog_model()
    events = _ndjson(TestClient(main.app).get(f"/ollama/pull?model={big.ollama_tag}"))
    assert events[0]["code"] == "insufficient_ram" and events[0]["can_override"] is True


def test_marketplace_listing_flags_the_same_models_the_install_route_blocks(monkeypatch):
    """The UI disables Install on fit == not_recommended, so that verdict must
    coincide with the backend's RAM block."""
    from marketplace import CATALOG
    from system_profile import FIT_NOT_RECOMMENDED, classify_fit

    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)  # isolate the RAM rule from this machine's disk
    profile = _profile(total=4, available=3)
    for m in CATALOG:
        fit = classify_fit(
            profile, min_ram_gb=m.min_ram_gb, recommended_ram_gb=m.recommended_ram_gb,
            min_vram_gb=m.min_vram_gb, recommended_vram_gb=m.recommended_vram_gb,
        )
        blocked = ollama_setup.preflight_pull(m.ollama_tag, profile=profile)["code"] == "insufficient_ram"
        assert (fit == FIT_NOT_RECOMMENDED) == blocked, m.id
