"""Thin client for the local Ollama daemon (spec Section 4/9, port 11434).

Cloud models (claude-*, glm-4, gpt-*) are expected to go through the LiteLLM
adapter instead (litellm_adapter.py) once BYOK keys are wired in Phase 2.
This module only talks to local Ollama models for Phase 0/1 scaffolding.
"""
from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator

import httpx

from airllm_scheduler import get_scheduler

OLLAMA_BASE_URL = "http://localhost:11434"

# A pull that reports no progress for this long is treated as failed. Without
# it the stream used `timeout=None` and a stalled/overloaded daemon left the
# UI on "downloading" forever. Generous, because Ollama emits "pulling
# manifest"/"verifying sha256" phases with no byte counts for a while, and a
# slow link still ticks `completed` far more often than this.
PULL_STALL_SECONDS = float(os.environ.get("CATALASE_PULL_STALL_SECONDS", "120"))


async def probe_ollama(base_url: str = OLLAMA_BASE_URL) -> tuple[bool, list[dict]]:
    """(reachable, models). Unlike OllamaClient.list_models(), which folds
    "not running" and "no models" into the same empty list, this keeps them
    apart so first-run UI can tell the two situations apart."""
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            resp = await client.get(f"{base_url}/api/tags")
            resp.raise_for_status()
            return True, resp.json().get("models", [])
    except (httpx.HTTPError, ValueError):
        return False, []


def _unreachable_message() -> str:
    """Different advice for "not installed" vs "installed but stopped"."""
    from ollama_setup import OLLAMA_DOWNLOAD_URL, find_ollama_binary

    if find_ollama_binary():
        return "Ollama is installed but not running. Start Ollama (or run `ollama serve`), then try again."
    return (
        "Ollama is not installed. Install it from "
        f"{OLLAMA_DOWNLOAD_URL} and add a model, or choose a cloud model with an API key."
    )


class OllamaClient:
    def __init__(self, base_url: str = OLLAMA_BASE_URL) -> None:
        self.base_url = base_url

    async def list_models(self) -> list[dict]:
        try:
            async with httpx.AsyncClient(timeout=3.0) as client:
                resp = await client.get(f"{self.base_url}/api/tags")
                resp.raise_for_status()
                data = resp.json()
                return data.get("models", [])
        except (httpx.ConnectError, httpx.TimeoutException):
            return []

    async def stream_chat(
        self, *, model: str, message: str, options: dict | None = None
    ) -> AsyncIterator[str]:
        """Stream tokens from Ollama's /api/generate. Falls back to a single
        notice chunk if Ollama isn't running OR the requested model isn't
        pulled locally, so the rest of the pipeline (cost meter, WS framing)
        is still exercisable without a working local model.

        Routed through the AirLLM-pattern scheduler (airllm_scheduler.py):
        the actual HTTP call to Ollama only starts once a concurrency-budget
        slot is free, and `options` is clamped to the scheduler's num_ctx
        memory budget before being sent — bounding resident KV-cache memory
        per request rather than trusting Ollama's (often larger) default,
        the same governing idea AirLLM applies to resident layer weights."""
        scheduler = get_scheduler()
        budgeted_options = scheduler.budgeted_options(options)

        async def _do_stream_chat() -> AsyncIterator[str]:
            payload = {
                "model": model,
                "prompt": message,
                "stream": True,
                "options": budgeted_options,
            }
            # A flat 30s httpx timeout applies to EVERY read on the stream,
            # including the gap before the first token — but that gap is
            # real prompt-processing/prefill time on a local model, which
            # legitimately exceeds 30s for a substantial prompt on CPU/
            # modest-GPU hardware (measured: a ~30-word prompt to gemma4:e2b
            # took >30s to first token here). The old flat timeout turned
            # "the model is still thinking" into a false "Ollama is not
            # reachable" — connect timeout stays tight (Ollama not running
            # IS still a fast, real failure), but the read timeout is
            # generous, since a slow token stream is not a connectivity
            # failure the moment it happens.
            timeout = httpx.Timeout(connect=5.0, read=300.0, write=30.0, pool=30.0)
            try:
                async with httpx.AsyncClient(timeout=timeout) as client, client.stream(
                    "POST", f"{self.base_url}/api/generate", json=payload
                ) as resp:
                    async for line in resp.aiter_lines():
                        if not line:
                            continue
                        chunk = json.loads(line)
                        if "error" in chunk:
                            from ollama_setup import friendly_error

                            err_code, err_text = friendly_error(str(chunk["error"]), model)
                            hint = (
                                f" Run `ollama pull {model}` or install it from the Marketplace."
                                if err_code == "model_not_found"
                                else ""
                            )
                            yield f"[catalase] {err_text}{hint}"
                            return
                        token = chunk.get("response", "")
                        if token:
                            yield token
                        if chunk.get("done"):
                            break
            except httpx.ConnectError:
                yield f"[catalase] {_unreachable_message()}"
            except httpx.TimeoutException:
                yield (
                    f"[catalase] {model} did not respond within 5 minutes — the model may be "
                    "overloaded or too large for this machine's memory. Try a smaller model "
                    "or close other applications."
                )

        async for token in scheduler.run(_do_stream_chat):
            yield token

    async def delete_model(self, model: str) -> dict:
        """Removes a locally-pulled model via Ollama's real DELETE /api/delete
        endpoint. Returns a small status dict rather than raising, so the
        caller (the Marketplace panel's Delete button) can show a clean
        error message instead of a raw traceback for the common case of
        Ollama being offline or the tag already gone."""
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.request(
                    "DELETE", f"{self.base_url}/api/delete", json={"model": model}
                )
                if resp.status_code == 404:
                    return {"status": "error", "error": f"'{model}' is not installed."}
                resp.raise_for_status()
                return {"status": "deleted"}
        except (httpx.ConnectError, httpx.TimeoutException):
            return {"status": "error", "error": "Ollama is not reachable at localhost:11434."}
        except httpx.HTTPStatusError as exc:
            return {"status": "error", "error": f"Ollama returned {exc.response.status_code}."}

    async def pull_model(self, model: str) -> AsyncIterator[dict]:
        """Streams Ollama's own /api/pull progress events (spec: 'in-IDE
        model pull UI'). Yields the raw decoded JSON per line — Ollama's
        pull progress shape (status/completed/total) is already reasonable
        to show directly, no need to reshape it.

        Cancellation: Ollama has no dedicated "cancel a pull" endpoint — the
        documented way to stop one is to close the client connection, which
        the daemon detects and aborts server-side. When the caller (the
        renderer's Marketplace panel, via a Cancel button) aborts its fetch,
        FastAPI cancels this generator's task; the `async with` here must
        actually be inside the try so that cancellation unwinds through it
        and closes the httpx stream/connection deterministically, rather
        than leaving Ollama believing a client is still reading and
        continuing to pull in the background — a real bug if it happened,
        since it would burn bandwidth and disk for a download the user
        explicitly stopped watching."""
        from ollama_setup import friendly_error

        payload = {"model": model, "stream": True}
        try:
            async with httpx.AsyncClient(timeout=None) as client, client.stream(
                "POST", f"{self.base_url}/api/pull", json=payload
            ) as resp:
                if resp.status_code >= 400:
                    body = (await resp.aread()).decode("utf-8", "replace")
                    code, message = friendly_error(body, model)
                    yield {"status": "error", "code": code, "error": message}
                    return
                lines = resp.aiter_lines().__aiter__()
                while True:
                    try:
                        line = await asyncio.wait_for(lines.__anext__(), timeout=PULL_STALL_SECONDS)
                    except StopAsyncIteration:
                        break
                    except asyncio.TimeoutError:
                        # Leaving the `async with` closes the connection, which
                        # is also how Ollama learns to abort the pull.
                        yield {
                            "status": "error",
                            "code": "stalled",
                            "error": (
                                f"No download progress for {int(PULL_STALL_SECONDS)}s, so the install of "
                                f"{model} was stopped. Check your connection and free disk space, "
                                "or pick a smaller model, then try again."
                            ),
                        }
                        return
                    if not line:
                        continue
                    event = json.loads(line)
                    if "error" in event and "code" not in event:
                        code, message = friendly_error(str(event["error"]), model)
                        event = {**event, "status": "error", "code": code, "error": message}
                    yield event
        except httpx.ConnectError:
            yield {"status": "error", "code": "ollama_not_running", "error": _unreachable_message()}
        except httpx.TimeoutException:
            yield {
                "status": "error",
                "code": "timeout",
                "error": "Ollama did not respond. It may be overloaded; try again in a moment.",
            }
        except (httpx.ReadError, httpx.RemoteProtocolError) as exc:
            yield {
                "status": "error",
                "code": "connection_lost",
                "error": f"The connection to Ollama dropped mid-download ({type(exc).__name__}). "
                "Ollama may have crashed or run out of memory; restart it and retry.",
            }
        except asyncio.CancelledError:
            # The `async with` blocks above have already closed the
            # stream/client by now; propagate so the StreamingResponse task
            # actually finishes instead of becoming a zombie.
            raise
