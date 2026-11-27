"""Direct model download (no Ollama): registry pull, routing, status.

The real registry is never contacted -- httpx.MockTransport plays it.
"""
import hashlib
import json

import httpx
import pytest
from fastapi.testclient import TestClient

import llamacpp_client
import local_inference
import ollama_blobs
import ollama_registry
import ollama_setup

GGUF = b"GGUF" + b"\x03\x00\x00\x00" + b"x" * 5000
HEX = hashlib.sha256(GGUF).hexdigest()
MANIFEST = {"layers": [
    {"mediaType": "application/vnd.ollama.image.model", "digest": f"sha256:{HEX}", "size": len(GGUF)},
    {"mediaType": "application/vnd.ollama.image.template", "digest": "sha256:" + "a" * 64, "size": 5},
]}


def make_client(blob=GGUF, manifest_status=200, blob_status=200, record=None):
    def handler(request: httpx.Request) -> httpx.Response:
        if record is not None:
            record.append(request)
        path = request.url.path
        if "/manifests/" in path:
            return httpx.Response(manifest_status, json=MANIFEST)
        if "/blobs/" in path:
            if blob_status != 200:
                return httpx.Response(blob_status)
            rng = request.headers.get("range")
            if rng:
                start = int(rng.split("=")[1].rstrip("-"))
                return httpx.Response(206, content=blob[start:])
            return httpx.Response(200, content=blob)
        return httpx.Response(404)
    return httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True)


async def run(tag, root, client):
    return [e async for e in ollama_registry.pull(tag, models_dir=root, client=client)]


def test_parse_tag():
    assert ollama_registry.parse_tag("qwen2.5-coder:1.5b") == ("library", "qwen2.5-coder", "1.5b")
    assert ollama_registry.parse_tag("llama3") == ("library", "llama3", "latest")
    assert ollama_registry.parse_tag("someone/model:q4") == ("someone", "model", "q4")
    assert ollama_registry.parse_tag("hf.co/user/repo:Q4") is None
    assert ollama_registry.parse_tag("../etc:passwd") is None
    assert ollama_registry.parse_tag("a/b/c:d") is None


@pytest.mark.asyncio
async def test_pull_downloads_verifies_and_is_discoverable(tmp_path, monkeypatch):
    events = await run("qwen2.5-coder:1.5b", tmp_path, make_client())
    assert events[0]["status"] == "pulling manifest"
    assert events[-1] == {"status": "success"}
    assert any(e.get("total") == len(GGUF) and e.get("completed") == len(GGUF) for e in events)
    assert (tmp_path / "blobs" / f"sha256-{HEX}").read_bytes() == GGUF
    assert not list((tmp_path / "blobs").glob("*.partial"))
    # llama.cpp discovers it through the normal Ollama-layout reader.
    monkeypatch.setattr(ollama_blobs, "models_dirs", lambda: [tmp_path])
    assert [m.tag for m in ollama_blobs.list_blob_models()] == ["qwen2.5-coder:1.5b"]


@pytest.mark.asyncio
async def test_pull_is_idempotent_and_skips_download(tmp_path):
    await run("m:1b", tmp_path, make_client())
    seen = []
    events = await run("m:1b", tmp_path, make_client(record=seen))
    assert events[-1] == {"status": "success"}
    assert not any("/blobs/" in r.url.path for r in seen)


@pytest.mark.asyncio
async def test_pull_resumes_partial(tmp_path):
    blobs = tmp_path / "blobs"
    blobs.mkdir(parents=True)
    (blobs / f"sha256-{HEX}.partial").write_bytes(GGUF[:2000])
    seen = []
    events = await run("m:1b", tmp_path, make_client(record=seen))
    assert events[-1] == {"status": "success"}
    blob_req = next(r for r in seen if "/blobs/" in r.url.path)
    assert blob_req.headers["range"] == "bytes=2000-"
    assert (blobs / f"sha256-{HEX}").read_bytes() == GGUF


@pytest.mark.asyncio
async def test_pull_rejects_corrupt_download(tmp_path):
    bad = b"GGUF" + b"y" * (len(GGUF) - 4)  # right size, wrong hash
    events = await run("m:1b", tmp_path, make_client(blob=bad))
    assert events[-1]["status"] == "error" and events[-1]["code"] == "corrupt"
    assert not (tmp_path / "blobs" / f"sha256-{HEX}").exists()
    assert not (tmp_path / "manifests").exists()


@pytest.mark.asyncio
async def test_pull_errors_are_friendly(tmp_path):
    ev = await run("nope:1", tmp_path, make_client(manifest_status=404))
    assert ev[-1]["code"] == "model_not_found"
    ev = await run("m:1", tmp_path, make_client(manifest_status=503))
    assert ev[-1]["code"] == "registry_error"
    ev = await run("m:1", tmp_path, make_client(blob_status=500))
    assert ev[-1]["code"] == "registry_error"
    ev = await run("hf.co/u/r:Q4", tmp_path, make_client())
    assert ev[-1]["code"] == "unsupported_model"

    def boom(request):
        raise httpx.ConnectError("no route")
    ev = await run("m:1", tmp_path, httpx.AsyncClient(transport=httpx.MockTransport(boom)))
    assert ev[-1]["code"] == "registry_unreachable"


@pytest.mark.asyncio
async def test_pull_stalls_are_reported(tmp_path, monkeypatch):
    import asyncio

    monkeypatch.setattr(ollama_registry, "STALL_SECONDS", 0.05)

    class Hang(httpx.AsyncByteStream):
        async def __aiter__(self):
            await asyncio.sleep(5)
            yield b""

    def handler(request):
        if "/manifests/" in request.url.path:
            return httpx.Response(200, json=MANIFEST)
        return httpx.Response(200, stream=Hang())

    ev = await run("m:1", tmp_path, httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    assert ev[-1]["code"] == "stalled"


@pytest.mark.asyncio
async def test_delete_only_touches_own_dir(tmp_path):
    await run("m:1b", tmp_path, make_client())
    assert ollama_registry.is_own_model("m:1b", models_dir=tmp_path)
    assert ollama_registry.delete("m:1b", models_dir=tmp_path) is True
    assert not (tmp_path / "blobs" / f"sha256-{HEX}").exists()
    assert ollama_registry.delete("m:1b", models_dir=tmp_path) is False
    assert ollama_registry.delete("hf.co/u/r:Q4", models_dir=tmp_path) is False


# --------------------------------------------------------------- routing

class FakeOllama:
    base_url = "http://127.0.0.1:11434"


def _prefs(monkeypatch, pref, usable, reachable):
    monkeypatch.setattr(llamacpp_client, "get_backend_preference", lambda: pref)
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: usable)

    async def probe(base_url):
        return reachable, ""
    monkeypatch.setattr(local_inference.ollama_client, "probe_ollama", probe)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "pref,usable,reachable,expected",
    [
        ("ollama", True, False, "ollama"),
        ("llamacpp", False, True, "llamacpp"),
        ("llamacpp", True, True, "llamacpp"),
        ("auto", True, True, "ollama"),
        ("auto", True, False, "llamacpp"),
        ("auto", False, False, "ollama"),
    ],
)
async def test_choose_pull_backend(monkeypatch, pref, usable, reachable, expected):
    _prefs(monkeypatch, pref, usable, reachable)
    assert await local_inference.choose_pull_backend(FakeOllama()) == expected


def test_install_route_downloads_directly_without_ollama(monkeypatch, tmp_path):
    import main

    monkeypatch.setattr(ollama_registry, "own_models_dir", lambda: tmp_path)
    monkeypatch.setattr(ollama_setup, "free_disk_gb", lambda path=None: 500.0)
    monkeypatch.setattr(ollama_setup, "preflight_pull", lambda *a, **k: {"level": "ok", "can_override": False})
    _prefs(monkeypatch, "llamacpp", True, False)
    monkeypatch.setattr(local_inference, "llamacpp_usable", lambda: True)
    seen = []

    async def fake_pull(tag, **kw):
        seen.append(tag)
        yield {"status": "success"}
    monkeypatch.setattr(ollama_registry, "pull", fake_pull)
    with TestClient(main.app) as client:
        resp = client.get("/ollama/pull", params={"model": "qwen2.5-coder:1.5b"})
    assert resp.status_code == 200
    assert seen == ["qwen2.5-coder:1.5b"]
    assert json.loads(resp.text.strip().splitlines()[-1]) == {"status": "success"}


def test_install_route_refuses_when_llamacpp_not_set_up(monkeypatch):
    import main

    _prefs(monkeypatch, "llamacpp", False, False)
    monkeypatch.setattr(local_inference, "llamacpp_usable", lambda: False)
    with TestClient(main.app) as client:
        resp = client.get("/ollama/pull", params={"model": "qwen2.5-coder:1.5b"})
    last = json.loads(resp.text.strip().splitlines()[-1])
    assert last["status"] == "error" and last["code"] == "llamacpp_not_set_up"


def test_status_flags_llamacpp_needing_a_model(monkeypatch):
    import main

    async def status(client):
        return {"state": "not_installed", "installed": False, "running": False, "models": [],
                "message": "x", "download_url": "u"}
    monkeypatch.setattr(ollama_setup, "get_status", status)
    monkeypatch.setattr(ollama_setup, "recommend_model", lambda *a, **k: {"name": "Q", "size_gb": 1, "fits": True, "ollama_tag": "q:1"})
    monkeypatch.setattr(local_inference, "summary", lambda: {
        "preference": "llamacpp", "llamacpp_usable": True, "gguf_model_count": 0, "gguf_models": []})
    with TestClient(main.app) as client:
        body = client.get("/ollama/status").json()
    assert body["llamacpp_needs_model"] is True
    assert body["fallback_ready"] is False
    assert body["recommended"]["ollama_tag"] == "q:1"
    monkeypatch.setattr(local_inference, "summary", lambda: {
        "preference": "ollama", "llamacpp_usable": True, "gguf_model_count": 0, "gguf_models": []})
    with TestClient(main.app) as client:
        assert client.get("/ollama/status").json()["llamacpp_needs_model"] is False


# ------------------------------------------- Hugging Face / llama.cpp caches

def _gguf(path, size=64):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"GGUF" + b"\x00" * size)
    return path


def test_finds_models_in_the_huggingface_cache(tmp_path, monkeypatch):
    hub = tmp_path / "hub"
    snap = hub / "models--unsloth--gemma-4-E4B-it-GGUF" / "snapshots" / "abc123"
    _gguf(snap / "gemma-4-E4B-it-Q4_K_M.gguf")
    _gguf(snap / "mmproj-F16.gguf")  # vision projector: not a model
    _gguf(snap / "nomic-embed-text-v1.5.Q4_K_M.gguf")  # embedding model
    _gguf(snap / "mtp-gemma-4-Q8_0.gguf")  # draft model
    big = hub / "models--org--big-GGUF" / "snapshots" / "r1"
    _gguf(big / "big-Q8_0-00001-of-00002.gguf", 100)
    _gguf(big / "big-Q8_0-00002-of-00002.gguf", 100)
    (hub / "models--org--empty" / "snapshots" / "r").mkdir(parents=True)
    monkeypatch.setattr(ollama_blobs, "gguf_cache_dirs", ollama_blobs.REAL_GGUF_CACHE_DIRS)
    monkeypatch.setenv("HF_HUB_CACHE", str(hub))
    monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "none"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
    monkeypatch.delenv("LLAMA_CACHE", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    models = {m.tag: m for m in ollama_blobs.list_blob_models()}
    assert set(models) == {"hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M", "hf.co/org/big-GGUF:Q8_0"}
    assert models["hf.co/org/big-GGUF:Q8_0"].size_bytes == 2 * 104  # shards summed
    assert ollama_blobs.find_blob_for_tag("hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M").path.name == "gemma-4-E4B-it-Q4_K_M.gguf"


def test_finds_models_in_llamacpp_flat_cache_and_ignores_non_gguf(tmp_path, monkeypatch):
    cache = tmp_path / "llama.cpp"
    _gguf(cache / "ggml-org_gemma-3-4b-it-GGUF_gemma-3-4b-it-Q4_K_M.gguf")
    (cache / "notes.gguf").write_bytes(b"not a model")
    (cache / "x.json").write_text("{}")
    monkeypatch.setattr(ollama_blobs, "gguf_cache_dirs", ollama_blobs.REAL_GGUF_CACHE_DIRS)
    monkeypatch.setenv("LLAMA_CACHE", str(cache))
    monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "none"))
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path / "nohub"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    tags = [m.tag for m in ollama_blobs.list_blob_models()]
    assert tags == ["ggml-org_gemma-3-4b-it-GGUF_gemma-3-4b-it:Q4_K_M"]


# ------------------------------------------- agent_completion on llama.cpp

def _decision(monkeypatch, backend, reason=""):
    async def fake(client, model):
        return local_inference.Decision(backend, reason)
    monkeypatch.setattr(local_inference, "choose_backend", fake)


@pytest.mark.asyncio
async def test_agent_turns_on_llamacpp_go_through_complete_chat(monkeypatch):
    import main

    _decision(monkeypatch, "llamacpp")
    seen = {}

    async def fake_complete(client, *, model, messages, tools=None):
        seen.update(model=model, messages=messages, tools=tools)
        return {"content": "ok", "tool_calls": [{"id": "call_1", "name": "write_file", "arguments": "{}"}]}
    monkeypatch.setattr(local_inference, "complete_chat", fake_complete)
    tools = [{"type": "function", "function": {"name": "write_file"}}]
    out = await main.agent_completion(
        model="hf.co/Qwen/Qwen3-8B-GGUF:Q4_K_M", messages=[{"role": "user", "content": "x"}], tools=tools
    )
    assert out["tool_calls"][0]["name"] == "write_file"
    assert seen["model"] == "hf.co/Qwen/Qwen3-8B-GGUF:Q4_K_M" and seen["tools"] == tools


@pytest.mark.asyncio
async def test_agent_backend_error_is_reported(monkeypatch):
    import main
    from errors import LocalBackendError

    _decision(monkeypatch, "error", "llama.cpp is not set up")
    with pytest.raises(LocalBackendError, match="not set up"):
        await main.agent_completion(model="q:1b", messages=[{"role": "user", "content": "x"}], tools=[])


@pytest.mark.asyncio
async def test_agent_ollama_path_unchanged(monkeypatch):
    import main

    _decision(monkeypatch, "ollama")

    async def fake(**kw):
        return {"content": "hi", "tool_calls": None, "model": kw["model"]}
    monkeypatch.setattr(main, "_litellm_agent_completion", fake)
    out = await main.agent_completion(model="q:1b", messages=[], tools=[{"x": 1}])
    assert out["model"] == "q:1b"
    # Cloud models never consult the local backend choice.
    out = await main.agent_completion(model="claude-sonnet-4", messages=[], tools=[])
    assert out["model"] == "claude-sonnet-4"
