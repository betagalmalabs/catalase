"""Chooses between Ollama and llama.cpp for a local model, and runs the
llama.cpp side over the GGUF files Ollama already downloaded.

Backend preference (Settings > Local inference backend):

  ollama    Always Ollama. The previous behaviour, and still the default path.
  llamacpp  Always llama.cpp. Fails with a clear message if llama.cpp is not
            set up or the model has no GGUF in Ollama's models folder.
  auto      Ollama whenever its daemon answers; llama.cpp only when Ollama is
            not running AND llama.cpp is usable AND the model's GGUF exists.
            With llama.cpp not set up, auto never changes anything.

Every call site that used ``ollama.stream_chat`` goes through ``stream_chat``
here, so the choice applies to chat, agent mode and the helper features alike.
Inline completion (completion.py) still uses Ollama only: it needs
fill-in-the-middle prompting that this chat path does not provide.
"""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass

import llamacpp_client
import local_tools
import ollama_blobs
import ollama_client
from airllm_scheduler import get_scheduler

DEFAULT_N_CTX = 4096
DEFAULT_MAX_TOKENS = 2048
# Agent turns carry the whole task history plus tool results, so they get more room.
AGENT_N_CTX = 8192
AGENT_MAX_TOKENS = 4096
# A GGUF is memory-mapped plus KV cache and runtime overhead.
RAM_OVERHEAD_FACTOR = 1.15

BACKEND_OLLAMA = "ollama"
BACKEND_LLAMACPP = "llamacpp"
BACKEND_ERROR = "error"


@dataclass
class Decision:
    backend: str
    reason: str = ""
    blob: ollama_blobs.BlobModel | None = None


def _llamacpp_usable() -> bool:
    return llamacpp_client.is_usable()


def llamacpp_usable() -> bool:
    """Public wrapper (so callers and tests share one switch)."""
    return _llamacpp_usable()


async def choose_backend(client: ollama_client.OllamaClient, model: str) -> Decision:
    pref = llamacpp_client.get_backend_preference()
    if pref == "ollama":
        return Decision(BACKEND_OLLAMA, "preference is Ollama")

    usable = _llamacpp_usable()
    blob = ollama_blobs.find_blob_for_tag(model) if usable else None

    if pref == "llamacpp":
        if not usable:
            return Decision(
                BACKEND_ERROR,
                "llama.cpp is selected in Settings, but it is not set up yet. Install "
                "llama-cpp-python (Settings > Local inference backend) or switch the backend to Auto or Ollama.",
            )
        if blob is None:
            return Decision(
                BACKEND_ERROR,
                f"llama.cpp is selected, but {model} was not found among the downloaded models (Catalase's, Hugging Face "
                "cache, llama.cpp cache or Ollama's). Pick a downloaded model, install it from the Marketplace, or switch "
                "the backend to Auto or Ollama.",
            )
        return Decision(BACKEND_LLAMACPP, "preference is llama.cpp", blob)

    # auto
    if not usable or blob is None:
        return Decision(BACKEND_OLLAMA, "llama.cpp cannot serve this model")
    reachable, _ = await ollama_client.probe_ollama(client.base_url)
    if reachable:
        return Decision(BACKEND_OLLAMA, "Ollama is running")
    return Decision(BACKEND_LLAMACPP, "Ollama is not running; using llama.cpp", blob)


async def stream_chat(
    client: ollama_client.OllamaClient, *, model: str, message: str, options: dict | None = None
) -> AsyncIterator[str]:
    """Drop-in for ``OllamaClient.stream_chat`` that honours the backend choice.
    Like it, failures arrive as a "[catalase] ..." text chunk, not an exception."""
    decision = await choose_backend(client, model)
    if decision.backend == BACKEND_ERROR:
        yield f"[catalase] {decision.reason}"
        return
    if decision.backend == BACKEND_OLLAMA:
        stream = (
            client.stream_chat(model=model, message=message)
            if options is None
            else client.stream_chat(model=model, message=message, options=options)
        )
        async for token in stream:
            yield token
        return
    async for token in _stream_llamacpp(decision.blob, model=model, message=message, options=options):
        yield token


_locks: dict[int, asyncio.Lock] = {}


def _model_lock() -> asyncio.Lock:
    """One model is resident at a time, so requests take turns. Keyed by event
    loop because an asyncio.Lock must not be shared across loops."""
    loop_id = id(asyncio.get_running_loop())
    lock = _locks.get(loop_id)
    if lock is None:
        lock = _locks[loop_id] = asyncio.Lock()
    return lock


def _client():
    return llamacpp_client.get_client() if llamacpp_client.is_available() else llamacpp_client.get_external_client()


def _load_failure_message(model: str, exc: Exception) -> str:
    return (
        f"llama.cpp could not load {model}: {exc}. The model may use an architecture this version of "
        "llama-cpp-python does not support (try updating it), or may not fit in memory. "
        "Switch the backend to Ollama in Settings to run it there."
    )


async def _stream_llamacpp(
    blob: ollama_blobs.BlobModel, *, model: str, message: str, options: dict | None
) -> AsyncIterator[str]:
    from system_profile import detect_hardware

    profile = detect_hardware()
    needed_gb = round(blob.size_gb * RAM_OVERHEAD_FACTOR, 1)
    if profile.total_ram_gb < needed_gb:
        yield (
            f"[catalase] {model} needs about {needed_gb} GB of memory but this machine has "
            f"{profile.total_ram_gb} GB. Choose a smaller model or use a cloud model."
        )
        return

    client = _client()
    if client is None:
        yield "[catalase] llama.cpp is not set up (no interpreter configured). See Settings > Local inference backend."
        return

    budget = get_scheduler().budgeted_options(options)
    n_ctx = int(budget.get("num_ctx") or DEFAULT_N_CTX)
    predict = (options or {}).get("num_predict")
    max_tokens = int(predict) if isinstance(predict, int) and predict > 0 else DEFAULT_MAX_TOKENS
    external = not llamacpp_client.is_available()

    async with _model_lock():
        try:
            if external:
                await client.load(blob.path, n_ctx=n_ctx)
            else:
                # Loading weights blocks for seconds; keep the event loop free.
                await asyncio.to_thread(client.load, blob.path, n_ctx=n_ctx)
        except Exception as exc:
            yield f"[catalase] {_load_failure_message(model, exc)}"
            return
        try:
            async for token in client.stream_chat(message=message, max_tokens=max_tokens, chat=True):
                yield token
        except asyncio.CancelledError:
            # An abandoned external stream leaves unread lines in the worker's
            # pipe; drop the worker so the next request starts clean.
            if external:
                await client.close()
            raise
        except Exception as exc:
            if external:
                await client.close()
            yield f"[catalase] llama.cpp stopped while answering with {model}: {exc}"


async def complete_chat(
    client: ollama_client.OllamaClient, *, model: str, messages: list[dict], tools: list[dict] | None = None
) -> dict:
    """One agent turn on llama.cpp: {"content", "tool_calls"} like
    litellm_adapter.agent_completion. Tools are described in the prompt and the
    reply is parsed (local_tools.py). Raises errors.LocalBackendError."""
    from errors import LocalBackendError
    from system_profile import detect_hardware

    hint = "Check Settings > Local inference backend, or switch to Ollama or a cloud model."
    decision = await choose_backend(client, model)
    if decision.backend != BACKEND_LLAMACPP:
        raise LocalBackendError("LOCAL_BACKEND_ERROR", decision.reason or "llama.cpp cannot serve this model.", hint)
    blob = decision.blob
    needed_gb = round(blob.size_gb * RAM_OVERHEAD_FACTOR, 1)
    total = detect_hardware().total_ram_gb
    if total < needed_gb:
        raise LocalBackendError(
            "LOCAL_BACKEND_ERROR",
            f"{model} needs about {needed_gb} GB of memory but this machine has {total} GB.",
            "Choose a smaller model or use a cloud model.",
        )
    llama = _client()
    if llama is None:
        raise LocalBackendError("LOCAL_BACKEND_ERROR", "llama.cpp is not set up (no interpreter configured).", hint)
    external = not llamacpp_client.is_available()
    prepared = local_tools.prepare_messages(messages, tools or [])

    async with _model_lock():
        try:
            if external:
                await llama.load(blob.path, n_ctx=AGENT_N_CTX)
            else:
                await asyncio.to_thread(llama.load, blob.path, n_ctx=AGENT_N_CTX)
        except Exception as exc:
            raise LocalBackendError("LOCAL_BACKEND_ERROR", _load_failure_message(model, exc), hint) from exc
        try:
            if external:
                text = await llama.complete(messages=prepared, max_tokens=AGENT_MAX_TOKENS)
            else:
                text = await asyncio.to_thread(llama.complete, messages=prepared, max_tokens=AGENT_MAX_TOKENS)
        except asyncio.CancelledError:
            if external:
                await llama.close()
            raise
        except Exception as exc:
            if external:
                await llama.close()
            detail = str(exc)
            if "context window" in detail.lower() or "exceed" in detail.lower():
                raise LocalBackendError(
                    "LOCAL_BACKEND_ERROR",
                    f"The task history no longer fits in {model}'s {AGENT_N_CTX}-token context window.",
                    "Start a new conversation, or use a model/backend with a larger context (Ollama or a cloud model).",
                ) from exc
            raise LocalBackendError(
                "LOCAL_BACKEND_ERROR", f"llama.cpp stopped while answering with {model}: {detail}", hint
            ) from exc
    return local_tools.parse_response(text, tools or [])


# ------------------------------------------------------------------ installs

async def choose_pull_backend(client: ollama_client.OllamaClient) -> str:
    """Where a model install goes: "ollama" (its daemon pulls it) or "llamacpp"
    (downloaded directly into Catalase's own model folder, no Ollama needed).

      ollama    always Ollama
      llamacpp  always the direct download (needs llama.cpp set up)
      auto      Ollama when it is running; otherwise the direct download if
                llama.cpp is set up; otherwise Ollama (whose error then tells
                the user to install or start it)
    """
    pref = llamacpp_client.get_backend_preference()
    if pref == "ollama":
        return BACKEND_OLLAMA
    if pref == "llamacpp":
        return BACKEND_LLAMACPP
    if not _llamacpp_usable():
        return BACKEND_OLLAMA
    reachable, _ = await ollama_client.probe_ollama(client.base_url)
    return BACKEND_OLLAMA if reachable else BACKEND_LLAMACPP


# ------------------------------------------------------------- listings/status

async def effective_models(client: ollama_client.OllamaClient) -> list[dict]:
    """What the model picker should list as installed local models. Ollama's
    own list when it answers; the GGUFs llama.cpp can run when Ollama is down
    (auto) or when llama.cpp is forced."""
    pref = llamacpp_client.get_backend_preference()
    if pref == "ollama" or not _llamacpp_usable():
        return await client.list_models()  # llama.cpp cannot run anything, so only Ollama's list matters
    blobs = [
        {"name": m.tag, "model": m.tag, "size": m.size_bytes, "source": "llamacpp"}
        for m in ollama_blobs.list_blob_models()
    ]
    if pref == "llamacpp":
        return blobs
    reachable, models = await ollama_client.probe_ollama(client.base_url)  # auto
    return models if reachable else blobs


def summary() -> dict:
    """Backend choice + what llama.cpp could serve, for Settings and first-run."""
    usable = _llamacpp_usable()
    models = ollama_blobs.list_blob_models()
    return {
        "preference": llamacpp_client.get_backend_preference(),
        "llamacpp_usable": usable,
        "gguf_model_count": len(models),
        "gguf_models": [{"tag": m.tag, "size_gb": m.size_gb} for m in models],
        "models_dirs": [str(p) for p in ollama_blobs.models_dirs() + ollama_blobs.gguf_cache_dirs()],
    }
