"""Live per-provider model discovery (provider_discovery.py + the
/providers/models route + the groq/xai branches of litellm_adapter.test_key).

All provider HTTP is stood in for — the honest boundary here is the same one
test_e2e02 draws: everything above the outbound HTTPS call (route shape,
response parsing, error degradation, provider routing) is real; only the
actual request to the vendor is synthetic, because a CI machine can't hold a
real Groq/xAI/Zhipu key."""
from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient

import litellm_adapter
import main
import provider_discovery


@pytest.fixture
def client():
    return TestClient(main.app)


# --- base-url mapping --------------------------------------------------------

def test_provider_base_maps_each_supported_provider(monkeypatch):
    # The machine may legitimately carry ZHIPU_API_BASE (it redirects the
    # pay-as-you-go host); the mapping test needs the default, not it.
    monkeypatch.delenv("ZHIPU_API_BASE", raising=False)
    assert provider_discovery._provider_base("zhipu_coding_plan") == litellm_adapter.ZHIPU_CODING_API_BASE
    # Same default host chat uses: litellm_adapter's _zhipu_api_base serves
    # the coding endpoint unless ZHIPU_API_BASE overrides it (a discovered
    # list must match the host a chat request to the same provider calls).
    assert provider_discovery._provider_base("zhipu") == litellm_adapter._zhipu_api_base()
    assert provider_discovery._provider_base("groq").endswith("/openai/v1")
    assert provider_discovery._provider_base("xai").endswith("/v1")


def test_provider_base_unknown_provider_raises():
    with pytest.raises(ValueError, match="Unknown provider"):
        provider_discovery._provider_base("anthropic")


def test_zhipu_payg_base_honors_env_override(monkeypatch):
    monkeypatch.setenv("ZHIPU_API_BASE", "https://mirror.example/v4")
    assert provider_discovery._provider_base("zhipu") == "https://mirror.example/v4"


# --- response parsing --------------------------------------------------------

class _FakeResponse:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


class _FakeClient:
    def __init__(self, payload, seen_headers):
        self._payload = payload
        _FakeClient.last_headers = seen_headers

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def get(self, url, headers=None):
        _FakeClient.last_url = url
        _FakeClient.last_headers = headers or {}
        return _FakeResponse(self._payload)


@pytest.mark.asyncio
async def test_discovery_parses_openai_shape_and_dedupes(monkeypatch):
    payload = {"data": [{"id": "glm-5.3"}, {"id": "glm-4.5"}, {"id": "glm-5.3"}, {"id": None}, "junk"]}
    monkeypatch.setattr(provider_discovery.httpx, "AsyncClient", lambda timeout: _FakeClient(payload, {}))
    models = await provider_discovery.discover_provider_models(provider_id="zhipu_coding_plan", api_key="k")
    assert models == ["glm-5.3", "glm-4.5"]
    assert _FakeClient.last_url.endswith("/models")
    assert _FakeClient.last_headers["Authorization"] == "Bearer k"


@pytest.mark.asyncio
async def test_discovery_unexpected_shape_returns_empty_list(monkeypatch):
    monkeypatch.setattr(provider_discovery.httpx, "AsyncClient", lambda timeout: _FakeClient({"models": ["x"]}, {}))
    assert await provider_discovery.discover_provider_models(provider_id="groq", api_key="k") == []


@pytest.mark.asyncio
async def test_discovery_http_error_propagates(monkeypatch):
    class _FailingClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url, headers=None):
            resp = httpx.Response(401, request=httpx.Request("GET", url))
            resp.raise_for_status()

    monkeypatch.setattr(provider_discovery.httpx, "AsyncClient", lambda timeout: _FailingClient())
    with pytest.raises(httpx.HTTPStatusError):
        await provider_discovery.discover_provider_models(provider_id="xai", api_key="bad")


# --- /providers/models route -------------------------------------------------

def test_route_requires_provider_and_key(client):
    assert client.post("/providers/models", json={"provider": "groq"}).status_code == 400
    assert client.post("/providers/models", json={"key": "k"}).status_code == 400


def test_route_unknown_provider_is_bad_request(client):
    resp = client.post("/providers/models", json={"provider": "not-a-provider", "key": "k"})
    assert resp.status_code == 400


def test_route_success_returns_models(client, monkeypatch):
    async def fake_discovery(**_):
        return ["grok-5", "grok-4"]

    monkeypatch.setattr(main, "discover_provider_models", fake_discovery)
    resp = client.post("/providers/models", json={"provider": "xai", "key": "k"})
    assert resp.status_code == 200
    assert resp.json() == {"models": ["grok-5", "grok-4"]}


def test_route_provider_failure_degrades_not_raises(client, monkeypatch):
    """A dead/unreachable provider must degrade to an empty list with the
    classified error attached — the renderer keeps its fallback rows whenever
    discovery returns nothing, so this path must never 500."""
    async def failing(**_):
        raise httpx.ConnectError("no route to host")

    monkeypatch.setattr(main, "discover_provider_models", failing)
    resp = client.post("/providers/models", json={"provider": "groq", "key": "k"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["models"] == []
    assert body["error"]


# --- litellm_adapter wiring ---------------------------------------------------

def test_provider_prefixes_route_groq_and_xai():
    assert litellm_adapter.provider_for_model("groq/llama-3.3-70b-versatile") == "groq"
    assert litellm_adapter.provider_for_model("xai/grok-4") == "xai"
    # existing routings untouched
    assert litellm_adapter.provider_for_model("zhipu/glm-5") == "zhipu"
    assert litellm_adapter.provider_for_model("anthropic/claude-sonnet-5") == "anthropic"


@pytest.mark.asyncio
async def test_test_key_groq_verifies_via_discovery(monkeypatch):
    async def fake_discovery(*, provider_id, api_key):
        assert provider_id == "groq"
        assert api_key == "gsk_test"
        return ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"]

    monkeypatch.setattr(provider_discovery, "discover_provider_models", fake_discovery)
    assert await litellm_adapter.test_key(provider="groq", api_key="gsk_test") == "llama-3.3-70b-versatile"


@pytest.mark.asyncio
async def test_test_key_xai_empty_list_is_an_error_not_success(monkeypatch):
    async def fake_discovery(**_):
        return []

    monkeypatch.setattr(provider_discovery, "discover_provider_models", fake_discovery)
    with pytest.raises(PermissionError, match="no models"):
        await litellm_adapter.test_key(provider="xai", api_key="k")
