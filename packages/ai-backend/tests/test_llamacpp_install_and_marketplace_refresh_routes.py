"""Tests for the two new routes added this session:
- POST /system/inference-backend/install (one-click "pip install
  llama-cpp-python", streamed ndjson, mirrors /claude-code-cli/install's
  contract).
- POST /marketplace/refresh (on-demand dynamic-catalog refresh).

Real subprocess/network calls where practical, matching this codebase's
established no-mocking-the-thing-being-tested convention
(test_llamacpp_external.py's own docstring) -- monkeypatching is used only
to substitute the real (slow, environment-dependent) pip-install/HTTP-fetch
with a fast, deterministic fake specifically for the ROUTE-CONTRACT tests
below, while test_model_discovery.py separately covers the real
HuggingFace call and test_llamacpp_external.py covers check_interpreter()
against real interpreters.
"""
from __future__ import annotations

import json

from fastapi.testclient import TestClient

import main


def test_install_endpoint_requires_interpreter_path():
    client = TestClient(main.app)
    resp = client.post("/system/inference-backend/install", json={})
    assert resp.status_code == 400
    events = [json.loads(line) for line in resp.text.strip().split("\n") if line.strip()]
    assert events[0]["status"] == "error"
    assert "interpreter_path is required" in events[0]["error"]


def test_install_endpoint_streams_progress_and_verifies_on_success(monkeypatch):
    async def fake_install(interpreter_path, *, timeout=600.0):
        assert interpreter_path == "/fake/python"
        yield {"status": "progress", "line": "Collecting llama-cpp-python"}
        yield {"status": "progress", "line": "Successfully installed llama-cpp-python-0.3.0"}
        yield {"status": "done"}

    async def fake_check_interpreter(interpreter_path):
        return True, None

    saved = {}

    def fake_set_external_interpreter(interpreter_path):
        saved["path"] = interpreter_path

    monkeypatch.setattr("llamacpp_external.install_llama_cpp_python", fake_install)
    monkeypatch.setattr("llamacpp_external.check_interpreter", fake_check_interpreter)
    monkeypatch.setattr("llamacpp_client.set_external_interpreter", fake_set_external_interpreter)

    client = TestClient(main.app)
    resp = client.post("/system/inference-backend/install", json={"interpreter_path": "/fake/python"})
    assert resp.status_code == 200
    events = [json.loads(line) for line in resp.text.strip().split("\n") if line.strip()]

    statuses = [e["status"] for e in events]
    assert "progress" in statuses
    assert "done" in statuses
    # The chained verify-and-save step (main.py's install_llama_cpp route
    # handler) must run automatically after a successful install -- this is
    # the "zero extra round trips" contract from the plan.
    assert events[-1] == {"status": "verified", "ok": True}
    assert saved["path"] == "/fake/python"


def test_install_endpoint_reports_verify_failure_without_saving(monkeypatch):
    async def fake_install(interpreter_path, *, timeout=600.0):
        yield {"status": "done"}

    async def fake_check_interpreter(interpreter_path):
        return False, "llama_cpp not importable in this interpreter: No module named 'llama_cpp'"

    save_calls = []
    monkeypatch.setattr("llamacpp_external.install_llama_cpp_python", fake_install)
    monkeypatch.setattr("llamacpp_external.check_interpreter", fake_check_interpreter)
    monkeypatch.setattr("llamacpp_client.set_external_interpreter", lambda p: save_calls.append(p))

    client = TestClient(main.app)
    resp = client.post("/system/inference-backend/install", json={"interpreter_path": "/fake/python"})
    events = [json.loads(line) for line in resp.text.strip().split("\n") if line.strip()]
    assert events[-1]["status"] == "verified"
    assert events[-1]["ok"] is False
    # A failed post-install verification must NOT silently save the
    # interpreter as configured -- that would leave Settings claiming
    # "configured and working" for an interpreter that demonstrably isn't.
    assert save_calls == []


def test_install_endpoint_propagates_pip_failure(monkeypatch):
    async def fake_install(interpreter_path, *, timeout=600.0):
        yield {"status": "progress", "line": "ERROR: Could not build wheels for llama-cpp-python"}
        yield {"status": "error", "error": "pip install exited with code 1."}

    monkeypatch.setattr("llamacpp_external.install_llama_cpp_python", fake_install)

    client = TestClient(main.app)
    resp = client.post("/system/inference-backend/install", json={"interpreter_path": "/fake/python"})
    events = [json.loads(line) for line in resp.text.strip().split("\n") if line.strip()]
    assert events[-1]["status"] == "error"
    # No 'verified' event should follow an install-time failure -- the
    # chain only fires on the 'done' terminal event, not 'error'.
    assert not any(e["status"] == "verified" for e in events)


def test_marketplace_refresh_endpoint_calls_discovery_and_returns_count(monkeypatch):
    async def fake_refresh_catalog(curated):
        return [object(), object(), object()]  # 3 fake discovered entries

    monkeypatch.setattr("model_discovery.refresh_catalog", fake_refresh_catalog)

    client = TestClient(main.app)
    resp = client.post("/marketplace/refresh")
    assert resp.status_code == 200
    body = resp.json()
    assert body == {"ok": True, "discovered_count": 3}


def test_marketplace_models_route_includes_new_fields_and_recommended_quantization():
    client = TestClient(main.app)
    resp = client.get("/marketplace/models")
    assert resp.status_code == 200
    body = resp.json()
    assert "recommended_quantization" in body
    assert isinstance(body["recommended_quantization"], str) and body["recommended_quantization"]
    assert len(body["models"]) > 0
    for model in body["models"]:
        assert "source" in model
        assert "verified" in model
        assert "recommended_quant_match" in model
