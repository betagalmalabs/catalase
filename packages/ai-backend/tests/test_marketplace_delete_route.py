"""Tests for DELETE /marketplace/models/installed -- the new Marketplace
"Delete installed model" feature. Deletes by raw Ollama tag (not the
Marketplace catalog id), since an uncataloged/discovered install has no
catalog id to look up but always has a real Ollama tag.

Monkeypatches OllamaClient.delete_model to avoid mutating a real local
Ollama install during route-contract tests; ollama_client.py's own
docstring/comment for delete_model documents the real DELETE /api/delete
call it makes, which is exercised for real only by hand (destructive).
"""
from __future__ import annotations

from fastapi.testclient import TestClient

import main


def test_delete_route_requires_ollama_tag():
    client = TestClient(main.app)
    resp = client.delete("/marketplace/models/installed")
    assert resp.status_code == 422  # FastAPI's own required-query-param error


def test_delete_route_returns_200_on_success(monkeypatch):
    async def fake_delete(self, model):
        assert model == "qwen2.5-coder:1.5b"
        return {"status": "deleted"}

    monkeypatch.setattr(main.ollama.__class__, "delete_model", fake_delete)
    client = TestClient(main.app)
    resp = client.delete("/marketplace/models/installed?ollama_tag=qwen2.5-coder:1.5b")
    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}


def test_delete_route_returns_502_when_ollama_reports_error(monkeypatch):
    async def fake_delete(self, model):
        return {"status": "error", "error": "'nope:latest' is not installed."}

    monkeypatch.setattr(main.ollama.__class__, "delete_model", fake_delete)
    client = TestClient(main.app)
    resp = client.delete("/marketplace/models/installed?ollama_tag=nope:latest")
    assert resp.status_code == 502
    assert "not installed" in resp.json()["detail"]
