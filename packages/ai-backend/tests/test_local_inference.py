"""Ollama / llama.cpp backend choice, and llama.cpp running Ollama's own GGUF
files (ollama_blobs.py + local_inference.py + the llama.cpp worker's chat mode)."""
from __future__ import annotations

import asyncio
import json
import sys
import textwrap
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import llamacpp_client
import local_inference
import main
import ollama_blobs
import ollama_client
import ollama_setup
from llamacpp_external import ExternalLlamaCppClient
from system_profile import HardwareProfile

GGUF = b"GGUF" + b"\x00" * 64


@pytest.fixture()
def models_dir(tmp_path, monkeypatch):
    root = tmp_path / "ollama-models"
    (root / "manifests").mkdir(parents=True)
    (root / "blobs").mkdir()
    monkeypatch.setenv("OLLAMA_MODELS", str(root))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
    return root


def add_model(root: Path, manifest_rel: str, *, hexd="a" * 64, content=GGUF, media="application/vnd.ollama.image.model", write_blob=True):
    manifest = root / "manifests" / manifest_rel
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"layers": [
        {"mediaType": "application/vnd.ollama.image.template", "digest": "sha256:" + "f" * 64},
        {"mediaType": media, "digest": f"sha256:{hexd}"},
    ]}))
    if write_blob:
        (root / "blobs" / f"sha256-{hexd}").write_bytes(content)


@pytest.fixture()
def config(tmp_path, monkeypatch):
    path = tmp_path / "llamacpp_config.json"
    monkeypatch.setattr(llamacpp_client, "_CONFIG_PATH", path)
    return path


# ------------------------------------------------------------ blob discovery

def test_lists_gguf_models_with_ollama_style_tags(models_dir):
    add_model(models_dir, "registry.ollama.ai/library/qwen2.5-coder/1.5b", hexd="1" * 64)
    add_model(models_dir, "registry.ollama.ai/someuser/custom/latest", hexd="2" * 64)
    add_model(models_dir, "hf.co/bartowski/Llama-3-GGUF/Q4_K_M", hexd="3" * 64)
    tags = [m.tag for m in ollama_blobs.list_blob_models()]
    assert tags == ["hf.co/bartowski/Llama-3-GGUF:Q4_K_M", "qwen2.5-coder:1.5b", "someuser/custom:latest"]


def test_find_blob_for_tag_defaults_to_latest(models_dir):
    add_model(models_dir, "registry.ollama.ai/library/llama3/latest", hexd="4" * 64)
    found = ollama_blobs.find_blob_for_tag("llama3")
    assert found is not None and found.path.name == f"sha256-{'4' * 64}"
    assert ollama_blobs.find_blob_for_tag("llama3:70b") is None


def test_skips_missing_blobs_non_gguf_and_non_model_layers(models_dir):
    add_model(models_dir, "registry.ollama.ai/library/gone/1b", hexd="5" * 64, write_blob=False)
    add_model(models_dir, "registry.ollama.ai/library/notgguf/1b", hexd="6" * 64, content=b"PK\x03\x04junk")
    add_model(models_dir, "registry.ollama.ai/library/adapter/1b", hexd="7" * 64, media="application/vnd.ollama.image.adapter")
    assert ollama_blobs.list_blob_models() == []


def test_hand_edited_manifest_cannot_escape_the_blobs_folder(models_dir, tmp_path):
    secret = tmp_path / "secret.gguf"
    secret.write_bytes(GGUF)
    manifest = models_dir / "manifests" / "registry.ollama.ai/library/evil/1b"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"layers": [{"mediaType": ollama_blobs.MODEL_LAYER_MEDIA_TYPE, "digest": "sha256:../../../secret"}]}))
    assert ollama_blobs.list_blob_models() == []


def test_corrupt_manifest_is_ignored(models_dir):
    bad = models_dir / "manifests" / "registry.ollama.ai/library/bad/1b"
    bad.parent.mkdir(parents=True)
    bad.write_text("{not json")
    assert ollama_blobs.list_blob_models() == []


def test_no_models_folder_means_empty(tmp_path, monkeypatch):
    monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "nope"))
    monkeypatch.setenv("HOME", str(tmp_path / "h"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "h"))
    monkeypatch.setattr(ollama_blobs.sys, "platform", "win32")
    assert ollama_blobs.list_blob_models() == []


# ----------------------------------------------------------------- preference

def test_preference_defaults_to_auto_and_round_trips(config):
    assert llamacpp_client.get_backend_preference() == "auto"
    llamacpp_client.set_backend_preference("llamacpp")
    assert llamacpp_client.get_backend_preference() == "llamacpp"


def test_preference_rejects_unknown_values_and_ignores_corrupt_file(config):
    with pytest.raises(ValueError):
        llamacpp_client.set_backend_preference("vulkan")
    config.write_text(json.dumps({"backend_preference": "bogus"}))
    assert llamacpp_client.get_backend_preference() == "auto"


def test_preference_and_interpreter_do_not_clobber_each_other(config):
    llamacpp_client.set_external_interpreter("/usr/bin/python3")
    llamacpp_client.set_backend_preference("ollama")
    llamacpp_client.set_external_interpreter(None)
    assert llamacpp_client.get_backend_preference() == "ollama"
    llamacpp_client.set_external_interpreter("/x/python")
    assert llamacpp_client.get_backend_preference() == "ollama"


# ------------------------------------------------------------ backend choice

BLOB = ollama_blobs.BlobModel(tag="q:1b", path=Path("/models/q.gguf"), size_bytes=1_000_000_000)


def setup_choice(monkeypatch, config, *, pref, usable, blob=BLOB, reachable=False):
    llamacpp_client.set_backend_preference(pref)
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: usable)
    monkeypatch.setattr(ollama_blobs, "find_blob_for_tag", lambda tag: blob)

    async def fake_probe(base_url=None):
        return reachable, []

    monkeypatch.setattr(ollama_client, "probe_ollama", fake_probe)


def decide(model="q:1b"):
    return asyncio.run(local_inference.choose_backend(ollama_client.OllamaClient(), model))


@pytest.mark.parametrize(
    "pref,usable,blob,reachable,expected",
    [
        ("ollama", True, BLOB, False, "ollama"),
        ("ollama", False, None, False, "ollama"),
        ("auto", False, None, False, "ollama"),       # llama.cpp not set up: auto never changes anything
        ("auto", True, None, False, "ollama"),        # no GGUF for this model
        ("auto", True, BLOB, True, "ollama"),         # Ollama is running: prefer it
        ("auto", True, BLOB, False, "llamacpp"),      # Ollama down, llama.cpp can serve it
        ("llamacpp", True, BLOB, True, "llamacpp"),   # forced, even if Ollama is up
        ("llamacpp", False, BLOB, False, "error"),
        ("llamacpp", True, None, False, "error"),
    ],
)
def test_choose_backend_matrix(monkeypatch, config, pref, usable, blob, reachable, expected):
    setup_choice(monkeypatch, config, pref=pref, usable=usable, blob=blob, reachable=reachable)
    assert decide().backend == expected


def test_forced_llamacpp_errors_say_how_to_fix(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=False)
    assert "not set up" in decide().reason
    setup_choice(monkeypatch, config, pref="llamacpp", usable=True, blob=None)
    assert "Auto or Ollama" in decide().reason


def test_auto_does_not_probe_ollama_when_llamacpp_cannot_serve(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="auto", usable=False)

    async def boom(base_url=None):
        raise AssertionError("must not probe")

    monkeypatch.setattr(ollama_client, "probe_ollama", boom)
    assert decide().backend == "ollama"


# --------------------------------------------------------------- streaming

class FakeOllama:
    base_url = "http://x"

    def __init__(self):
        self.calls = []

    async def stream_chat(self, **kwargs):
        self.calls.append(kwargs)
        yield "from-ollama"

    async def list_models(self):
        return [{"name": "from-ollama-list"}]


def collect(client, **kw):
    async def run():
        return [t async for t in local_inference.stream_chat(client, **kw)]

    return asyncio.run(run())


def test_stream_uses_ollama_and_forwards_options_only_when_given(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="ollama", usable=False)
    fake = FakeOllama()
    assert collect(fake, model="q:1b", message="hi") == ["from-ollama"]
    assert fake.calls[0] == {"model": "q:1b", "message": "hi"}
    collect(fake, model="q:1b", message="hi", options={"temperature": 0.1})
    assert fake.calls[1]["options"] == {"temperature": 0.1}


def test_forced_llamacpp_error_is_a_catalase_chunk(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=False)
    out = collect(FakeOllama(), model="q:1b", message="hi")
    assert len(out) == 1 and out[0].startswith("[catalase]")


class FakeLlama:
    def __init__(self, fail_load=None, fail_stream=None):
        self.loaded = []
        self.streams = []
        self.closed = False
        self.fail_load, self.fail_stream = fail_load, fail_stream

    def load(self, path, **kw):
        if self.fail_load:
            raise RuntimeError(self.fail_load)
        self.loaded.append((path, kw))

    async def stream_chat(self, *, message, max_tokens, chat):
        self.streams.append({"message": message, "max_tokens": max_tokens, "chat": chat})
        yield "Hel"
        if self.fail_stream:
            raise RuntimeError(self.fail_stream)
        yield "lo"

    async def close(self):
        self.closed = True


def fits(monkeypatch, total=16.0):
    monkeypatch.setattr(
        "system_profile.detect_hardware",
        lambda: HardwareProfile(total, total, None, None, None, True),
    )


def test_llamacpp_in_process_streams_with_chat_template_and_budgeted_context(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=True)
    fits(monkeypatch)
    fake = FakeLlama()
    monkeypatch.setattr(local_inference, "_client", lambda: fake)
    monkeypatch.setattr(llamacpp_client, "is_available", lambda: True)
    out = collect(FakeOllama(), model="q:1b", message="hello", options={"num_ctx": 99999, "num_predict": 64})
    assert "".join(out) == "Hello"
    assert fake.loaded[0][0] == BLOB.path
    assert fake.loaded[0][1]["n_ctx"] <= local_inference.get_scheduler().num_ctx_budget  # never beyond the memory budget
    assert fake.streams[0] == {"message": "hello", "max_tokens": 64, "chat": True}


def test_llamacpp_refuses_a_model_bigger_than_the_machine(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=True, blob=ollama_blobs.BlobModel("big:70b", Path("/m"), 40 * 1024**3))
    fits(monkeypatch, total=8.0)
    fake = FakeLlama()
    monkeypatch.setattr(local_inference, "_client", lambda: fake)
    out = "".join(collect(FakeOllama(), model="big:70b", message="hi"))
    assert "needs about" in out and fake.loaded == []


def test_llamacpp_load_failure_explains_and_points_to_ollama(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=True)
    fits(monkeypatch)
    monkeypatch.setattr(local_inference, "_client", lambda: FakeLlama(fail_load="unknown model architecture"))
    monkeypatch.setattr(llamacpp_client, "is_available", lambda: True)
    out = "".join(collect(FakeOllama(), model="q:1b", message="hi"))
    assert "could not load q:1b" in out and "unknown model architecture" in out and "Ollama" in out


def test_llamacpp_external_stream_failure_resets_the_worker(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="llamacpp", usable=True)
    fits(monkeypatch)
    fake = FakeLlama(fail_stream="worker died")
    monkeypatch.setattr(local_inference, "_client", lambda: fake)
    monkeypatch.setattr(llamacpp_client, "is_available", lambda: False)  # external interpreter path

    async def external_load(path, **kw):
        fake.loaded.append((path, kw))

    fake.load = external_load
    out = collect(FakeOllama(), model="q:1b", message="hi")
    assert out[0] == "Hel" and "worker died" in out[-1]
    assert fake.closed is True


def test_auto_falls_back_to_llamacpp_when_ollama_is_down(monkeypatch, config):
    setup_choice(monkeypatch, config, pref="auto", usable=True, reachable=False)
    fits(monkeypatch)
    monkeypatch.setattr(local_inference, "_client", lambda: FakeLlama())
    monkeypatch.setattr(llamacpp_client, "is_available", lambda: True)
    assert "".join(collect(FakeOllama(), model="q:1b", message="hi")) == "Hello"


# ------------------------------------------------------------------ listings

def test_effective_models_matrix(monkeypatch, config, models_dir):
    add_model(models_dir, "registry.ollama.ai/library/q/1b", hexd="8" * 64)
    client = FakeOllama()
    run = lambda: asyncio.run(local_inference.effective_models(client))  # noqa: E731

    setup_choice(monkeypatch, config, pref="ollama", usable=True)
    assert run() == [{"name": "from-ollama-list"}]

    setup_choice(monkeypatch, config, pref="auto", usable=False)
    assert run() == [{"name": "from-ollama-list"}]

    async def down(base_url=None):
        return False, []

    async def up(base_url=None):
        return True, [{"name": "live"}]

    llamacpp_client.set_backend_preference("auto")
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: True)
    monkeypatch.setattr(ollama_client, "probe_ollama", down)
    got = run()
    assert got[0]["name"] == "q:1b" and got[0]["source"] == "llamacpp"
    monkeypatch.setattr(ollama_client, "probe_ollama", up)
    assert run() == [{"name": "live"}]

    llamacpp_client.set_backend_preference("llamacpp")
    assert run()[0]["name"] == "q:1b"


# ------------------------------------------------------------------ routes

def test_preference_route_validates(config):
    client = TestClient(main.app)
    assert client.post("/system/inference-backend/preference", json={"preference": "ollama"}).json() == {"ok": True, "preference": "ollama"}
    assert llamacpp_client.get_backend_preference() == "ollama"
    assert client.post("/system/inference-backend/preference", json={"preference": "nope"}).status_code == 400
    assert llamacpp_client.get_backend_preference() == "ollama"


def test_inference_backend_status_reports_preference_and_ggufs(config, models_dir, monkeypatch):
    add_model(models_dir, "registry.ollama.ai/library/q/1b", hexd="9" * 64)
    llamacpp_client.set_backend_preference("llamacpp")
    body = TestClient(main.app).get("/system/inference-backend").json()
    assert body["preference"] == "llamacpp"
    assert body["gguf_model_count"] == 1 and body["gguf_models"][0]["tag"] == "q:1b"


def test_first_run_status_is_fallback_ready_when_llamacpp_can_serve(config, models_dir, monkeypatch):
    add_model(models_dir, "registry.ollama.ai/library/q/1b", hexd="a1" * 32)

    async def down(base_url=None):
        return False, []

    monkeypatch.setattr(ollama_setup, "probe_ollama", down)
    monkeypatch.setattr(ollama_setup, "find_ollama_binary", lambda: None)
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: True)
    client = TestClient(main.app)
    status = client.get("/ollama/status").json()
    assert status["state"] == "not_installed" and status["fallback_ready"] is True
    assert status["llamacpp"]["gguf_models"] == ["q:1b"]
    llamacpp_client.set_backend_preference("ollama")
    assert client.get("/ollama/status").json()["fallback_ready"] is False
    llamacpp_client.set_backend_preference("auto")
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: False)
    assert client.get("/ollama/status").json()["fallback_ready"] is False


def test_models_route_lists_ggufs_when_ollama_is_down(config, models_dir, monkeypatch):
    add_model(models_dir, "registry.ollama.ai/library/q/1b", hexd="b2" * 32)

    async def down(base_url=None):
        return False, []

    monkeypatch.setattr(ollama_client, "probe_ollama", down)
    monkeypatch.setattr(local_inference, "_llamacpp_usable", lambda: True)
    body = TestClient(main.app).get("/ollama/models").json()
    assert [m["name"] for m in body["models"]] == ["q:1b"]


# ---------------------------------------- real worker protocol with a fake llama_cpp

FAKE_LLAMA_CPP = textwrap.dedent('''
    class Llama:
        def __init__(self, model_path, n_gpu_layers=0, n_ctx=4096, verbose=False, vocab_only=False):
            self.model_path = model_path
        def create_completion(self, prompt, max_tokens=16, stream=True):
            for t in ("raw:", prompt):
                yield {"choices": [{"text": t}]}
        def create_chat_completion(self, messages, max_tokens=16, stream=True):
            yield {"choices": [{"delta": {"role": "assistant"}}]}
            for t in ("chat:", messages[0]["content"]):
                yield {"choices": [{"delta": {"content": t}}]}
''')


def test_external_worker_chat_flag_uses_the_chat_template_path(tmp_path, monkeypatch):
    (tmp_path / "llama_cpp.py").write_text(FAKE_LLAMA_CPP)
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))

    async def run():
        client = ExternalLlamaCppClient(sys.executable)
        try:
            await client.load(tmp_path / "m.gguf", n_ctx=512)
            raw = [t async for t in client.stream_chat(message="hi")]
            chat = [t async for t in client.stream_chat(message="hi", chat=True)]
            return raw, chat
        finally:
            await client.close()

    raw, chat = asyncio.run(run())
    assert "".join(raw) == "raw:hi"
    assert "".join(chat) == "chat:hi"
