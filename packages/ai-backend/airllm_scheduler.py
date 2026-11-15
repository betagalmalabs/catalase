"""AirLLM-pattern memory-budgeted scheduler for local Ollama inference.

AirLLM's actual technique (layer-by-layer weight streaming: load one
transformer layer from disk into VRAM/RAM, run it, discard it, load the
next) is implemented at a level Catalase doesn't own — Ollama already
mmaps quantized GGUF weights and streams them through llama.cpp's own
layer-execution loop, and there is no raw safetensors/PyTorch model file
here to hook a from-scratch layer-swapper into (Gemma4 exists only as an
Ollama-managed GGUF blob). Re-implementing AirLLM's literal PyTorch hooks
against a model Ollama already streams would duplicate work Ollama's own
C++ inference engine already does, not add anything.

What we DO adopt is AirLLM's governing PRINCIPLE, applied at the layer we
actually control — the request scheduler in front of Ollama: bound the
resident working set to a fixed budget and stream requests through it
rather than letting concurrent requests fight over unmanaged memory. This
module is that scheduler:

  - MAX_CONCURRENT_INFERENCE caps how many chat/completion requests may be
    IN FLIGHT against Ollama at once, queuing the rest — the same shape as
    AirLLM bounding resident layers instead of resident requests.
  - Each request's Ollama call is (re)configured with num_gpu / num_ctx
    options sized to a memory BUDGET rather than Ollama's defaults, so one
    heavy request can't silently balloon past what the machine can hold
    (the parametrized-budget idea AirLLM applies per-layer, applied here
    per-request).
  - Queue depth and active-request count are exposed so the app can show
    real backpressure ("2 requests queued, waiting for a slot") instead of
    silently degrading or OOMing.

This is honest about what it is: a resource-governor for an existing
inference engine, built in AirLLM's spirit, not a reimplementation of
AirLLM's disk-layer-streaming mechanism itself.
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass

# Conservative default: most consumer machines running Catalase alongside
# an IDE + browser can comfortably sustain one resident inference pass at
# a time without swapping; a second concurrent request queues rather than
# doubling resident model memory. Configurable per-instance via
# AirLLMScheduler(max_concurrent=...) for machines known to have headroom.
DEFAULT_MAX_CONCURRENT = 1

# num_ctx bounds the KV-cache's resident memory (the biggest per-request
# variable cost after the weights themselves, which Ollama keeps resident
# across requests once loaded). Sized down from Ollama's often-larger
# default to keep one request's worst case bounded and predictable rather
# than growing to fill whatever the model's trained context window is.
DEFAULT_NUM_CTX_BUDGET = 4096


@dataclass
class SchedulerStats:
    active: int = 0
    queued: int = 0
    completed: int = 0
    total_wait_seconds: float = 0.0


class AirLLMScheduler:
    """Gates concurrent Ollama requests to a fixed budget, AirLLM-style:
    bound the resident working set, queue the rest, never let concurrent
    demand silently exceed what the machine can actually hold resident."""

    def __init__(
        self,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        num_ctx_budget: int = DEFAULT_NUM_CTX_BUDGET,
    ) -> None:
        if max_concurrent < 1:
            raise ValueError("max_concurrent must be >= 1")
        self.max_concurrent = max_concurrent
        self.num_ctx_budget = num_ctx_budget
        self._semaphore = asyncio.Semaphore(max_concurrent)
        self._stats = SchedulerStats()
        self._lock = asyncio.Lock()

    async def stats(self) -> dict:
        async with self._lock:
            return {
                "active": self._stats.active,
                "queued": self._stats.queued,
                "completed": self._stats.completed,
                "max_concurrent": self.max_concurrent,
                "num_ctx_budget": self.num_ctx_budget,
                "avg_wait_seconds": (
                    self._stats.total_wait_seconds / self._stats.completed
                    if self._stats.completed
                    else 0.0
                ),
            }

    def budgeted_options(self, requested_options: dict | None = None) -> dict:
        """Merges caller-requested Ollama options with the scheduler's
        memory budget. The budget WINS on num_ctx (that's the whole point —
        an unbounded per-request context size defeats the budget), but
        other caller options (temperature, etc.) pass through untouched."""
        options = dict(requested_options or {})
        options["num_ctx"] = min(
            options.get("num_ctx", self.num_ctx_budget), self.num_ctx_budget
        )
        return options

    async def run(self, coro_factory):
        """Runs an async generator factory under the concurrency gate,
        tracking queue depth/active count/wait time for observability.
        coro_factory is a zero-arg callable returning an async generator
        (matches OllamaClient.stream_chat's shape) so the actual Ollama
        call only starts once a budget slot is acquired, not before."""
        enter_time = time.monotonic()
        async with self._lock:
            self._stats.queued += 1
        try:
            async with self._semaphore:
                async with self._lock:
                    self._stats.queued -= 1
                    self._stats.active += 1
                wait_seconds = time.monotonic() - enter_time
                try:
                    async for item in coro_factory():
                        yield item
                finally:
                    async with self._lock:
                        self._stats.active -= 1
                        self._stats.completed += 1
                        self._stats.total_wait_seconds += wait_seconds
        except asyncio.CancelledError:
            async with self._lock:
                if self._stats.queued > 0:
                    self._stats.queued -= 1
            raise


# Module-level singleton: one scheduler governs all local-inference traffic
# through this ai-backend process, mirroring AirLLM's single governing
# memory budget for one model rather than a budget per caller.
_default_scheduler: AirLLMScheduler | None = None


def get_scheduler() -> AirLLMScheduler:
    global _default_scheduler
    if _default_scheduler is None:
        _default_scheduler = AirLLMScheduler()
    return _default_scheduler
