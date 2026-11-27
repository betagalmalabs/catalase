"""Test-suite-wide setup.

The suite drives the app through Starlette's TestClient, which sends no
backend token -- disable the token check (see backend_auth.py) for these
in-process tests. tests/test_backend_auth.py re-enables it to test the
check itself.
"""
import os

os.environ["CATALASE_BACKEND_AUTH_DISABLED"] = "1"


import pytest


@pytest.fixture(autouse=True)
def _isolated_llamacpp_config(tmp_path, monkeypatch):
    """The backend choice and external-interpreter path live in a machine-wide
    file under ~/.catalase. Point it at a temp file so a developer's real
    settings (or one test's) can never change another test's behaviour."""
    import llamacpp_client

    monkeypatch.setattr(llamacpp_client, "_CONFIG_PATH", tmp_path / "llamacpp_config.json")


@pytest.fixture(autouse=True)
def _clean_ollama_singleton():
    """`main.ollama` is one process-wide OllamaClient shared by every test.
    `monkeypatch.setattr(main.ollama, "pull_model", ...)` patches the
    *instance*, and monkeypatch undoes it by assigning the original method
    back onto the instance rather than deleting it -- so the instance keeps a
    real attribute that permanently shadows any later
    `setattr(type(main.ollama), ...)` class patch. That made two pull-route
    tests pass alone and fail in the full suite. Snapshot the instance's own
    attributes and drop anything left behind."""
    import main

    before = set(vars(main.ollama))
    yield
    for name in set(vars(main.ollama)) - before:
        delattr(main.ollama, name)


@pytest.fixture(autouse=True)
def _no_real_ollama_probe(monkeypatch):
    """Never let a test reach a real Ollama daemon. `probe_ollama` is bound
    under two names -- `ollama_setup` imports it by value, `local_inference`
    calls it through `ollama_client` -- so a test that pins only one leaves
    the other live and the route's verdict then depends on whether the
    developer (or CI box) happens to be running Ollama. Default both to
    "not reachable"; tests that need it up pin both names themselves."""
    import local_inference
    import ollama_client
    import ollama_setup

    async def _unreachable(base_url=None):
        return False, []

    monkeypatch.setattr(ollama_client, "probe_ollama", _unreachable)
    monkeypatch.setattr(ollama_setup, "probe_ollama", _unreachable)
    monkeypatch.setattr(local_inference.ollama_client, "probe_ollama", _unreachable)


@pytest.fixture(autouse=True)
def _no_real_gguf_caches(monkeypatch):
    """Don't let GGUFs in the developer's real Hugging Face / llama.cpp caches
    leak into model-list assertions. Tests of the scan itself restore the real
    function via ollama_blobs.REAL_GGUF_CACHE_DIRS."""
    import ollama_blobs

    ollama_blobs.REAL_GGUF_CACHE_DIRS = getattr(ollama_blobs, "REAL_GGUF_CACHE_DIRS", ollama_blobs.gguf_cache_dirs)
    monkeypatch.setattr(ollama_blobs, "gguf_cache_dirs", lambda: [])
