"""Catalase AI backend — FastAPI sidecar process.

Owns all AI orchestration: task classification, hybrid routing, cost tracking,
repo-map / VCM generation, and PMP memory. Talks to the Electron renderer
(apps/desktop) over a single WebSocket at ws://localhost:7432 per the IPC
contract in Catalase_IDE_Spec.pdf Section 13.2.
"""
from __future__ import annotations

import contextlib
import os
import sys

# Must run before litellm (and therefore tiktoken) is imported anywhere
# below. In a PyInstaller-frozen build, tiktoken's default cache dir
# (tempdir/data-gym-cache) is empty and it normally downloads the
# cl100k_base encoding from the network on first use — unacceptable for a
# packaged desktop app that should work offline immediately after install.
# build_assets/tiktoken_cache/ is pre-populated at packaging time (see
# packages/ai-backend/build_ai_backend.py) and bundled into the frozen
# exe; sys._MEIPASS is PyInstaller's extraction dir at runtime, absent
# when running from source (dev/tests), where the real network-backed
# cache is used instead — no behavior change there.
if hasattr(sys, "_MEIPASS"):
    os.environ.setdefault("TIKTOKEN_CACHE_DIR", os.path.join(sys._MEIPASS, "tiktoken_cache"))

import asyncio
import json
import logging
import signal
import threading
import time
from collections.abc import AsyncIterator
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

import local_inference
import ollama_registry
import ollama_setup
from agent_tools import (
    KNOWN_TOOL_NAMES,
    TOOL_DEFINITIONS,
    classify_tool_call_risk,
    execute_tool_call,
    resolve_within_workspace,
    undo_tool_call,
)
from backend_auth import (
    BackendTokenMiddleware,
    configured_host,
    configured_port,
    is_loopback_host,
    publish_token_when_serving,
)
from claude_code_cli import MODEL_ID as CLAUDE_CODE_CLI_MODEL_ID
from claude_code_cli import CliStatus
from claude_code_cli import auth_logout as claude_code_cli_auth_logout
from claude_code_cli import detect as claude_code_cli_detect
from claude_code_cli import install as claude_code_cli_install
from claude_code_cli import stream_agent_chat as claude_code_cli_stream_agent_chat
from claude_code_cli import stream_chat as claude_code_cli_stream_chat
from coding_plan_providers import CODING_PLAN_PROVIDERS
from coding_plan_providers import detect_all as coding_plan_detect_all
from coding_plan_providers import stream_cli_chat as coding_plan_stream_cli_chat
from completion import DEFAULT_MODEL as COMPLETION_DEFAULT_MODEL
from completion import LATENCY_EXPECTATIONS as COMPLETION_LATENCY_EXPECTATIONS
from completion import complete as complete_inline
from cost_tracker import CostTracker
from entitlements import probe_entitlement
from errors import LocalBackendError, classify_exception
from litellm_adapter import (
    EFFORT_CAPABLE_MODEL_PREFIXES,
    THINKING_CAPABLE_MODEL_PREFIXES,
    VALID_EFFORT_LEVELS,
    is_local_model,
    preload_litellm,
    provider_for_model,
    resolve_zhipu_key_and_base,
    stream_completion_with_fallback,
    test_key,
)
from litellm_adapter import _build_user_content
from litellm_adapter import agent_completion as _litellm_agent_completion
from marketplace import CATALOG as MARKETPLACE_CATALOG
from marketplace import find_model_by_id as marketplace_find_model_by_id
from marketplace import list_models as marketplace_list_models
from marketplace import listing_to_dict as marketplace_listing_to_dict
from marketplace import load_custom_catalog, save_custom_catalog
from mcp_client import get_mcp_manager
from mcp_client import load_server_configs as load_mcp_server_configs
from model_catalog import get_catalog as get_model_catalog
from model_catalog import get_catalog_version as get_model_catalog_version
from ollama_client import OllamaClient
from openrouter_discovery import get_openrouter_models
from pmp_store import PMPStore
from provider_discovery import discover_provider_models
from repo_map import RepoMap, build_project, update_file
from router import LOCAL_FALLBACK_MODEL, HybridRouter
from startup_tiers import startup_tiers
from system_profile import detect_hardware

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("catalase.ai-backend")

app = FastAPI(title="Catalase AI Backend")

# Added before CORS so CORS wraps it (Starlette: last added = outermost) --
# see backend_auth.py for why every request needs the token.
app.add_middleware(BackendTokenMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Coding-plan CLIs other than Anthropic's (which has its own richer
# stream-json adapter). Their provider id doubles as the model id, so a
# chat request naming one dispatches straight to the subprocess adapter.
CLI_CODING_PLAN_MODEL_IDS = {
    p.id for p in CODING_PLAN_PROVIDERS
    if p.auth_kind == "cli" and p.implemented and p.id != CLAUDE_CODE_CLI_MODEL_ID
}

# How many prior turns to thread into a chat request. Enough for ordinary
# follow-ups ("now make it async") to resolve, small enough that a long
# session doesn't push the actual code out of the context window.
CHAT_HISTORY_TURNS = 6

router = HybridRouter()
ollama = OllamaClient()


async def agent_completion(*, model: str, messages: list[dict], tools: list[dict], **kwargs) -> dict:
    """litellm_adapter.agent_completion, except that a local model is served by
    whichever backend Settings selects. Ollama keeps the full path (including
    tool calls). llama.cpp answers through local_inference.complete_chat, which
    describes the tools in the prompt and parses the model's reply (a model that
    does not follow the format simply answers in text)."""
    if not is_local_model(model):
        return await _litellm_agent_completion(model=model, messages=messages, tools=tools, **kwargs)
    decision = await local_inference.choose_backend(ollama, model.removeprefix("ollama/"))
    if decision.backend == local_inference.BACKEND_OLLAMA:
        return await _litellm_agent_completion(model=model, messages=messages, tools=tools, **kwargs)
    if decision.backend == local_inference.BACKEND_ERROR:
        raise LocalBackendError("LOCAL_BACKEND_ERROR", decision.reason, "Check Settings > Local inference backend.")
    return await local_inference.complete_chat(ollama, model=model.removeprefix("ollama/"), messages=messages, tools=tools)


# Periodic Marketplace catalog refresh (new background task -- no existing
# scheduler/cron infrastructure to extend in this backend; a Playwright
# validation this session confirmed zero refresh mechanism existed at all,
# automatic or manual). Runs once at startup (so a fresh install doesn't
# wait a full interval for its first discovered entries) then every
# MARKETPLACE_REFRESH_INTERVAL_SECONDS. Failures are logged and swallowed,
# never crash the backend -- a stale/missing catalog cache degrades
# list_models() to curated-only (see marketplace.py's _discovered_models()),
# which is a correct, safe fallback, not a broken state.
MARKETPLACE_REFRESH_INTERVAL_SECONDS = 24 * 60 * 60


async def _marketplace_refresh_loop() -> None:
    from model_discovery import refresh_catalog

    # Queue behind the Settings/Ollama tier so a cold start spends its first
    # seconds on what the user can see (see startup_tiers.py).
    await startup_tiers.wait_for("settings")
    while True:
        try:
            await refresh_catalog(MARKETPLACE_CATALOG)
        except Exception:
            logger.exception("[marketplace] periodic catalog refresh failed")
        await asyncio.sleep(MARKETPLACE_REFRESH_INTERVAL_SECONDS)


# The token file is written once the port answers with this process's
# token accepted -- see publish_token_when_serving. Not under pytest: a
# TestClient fires startup hooks too, and must not touch a real backend's
# file.
_token_publish_task: asyncio.Task | None = None


@app.on_event("startup")
async def _publish_backend_token() -> None:
    global _token_publish_task
    if "pytest" not in sys.modules:
        _token_publish_task = asyncio.create_task(publish_token_when_serving(host=configured_host(), port=configured_port()))


@app.get("/auth/check", include_in_schema=False)
async def auth_check() -> Response:
    """Answers 204 to a request that passed BackendTokenMiddleware (anything
    else is 401 before it gets here). publish_token_when_serving probes this
    to confirm the server on the port is this process."""
    return Response(status_code=204)


_background_tasks: set[asyncio.Task] = set()


def _warm_hardware_profile() -> None:
    detect_hardware()


def _warm_custom_catalog() -> None:
    load_custom_catalog()


async def _warm_ollama() -> None:
    # Reachability only: list_models() already degrades to [] when Ollama is
    # not running, so this never fails the tier -- it just primes the
    # connection the Settings panel is about to use.
    await ollama.list_models()


startup_tiers.register("settings", "hardware-profile", _warm_hardware_profile)
startup_tiers.register("settings", "custom-catalog", _warm_custom_catalog)
startup_tiers.register("settings", "ollama", _warm_ollama)
startup_tiers.register("full", "litellm", preload_litellm)


@app.on_event("startup")
async def _start_tiered_warmup() -> None:
    if "pytest" in sys.modules:
        startup_tiers.skip_all()  # tests exercise endpoints directly; no background warm-up
        return
    task = asyncio.create_task(startup_tiers.run())
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


@app.on_event("startup")
async def _start_marketplace_refresh_loop() -> None:
    # Keep a strong reference: the event loop only holds tasks weakly, so an
    # unreferenced task can be garbage-collected mid-run.
    task = asyncio.create_task(_marketplace_refresh_loop())
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


# Bug B9: matplotlib's one-time import + first-render cost (measured
# 0.8-1.2s import/backend-init + 0.3-0.4s first savefig on dev hardware, up
# to 4.5-6.8s reported on slower hardware) used to land entirely on the
# FIRST real VCM snapshot for a project -- which is exactly the snapshot
# most likely to happen right at quit (a session's first close is typically
# also its first snapshot), so it routinely blew past main.js's
# VCM_SNAPSHOT_GRACE_MS quit-latency budget. Paying that cost here instead,
# once, in the background right after startup (not blocking /health or any
# real request), means every REAL snapshot request -- including the very
# first one for a project -- hits the fast warm path.
#
# The background task alone doesn't close the gap: /health returns 200 the
# instant the event loop is serving requests, which can be well before this
# task finishes (warm-up is itself ~1-2s of import+savefig work). A real
# snapshot request landing in that window would otherwise race the warm-up
# and pay the cold cost itself. _vcm_warm_up_task is kept so vcm_snapshot()
# below can await it -- a no-op once warm-up has already finished, and still
# non-blocking for every other endpoint since only the snapshot path awaits it.
_vcm_warm_up_task: asyncio.Task | None = None


@app.on_event("startup")
async def _warm_up_vcm_matplotlib() -> None:
    async def _warm_up() -> None:
        from vcm_engine import warm_up_matplotlib

        await startup_tiers.wait_for("settings")
        await asyncio.to_thread(warm_up_matplotlib)

    global _vcm_warm_up_task
    _vcm_warm_up_task = asyncio.create_task(_warm_up())


# Kept in sync with apps/desktop/package.json's "version" by hand at release
# time (same manual-sync discipline already used elsewhere in this repo,
# e.g. cost_tracker.py's PRICE_PER_1K_TOKENS table) -- there is no shared
# build step between the two yet. Exists so /health can answer "which build
# is this," not just "is something listening" (see the long comment on
# reclaimStalePort in apps/desktop/main/aiBackend.js for why this matters:
# that function used to treat ANY healthy response on port 7432 as
# equivalent, with no way to tell a fresh install's backend apart from a
# stale orphaned process left over from a PREVIOUS install -- a user who
# installed a new version could silently keep talking to the old one
# forever, with nothing on screen to suggest why newer fixes didn't apply).
BACKEND_VERSION = "1.0.0-alpha.6"

# Chat/`/remember`/history with NO folder open (new in 1.0.22): previously
# every one of these required a real workspace root, since _get_pmp_store()
# always built a path under it -- send a chat message with no folder open
# and every slash command that touches the PMP store ("Open a folder
# first...") refused, and there was no way to just talk to Catalase without
# picking a project first. Matches how VS Code/Cursor and Claude/ChatGPT
# desktop all treat "no folder" as a first-class state with its own global
# history, not a degraded one. GLOBAL_WORKSPACE_ROOT is a sentinel the
# renderer sends as `root` instead of a real path when getWorkspaceRoot()
# is null; _get_pmp_store()/_normalize_root() below special-case it to
# store under CATALASE_GLOBAL_DATA_DIR (passed in by Electron as an env var,
# pointed at app.getPath('userData') -- see aiBackend.js) instead of
# resolving it as a filesystem path, which it deliberately is not.
GLOBAL_WORKSPACE_ROOT = "__catalase_global__"


# Conversation retention (1.0.22): read once at process startup (see
# aiBackend.js's env wiring -- CATALASE_HISTORY_RETENTION_DAYS, sourced from
# Settings-configurable preferencesStore.history.retentionDays, JSON-encoded
# since env vars are always strings and `null` ("keep forever") must decode
# to a real None, not the truthy string "null"). Applied identically to the
# global store and every per-project store the moment each one is first
# opened this run (see _get_pmp_store below) -- not a background timer, just
# a one-time check per store per launch, cheap enough not to need one.
def _history_retention_days() -> float | None:
    raw = os.environ.get("CATALASE_HISTORY_RETENTION_DAYS")
    if raw is None:
        return 90.0  # dev-mode fallback -- matches preferencesStore.js's own DEFAULTS.history.retentionDays
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return 90.0


def _global_data_dir() -> Path:
    # CATALASE_GLOBAL_DATA_DIR is set by aiBackend.js in a packaged build,
    # pointed at Electron's app.getPath('userData') -- the standard
    # per-OS app-data location every other Electron app already uses for
    # exactly this (logs, global state unrelated to any one project).
    # Falls back to a local dir when unset (dev mode, where nothing sets
    # it, and tests) so global-chat/global-history code paths work
    # identically in both, just writing somewhere dev-appropriate instead
    # of the real installed app's data dir.
    configured = os.environ.get("CATALASE_GLOBAL_DATA_DIR")
    base = Path(configured) if configured else Path(__file__).resolve().parent / ".catalase_global_dev"
    base.mkdir(parents=True, exist_ok=True)
    return base


@app.get("/health")
async def health() -> dict:
    """Liveness. Answers as soon as the server is up -- before the Settings
    and heavy tiers have warmed -- so `status`/`version` keep their meaning
    for older callers, and `phase`/`tiers` say how far warm-up has got."""
    snap = startup_tiers.snapshot()
    return {"status": "ok", "version": BACKEND_VERSION, "phase": snap["phase"], "tiers": snap["tiers"]}


@app.get("/startup/status")
async def startup_status() -> dict:
    """Per-step warm-up detail (timings, failures) for diagnostics."""
    return startup_tiers.snapshot()


@app.post("/startup/retry")
async def startup_retry() -> dict:
    """Recovery: re-run any warm-up step that failed. Never required for
    correctness -- every feature also initialises lazily on first use."""
    return await startup_tiers.retry_failed()


@app.post("/shutdown")
async def shutdown() -> dict:
    """Ask this process to exit cleanly. Called by the desktop app's
    before-quit handler (apps/desktop/main/aiBackend.js).

    Why this exists rather than the app just killing the process: the frozen
    binary is a PyInstaller *onefile* build, whose bootloader unpacks itself
    into a %TEMP%\\_MEI<random> directory and only removes that directory when
    it exits cleanly. Force-killing it strands ~150MB of temp files per exit
    -- a tester measured 27.4GB accumulated, twice filling the disk. Exiting
    on our own terms lets the bootloader do its own cleanup.

    SIGTERM is raised (rather than os._exit) so uvicorn runs its normal
    shutdown: in-flight requests finish and lifespan handlers fire, instead of
    the process vanishing mid-write and risking a torn SQLite session file.
    The app still force-kills the tree if this doesn't land within a few
    seconds, so a wedged process can't block quit.

    Reachable only from loopback -- the server binds 127.0.0.1, never 0.0.0.0.
    """
    def _terminate() -> None:
        signal.raise_signal(signal.SIGTERM)

    # Deferred a beat so this response is actually flushed to the caller
    # before the process starts tearing itself down.
    threading.Timer(0.15, _terminate).start()
    return {"status": "shutting-down"}


@app.get("/effort-levels")
async def effort_levels() -> dict:
    """Effort-level picker (Claude Code VS Code extension parity gap): the
    renderer's model selector calls this to know whether the currently
    selected model should show the Effort row at all, rather than
    duplicating litellm_adapter.py's capability list client-side. Also
    carries thinking_capable_prefixes (Claude extended thinking) in the same
    response to avoid a second round-trip for a second small capability
    list — both are read by the same "+" menu render pass."""
    return {
        "levels": list(VALID_EFFORT_LEVELS),
        "capable_model_prefixes": list(EFFORT_CAPABLE_MODEL_PREFIXES),
        "thinking_capable_prefixes": list(THINKING_CAPABLE_MODEL_PREFIXES),
    }


@app.get("/ollama/models")
async def list_ollama_models() -> dict:
    # Ollama's own list normally; the GGUFs llama.cpp can run when Ollama is
    # down (auto) or llama.cpp is forced -- see local_inference.effective_models.
    models = await local_inference.effective_models(ollama)
    return {"models": models}


@app.get("/ollama/status")
async def ollama_status() -> dict:
    """First-run / health state for local models: not_installed, not_running,
    no_models or ready, plus a hardware-appropriate model to offer when the
    list is empty. Never raises -- an unreachable Ollama is a state, not an
    error, so the desktop UI can always render guidance."""
    status = await ollama_setup.get_status(ollama)
    # llama.cpp can serve Ollama's downloaded GGUFs without the daemon, so a
    # machine with it set up is not "unusable" just because Ollama is absent.
    local = local_inference.summary()
    status["backend_preference"] = local["preference"]
    status["llamacpp"] = {
        "usable": local["llamacpp_usable"],
        "gguf_model_count": local["gguf_model_count"],
        "gguf_models": [m["tag"] for m in local["gguf_models"]],
    }
    status["fallback_ready"] = bool(
        status["state"] != ollama_setup.STATE_READY
        and local["preference"] != "ollama"
        and local["llamacpp_usable"]
        and local["gguf_model_count"] > 0
    )
    # llama.cpp is set up but has nothing to run (and Ollama cannot help): offer
    # a direct download that needs no Ollama.
    status["llamacpp_needs_model"] = bool(
        status["state"] != ollama_setup.STATE_READY
        and local["preference"] != "ollama"
        and local["llamacpp_usable"]
        and local["gguf_model_count"] == 0
    )
    if status["llamacpp_needs_model"] or status["state"] in (ollama_setup.STATE_NO_MODELS, ollama_setup.STATE_READY):
        try:
            status["recommended"] = ollama_setup.recommend_model()
        except Exception:
            status["recommended"] = None
    return status


@app.post("/ollama/start")
async def ollama_start() -> dict:
    """Starts an installed-but-stopped Ollama daemon (`ollama serve`)."""
    return await ollama_setup.start_daemon(ollama)


@app.get("/ollama/preflight")
async def ollama_preflight(model: str) -> dict:
    """Disk/RAM verdict for pulling `model`, without starting the download."""
    return ollama_setup.preflight_pull(model)


async def _guarded_pull(tag: str, *, force: bool, allow_override: bool = True) -> AsyncIterator[dict]:
    """Shared by /ollama/pull and the Marketplace install route: refuse a
    doomed pull up front with a reason, then stream progress as usual.
    `allow_override=False` (the Marketplace) makes a RAM refusal final: the
    `force` flag is ignored and the event never advertises an override.

    The install goes through Ollama's daemon, or -- when the backend choice
    says llama.cpp, or Auto with Ollama not running -- is downloaded directly
    into Catalase's own model folder, so llama.cpp works without Ollama."""
    force = force and allow_override
    backend = await local_inference.choose_pull_backend(ollama)
    target_dir = None
    if backend == local_inference.BACKEND_LLAMACPP:
        if not local_inference.llamacpp_usable():
            yield {
                "status": "error",
                "code": "llamacpp_not_set_up",
                "error": "llama.cpp is selected but not set up yet. Install llama-cpp-python in Settings > "
                "Local inference backend, or switch the backend to Auto or Ollama.",
            }
            return
        target_dir = ollama_registry.own_models_dir()
    else:
        status = await ollama_setup.get_status(ollama)
        if not status["running"]:
            code = "ollama_not_running" if status["installed"] else "ollama_not_installed"
            yield {
                "status": "error",
                "code": code,
                "error": status["message"],
                "download_url": status["download_url"],
            }
            return
    verdict = ollama_setup.preflight_pull(tag, target_dir=target_dir)
    if verdict["level"] == "block" and not (force and verdict["can_override"]):
        yield {
            "status": "error",
            "code": verdict["code"],
            "error": verdict["message"],
            "can_override": verdict["can_override"] and allow_override,
            "preflight": verdict,
        }
        return
    if verdict["level"] == "warn":
        yield {"status": "warning", "code": verdict["code"], "message": verdict["message"]}
    stream = ollama_registry.pull(tag) if backend == local_inference.BACKEND_LLAMACPP else ollama.pull_model(tag)
    async for progress in stream:
        yield progress


@app.get("/models/catalog")
async def list_model_catalog() -> dict:
    """Return the merged model catalog (baseline + remote when configured).
    Groups models by provider for the frontend model selector. For 0.0.3-alpha
    the remote URL is unset so this always serves the bundled baseline."""
    models = await get_model_catalog()
    return {
        "models": models,
        "catalog_version": get_model_catalog_version(),
    }


@app.post("/models/catalog/refresh")
async def refresh_model_catalog() -> dict:
    """Force a re-fetch of the remote catalog (no-op when remote URL is
    unset — returns baseline immediately). The 'Refresh models' button in
    Settings calls this."""
    models = await get_model_catalog(force_refresh=True)
    return {
        "models": models,
        "catalog_version": get_model_catalog_version(),
    }


@app.get("/entitlements/status")
async def get_entitlement_status(slug: str, api_key: str | None = None) -> dict:
    """Probe whether the user is entitled to a paid add-on model.

    Returns { slug, entitled (bool|null), balance (float|null), unit, purchase_url }.
    `entitled: null` means unknown (vendor API not yet public or unreachable) —
    the UI shows the 'Purchase credits' modal but lets the user proceed.
    Results are cached for 5 minutes to avoid hammering the vendor.

    `api_key` is the vendor key for the slug's provider, passed in by the
    renderer (which already has the key via settings:getKeyForRequest IPC).
    When omitted the probe still runs but cannot authenticate."""
    api_keys: dict[str, str] = {}
    if api_key:
        # Map slug → provider so the probe can find the key.
        if slug.startswith("anthropic-"):
            api_keys["anthropic"] = api_key
        elif slug.startswith("openai-"):
            api_keys["openai"] = api_key
        elif slug.startswith("google-"):
            api_keys["google"] = api_key
    status = await probe_entitlement(slug, api_keys)
    return {
        "slug": status.slug,
        "entitled": status.entitled,
        "balance": status.balance,
        "unit": status.unit,
        "purchase_url": status.purchase_url,
        **({"error": status.error} if status.error else {}),
    }


@app.get("/ollama/scheduler-stats")
async def ollama_scheduler_stats() -> dict:
    """Real-time view into the AirLLM-pattern concurrency scheduler
    (airllm_scheduler.py) gating local Ollama requests: active/queued
    request counts, the concurrency and num_ctx memory budgets in effect,
    and average queue wait — lets the app show real backpressure ("2
    requests queued") instead of silently degrading under concurrent load."""
    from airllm_scheduler import get_scheduler

    return await get_scheduler().stats()


@app.get("/system/inference-backend")
async def get_inference_backend_status() -> dict:
    """Local inference backend status for Settings > Local inference
    backend: whether llama.cpp (llamacpp_client.py — real layer-by-layer
    GGUF placement, CPU RAM first then VRAM) is actually usable right now,
    the hardware-based auto-detect recommendation (should_prefer_llamacpp),
    and the recommended quantization tier for the detected RAM.

    Real distinction the UI needs (found 2026-09-14): a packaged
    ai-backend.exe is a frozen PyInstaller binary with its own sealed
    Python environment -- `import llama_cpp` can NEVER succeed there no
    matter what the user installs on their system, so `available_in_process`
    reports that honestly and is normally False in a packaged build. The
    real path for a packaged install is `external_interpreter_configured`:
    the user points Settings at a real Python interpreter (system Python or
    a venv) that has llama-cpp-python installed, and inference runs there
    via subprocess (llamacpp_external.py) instead. `usable` is the actual
    "can this feature run right now" answer the UI should gate on."""
    from llamacpp_client import (
        get_external_interpreter,
        is_available,
        is_frozen,
        is_usable,
        recommended_quantization,
        should_prefer_llamacpp,
    )

    profile = detect_hardware()
    return {
        "available_in_process": is_available(),
        "is_frozen_build": is_frozen(),
        "external_interpreter": get_external_interpreter(),
        "usable": is_usable(),
        # Back-compat key some earlier UI code may still read.
        "llamacpp_available": is_usable(),
        "recommended_backend": "llamacpp" if should_prefer_llamacpp(profile) else "ollama",
        "recommended_quantization": recommended_quantization(profile),
        **{k: v for k, v in local_inference.summary().items() if k != "llamacpp_usable"},
        "hardware": {
            "total_ram_gb": profile.total_ram_gb,
            "available_ram_gb": profile.available_ram_gb,
            "gpu_name": profile.gpu_name,
            "total_vram_gb": profile.total_vram_gb,
            "available_vram_gb": profile.available_vram_gb,
        },
    }


@app.post("/system/inference-backend/preference")
async def set_inference_backend_preference(request: Request) -> dict:
    """Settings > Local inference backend: auto | ollama | llamacpp."""
    from llamacpp_client import BACKEND_CHOICES, set_backend_preference

    body = await request.json()
    choice = body.get("preference")
    if choice not in BACKEND_CHOICES:
        raise HTTPException(status_code=400, detail=f"preference must be one of {list(BACKEND_CHOICES)}.")
    set_backend_preference(choice)
    return {"ok": True, "preference": choice}


@app.get("/system/inference-backend/interpreter-candidates")
async def get_interpreter_candidates() -> dict:
    """Best-effort suggestions for Settings' "External Python interpreter"
    field -- never auto-applied, the user must explicitly confirm one
    (running an arbitrary interpreter found on PATH without consent would
    be a real trust boundary to cross silently)."""
    from llamacpp_external import default_interpreter_candidates

    return {"candidates": default_interpreter_candidates()}


@app.post("/system/inference-backend/interpreter")
async def set_interpreter(request: Request) -> JSONResponse:
    """Set (or clear, with interpreter_path=null) the external interpreter
    used for the packaged-app llama.cpp path. Verifies it for real before
    saving -- actually spawns the interpreter and asks it to import
    llama_cpp, rather than trusting a path string alone."""
    from llamacpp_client import set_external_interpreter
    from llamacpp_external import check_interpreter, resolve_interpreter_path

    body = await request.json()
    interpreter_path = body.get("interpreter_path")
    if not interpreter_path:
        set_external_interpreter(None)
        return JSONResponse({"ok": True, "cleared": True})

    # A folder (e.g. pip's site-packages "Location") resolves to the python.exe that owns it.
    interpreter_path, note = resolve_interpreter_path(interpreter_path)
    ok, error = await check_interpreter(interpreter_path)
    if not ok:
        return JSONResponse({"ok": False, "error": error}, status_code=200)
    set_external_interpreter(interpreter_path)
    return JSONResponse({"ok": True, "interpreter_path": interpreter_path, "note": note})


@app.post("/system/inference-backend/install")
async def install_llama_cpp(request: Request) -> StreamingResponse:
    """Runs `pip install llama-cpp-python` against the given interpreter,
    streaming progress the same way /claude-code-cli/install does (see that
    endpoint's own docstring for the ndjson contract this mirrors) -- POST,
    not GET, since this is a real mutating trigger action, matching
    set_interpreter's own convention rather than the read-oriented
    GET-streaming siblings (/ollama/pull, /claude-code-cli/install) that
    predate this one.

    On success (terminal 'done' event), chains straight into the same
    check_interpreter() + set_external_interpreter() calls set_interpreter()
    above already uses -- a successful install is immediately verified and
    saved with zero extra round trips from the renderer."""
    from llamacpp_client import set_external_interpreter
    from llamacpp_external import check_interpreter, install_llama_cpp_python, resolve_interpreter_path

    body = await request.json()
    interpreter_path = body.get("interpreter_path")
    if not interpreter_path:
        return StreamingResponse(
            iter([json.dumps({"status": "error", "error": "interpreter_path is required."}) + "\n"]),
            media_type="application/x-ndjson",
            status_code=400,
        )
    interpreter_path, _note = resolve_interpreter_path(interpreter_path)

    async def event_stream():
        async for event in install_llama_cpp_python(interpreter_path):
            yield json.dumps(event) + "\n"
            if event.get("status") == "done":
                ok, error = await check_interpreter(interpreter_path)
                if ok:
                    set_external_interpreter(interpreter_path)
                    yield json.dumps({"status": "verified", "ok": True}) + "\n"
                else:
                    yield json.dumps({"status": "verified", "ok": False, "error": error}) + "\n"

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


@app.get("/marketplace/models")
async def marketplace_models(include_hidden: bool = False) -> dict:
    """Curated open-source model catalog with live hardware-fit badges
    (TODO.md Phase 1, "Marketplace: Model Catalog"). Fit is computed fresh
    on every call (not cached) so a badge reflects currently-available
    RAM/VRAM, not just what was free when the sidecar started — see
    system_profile.py's module docstring. Detection failures degrade to
    per-model "unknown" fit rather than a 500, so the catalog always
    renders (TODO.md verification requirement).

    include_hidden=true (the Marketplace panel's "Show hidden (N)" toggle)
    returns every entry regardless of hidden_ids, each carrying its real
    `hidden` flag so the renderer can show an Unhide action for those rows
    specifically rather than a second, separately-fetched list."""
    from llamacpp_client import recommended_quantization

    installed = await local_inference.effective_models(ollama)
    installed_tags = {m.get("name") or m.get("model") for m in installed}
    listings = marketplace_list_models(installed_tags=installed_tags, include_hidden=include_hidden)
    # Quantized-model download suggestions (plan section 3): flags any
    # discovered entry whose GGUF quant tag matches what this machine's
    # hardware actually needs (llamacpp_client.recommended_quantization()),
    # so the renderer can badge it as "recommended for your hardware"
    # instead of an undifferentiated row -- this is the real answer to "I
    # need a smaller quantization" now that local re-quantization
    # (llamacpp_client.ensure_quantized) is a documented dead end.
    recommended_quant = recommended_quantization()
    return {
        "models": [marketplace_listing_to_dict(listing, recommended_quant=recommended_quant) for listing in listings],
        "recommended_quantization": recommended_quant,
    }


@app.post("/marketplace/refresh")
async def marketplace_refresh() -> dict:
    """On-demand catalog refresh (the concrete gap a real Playwright
    validation this session found: no refresh control existed anywhere in
    the Marketplace UI at all). Re-fetches from model_discovery.py's
    sources, re-runs dedup, and overwrites the local cache -- the same work
    the periodic background task (see app startup, below) does on its own
    schedule, exposed here for "I want fresh results right now" instead of
    waiting up to 24h."""
    from model_discovery import refresh_catalog

    discovered = await refresh_catalog(MARKETPLACE_CATALOG)
    return {"ok": True, "discovered_count": len(discovered)}


@app.get("/marketplace/models/{model_id}/install")
async def marketplace_install_model(model_id: str) -> StreamingResponse:
    """Install = the existing Ollama pull flow, addressed by the
    Marketplace's own curated model id rather than a raw Ollama tag, so the
    renderer's Marketplace panel doesn't need to know Ollama tag strings.
    Streams the same newline-delimited JSON progress as /ollama/pull.

    Looks up model_id against list_models()'s FULL merged view (curated +
    discovered + custom), not just the raw curated CATALOG tuple -- a real
    bug found and fixed 2026-09-26: the old raw-CATALOG-only scan meant a
    discovered (HuggingFace) or custom entry could never actually be
    installed via this route, even though it was visibly listed as
    installable in the Marketplace panel."""
    installed = await local_inference.effective_models(ollama)
    installed_tags = {m.get("name") or m.get("model") for m in installed}
    catalog_model = marketplace_find_model_by_id(model_id, installed_tags=installed_tags)
    if catalog_model is None:
        return StreamingResponse(
            iter([json.dumps({"status": "error", "error": f"Unknown marketplace model id '{model_id}'."}) + "\n"]),
            media_type="application/x-ndjson",
            status_code=404,
        )

    async def event_stream():
        # Marketplace installs are never overridable: a model the machine cannot
        # hold in RAM is blocked, not merely warned about.
        async for progress in _guarded_pull(catalog_model.ollama_tag, force=False, allow_override=False):
            yield json.dumps(progress) + "\n"

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


@app.delete("/marketplace/models/installed")
async def marketplace_delete_model(ollama_tag: str) -> dict:
    """Uninstalls a locally-pulled model by its real Ollama tag (not the
    Marketplace catalog id — a tag also covers uncataloged/discovered
    installs, which have no catalog id to look up). Delegates to Ollama's
    own DELETE /api/delete; frees disk space immediately since Ollama
    stores model blobs on delete, not just an index entry."""
    # A model Catalase downloaded itself (llama.cpp, no Ollama) lives in
    # Catalase's own folder; Ollama's folder is never touched from here.
    if ollama_registry.is_own_model(ollama_tag):
        ollama_registry.delete(ollama_tag)
        return {"status": "deleted"}
    result = await ollama.delete_model(ollama_tag)
    if result.get("status") == "error":
        raise HTTPException(status_code=502, detail=result["error"])
    return result


@app.post("/marketplace/custom")
async def marketplace_add_custom(request: Request) -> dict:
    """Adds a user-typed custom catalog entry (Settings/Marketplace gap:
    no way to add a model beyond the curated list). Only an Ollama tag is
    required -- there is no way to validate ahead of time whether an
    arbitrary tag is real and pullable (Ollama has no public list-all API),
    so this deliberately does not pretend to validate; Install is the real
    test, same as it already is for every other catalog entry."""
    body = await request.json()
    ollama_tag = body.get("ollama_tag")
    if not ollama_tag:
        raise HTTPException(status_code=400, detail="ollama_tag is required.")
    data = load_custom_catalog()
    entry_id = f"custom:{ollama_tag}"
    data["custom_entries"] = [e for e in data["custom_entries"] if e["id"] != entry_id]  # replace-on-resubmit, not duplicate
    data["custom_entries"].append({
        "id": entry_id,
        "name": body.get("name") or ollama_tag,
        "ollama_tag": ollama_tag,
        "description": body.get("description", ""),
    })
    save_custom_catalog(data)
    return {"ok": True, "id": entry_id}


@app.delete("/marketplace/custom/{entry_id}")
async def marketplace_remove_custom(entry_id: str) -> dict:
    data = load_custom_catalog()
    data["custom_entries"] = [e for e in data["custom_entries"] if e["id"] != entry_id]
    save_custom_catalog(data)
    return {"ok": True}


@app.post("/marketplace/hide/{model_id}")
async def marketplace_hide(model_id: str) -> dict:
    """Hides ANY catalog entry (curated, discovered, or custom) from the
    Marketplace view -- deliberate dedicated hide/unhide pair rather than
    overloading DELETE, since DELETE already means 'uninstall from disk'
    for /marketplace/models/installed; reusing it here for a pure
    preference toggle would create two different DELETE semantics under
    similar-looking paths."""
    data = load_custom_catalog()
    if model_id not in data["hidden_ids"]:
        data["hidden_ids"].append(model_id)
    save_custom_catalog(data)
    return {"ok": True}


@app.post("/marketplace/unhide/{model_id}")
async def marketplace_unhide(model_id: str) -> dict:
    data = load_custom_catalog()
    data["hidden_ids"] = [h for h in data["hidden_ids"] if h != model_id]
    save_custom_catalog(data)
    return {"ok": True}


@app.get("/ollama/pull")
async def ollama_pull(model: str, force: bool = False) -> StreamingResponse:
    """In-IDE model pull (spec: 'Implement in-IDE model pull UI'). Streams
    newline-delimited JSON progress events straight through from Ollama's
    own /api/pull — a GET (not POST) so the renderer can drive it with a
    plain EventSource-style fetch+ReadableStream rather than needing a
    WebSocket just for this one flow."""

    async def event_stream():
        async for progress in _guarded_pull(model, force=force):
            yield json.dumps(progress) + "\n"

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


# One RepoMap (and its SQLite connection) per workspace root, keyed by the
# absolute path the renderer sends — a user can only have one folder open at
# a time today (no multi-root workspaces yet), but this avoids assuming that
# and re-opening the DB connection on every request.
_repo_maps: dict[str, RepoMap] = {}

# Last snapshot's file signature per workspace root, so the periodic 30-min
# VCM trigger can skip a full graph/PNG/LLM-summary rebuild when nothing
# actually changed since the previous snapshot -- same per-root dict
# convention as _repo_maps/_pmp_stores above. Deliberately in-process only
# (not persisted): losing it on a backend restart just means the next
# periodic tick re-snapshots once, which is harmless.
_vcm_last_signature: dict[str, str] = {}


def _parse_claude_code_cli_model(model: str) -> tuple[bool, str | None]:
    """The model selector offers 'claude-code-cli:opus' / ':sonnet' /
    ':haiku' sub-entries (spec gap reported live: "where is the option to
    switch between models" for Claude Code Pro/Max) alongside the bare
    'claude-code-cli' id (kept for older/other clients, defaults to the
    CLI's own default model). Returns (is_cli_model, alias_or_None) so
    both _handle_chat and _handle_agent_chat can dispatch and pass the
    alias through with one shared parse instead of duplicating the ':'
    split logic in each."""
    if model == CLAUDE_CODE_CLI_MODEL_ID:
        return True, None
    if model.startswith(CLAUDE_CODE_CLI_MODEL_ID + ":"):
        return True, model.split(":", 1)[1]
    return False, None


def _parse_cli_provider_model(model: str) -> tuple[str | None, str | None]:
    """Generalizes _parse_claude_code_cli_model's ':' split to any CLI
    coding-plan provider (opencode-cli, and any future per-model CLI
    provider), so a compound id like 'opencode-cli:openai/gpt-4o' dispatches
    through the same shared parse instead of a second bespoke branch per
    vendor. Splits on the FIRST ':' only, so a model id that itself contains
    further ':' (none do today, but opencode's own 'provider/model' shape
    never does either) round-trips correctly. Returns (provider_id, None) for
    a bare provider id with no model chosen (today's existing behavior,
    unchanged), or (None, None) if `model` doesn't match any real CLI
    coding-plan provider id at all."""
    provider_id, sep, rest = model.partition(":")
    if provider_id not in CLI_CODING_PLAN_MODEL_IDS:
        return None, None
    return provider_id, (rest if sep else None)


def _normalize_root(root: str) -> str:
    # The global sentinel is not a filesystem path -- Path.resolve() would
    # mangle it into some nonsense path relative to the backend's own cwd,
    # and two different real projects must never collide with it, so it
    # passes through untouched rather than through the real-path logic
    # below.
    if root == GLOBAL_WORKSPACE_ROOT:
        return root
    # The same project can be referenced with different separator styles
    # (a manual test with forward slashes vs. the real app's native
    # backslash paths on Windows) — without normalizing, that produces two
    # different cache keys AND two different sets of file paths stored in
    # the same repomap.db, so a file ends up indexed twice under
    # inconsistent path spellings. Path.resolve() canonicalizes both the
    # cache key and, since callers pass the normalized root through, every
    # path derived from it.
    return str(Path(root).resolve())


def _get_repo_map(root: str) -> RepoMap:
    root = _normalize_root(root)
    if root not in _repo_maps:
        db_path = Path(root) / ".catalase" / "repomap.db"
        _repo_maps[root] = RepoMap(db_path=db_path)
    return _repo_maps[root]


# Session Context Memory (spec Section 5, TODO.md "Session Context Memory
# (Basic)"): one PMPStore per workspace root, same lifecycle pattern as
# _repo_maps above. Conversation history and /remember records both live
# here, persisted in .catalase/memory.db so they survive an app restart —
# the actual "restore session on reopen" UX prompt (spec: non-blocking,
# dismissible) is a renderer-side follow-up; this wires the backend
# persistence + retrieval it depends on.
_pmp_stores: dict[str, PMPStore] = {}


def _get_pmp_store(root: str) -> PMPStore:
    root = _normalize_root(root)
    if root not in _pmp_stores:
        db_path = (
            _global_data_dir() / "memory.db"
            if root == GLOBAL_WORKSPACE_ROOT
            else Path(root) / ".catalase" / "memory.db"
        )
        try:
            store = PMPStore(db_path=db_path)
        except OSError as exc:
            # A workspace whose path is too long or not writable (Windows
            # MAX_PATH, WinError 206) used to raise straight out of here and
            # kill the whole turn with a bare INTERNAL_ERROR -- the agent was
            # unusable in that workspace with nothing saying why. Memory is
            # worth degrading, not failing the turn for.
            # shortcut: all such workspaces share the global store, so their
            # histories mix; upgrade to a hashed per-root file under the
            # global dir if that ever actually bites someone.
            logger.warning(f"[pmp] cannot open {db_path} ({exc}); falling back to the global store")
            store = PMPStore(db_path=_global_data_dir() / "memory.db")
        # Once per store per process lifetime (not per-request) -- the first
        # time THIS run touches a given workspace's (or the global) store,
        # auto-archive whatever's gone stale since it was last opened.
        # Archives, never deletes (see prune_inactive_sessions's own
        # docstring) -- /remember records are untouched.
        archived = store.prune_inactive_sessions(_history_retention_days())
        if archived:
            logger.info(f"[retention] auto-archived {archived} inactive session(s) in {db_path}")
        _pmp_stores[root] = store
    return _pmp_stores[root]


# Real concurrent multi-agent execution: one asyncio.Lock per session_id,
# held for the full duration of a chat/agent_chat turn on that session.
# Process-wide (not per-connection), so two separate WebSocket connections
# both addressing the same session_id are still mutually exclusive — two
# DIFFERENT session_ids run fully concurrently (no shared lock), but two
# overlapping turns on the SAME session_id (e.g. a double-submit) still
# serialize exactly as they did before concurrency was added, avoiding
# interleaved/misordered turns in one conversation's history.
_session_locks: dict[str, asyncio.Lock] = {}


def _get_session_lock(session_id: str) -> asyncio.Lock:
    if session_id not in _session_locks:
        _session_locks[session_id] = asyncio.Lock()
    return _session_locks[session_id]


def _turn_role_label(role: str) -> str:
    """Label for a conversation_turns row in the "Earlier in this
    conversation" context injection. Rows used to be only 'user'/'assistant',
    so a bare user/else split sufficed; the resume-completeness fix now also
    persists 'tool' rows (what an agent turn actually did), and labeling
    those "Assistant:" would present a JSON blob as something the model
    itself said. Recording them honestly as tool activity also means a
    follow-up "continue" gets real knowledge of what was already done --
    which is most of the point of persisting them."""
    if role == "user":
        return "User"
    if role == "tool":
        return "Tool call"
    return "Assistant"


@app.get("/session/history")
async def session_history(root: str, session_id: str, limit: int = 20) -> JSONResponse:
    """Called by the renderer on startup/folder-open to restore prior
    conversation turns (spec: 'Restore session?' prompt, E2E-05), and by
    switchToSession() when the user picks a different conversation from the
    session history browser. turn_id is included (history_with_ids, not the
    older bare history()) so the frontend can tag each rendered bubble with
    the turn number a rewind/fork action needs to name."""
    pmp = _get_pmp_store(root)
    turns = pmp.history_with_ids(session_id, limit=limit)
    return JSONResponse({"turns": [{"turn_id": turn_id, "role": role, "content": content} for turn_id, role, content in turns]})


@app.post("/session/remember")
async def session_remember(request: Request) -> JSONResponse:
    """The /remember command (UT-10): stores an explicit fact as a typed
    PMP record, independent of the conversation-turn log."""
    body = await request.json()
    root = body.get("root")
    text = body.get("text")
    record_type = body.get("record_type", "NOTE")
    file_context = body.get("file_context")
    if not root or not text:
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": "root and text are required."}}, status_code=400)
    pmp = _get_pmp_store(root)
    try:
        record = pmp.remember(text, record_type=record_type, file_context=file_context)
    except ValueError as exc:
        return JSONResponse({"error": {"code": "INVALID_RECORD_TYPE", "message": str(exc)}}, status_code=400)
    return JSONResponse({"id": record.id, "type": record.type, "text": record.text, "created_at": record.created_at})


@app.get("/session/memory/export")
async def session_memory_export(root: str) -> Response:
    """CLAUDE.md-compatible export (spec: 'exportable as CLAUDE.md-
    compatible format') — plain Markdown, grouped by record type, that any
    tool reading a project's CLAUDE.md convention can consume directly."""
    pmp = _get_pmp_store(root)
    markdown = pmp.export_markdown()
    return Response(content=markdown, media_type="text/markdown")


async def _generate_vcm_summary(root: str) -> str:
    """Real summary text for the VCM snapshot's TXT/restore-prompt content
    (spec: '200-token TXT summary') — built from the repo map's indexed
    files plus recent PMP decisions, via the local REALTIME-tier model
    (same reasoning as commit-message generation: a project-state summary
    doesn't need EXPERT-tier reasoning, and staying local keeps snapshot
    generation free and fast). Falls back to a plain non-LLM summary if
    the local model isn't reachable, since a snapshot must never fail to
    generate just because Ollama happens to be down."""
    repo_map = _repo_maps.get(root)
    pmp = _pmp_stores.get(root)
    files = repo_map.all_files() if repo_map else []
    recent_decisions = pmp.recent(limit=5) if pmp else []

    file_summary = f"{len(files)} files indexed" if files else "no files indexed yet"
    decision_summary = "; ".join(d.text for d in recent_decisions) if recent_decisions else "no recorded decisions yet"
    fallback_summary = f"Project snapshot: {file_summary}. Recent decisions: {decision_summary}."[:500]

    prompt = (
        f"In 2-3 sentences, summarize the current state of this project for someone resuming work later. "
        f"The project has {len(files)} indexed files. "
        f"Recent recorded decisions: {decision_summary}. "
        "Reply with ONLY the summary, nothing else."
    )
    try:
        parts = []
        async for delta in local_inference.stream_chat(ollama, model=LOCAL_FALLBACK_MODEL, message=prompt):
            parts.append(delta)
        summary = "".join(parts).strip()
        if summary.startswith("[catalase]") or not summary:
            return fallback_summary
        return summary[:500]
    except Exception:
        return fallback_summary


@app.post("/vcm/snapshot")
async def vcm_snapshot(request: Request) -> JSONResponse:
    """Visual Context Memory snapshot (spec Section 8.1, Phase 3, labeled
    EXPERIMENTAL per Section 11 — token reduction is realistically 3-8x in
    practice, not the earlier 19x claim, and this ships with the text-only
    restore fallback always available, not just when a vision LLM works).
    Builds a NetworkX graph from the repo map, renders an 800x600 PNG, and
    writes a JSON decision log + text summary alongside it."""
    from vcm_engine import build_graph_from_repo_map, write_snapshot

    body = await request.json()
    root = body.get("root")
    reason = body.get("reason")
    if not root:
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": "root is required."}}, status_code=400)
    root = _normalize_root(root)

    repo_map = _repo_maps.get(root)
    if not repo_map:
        return JSONResponse({"error": {"code": "NOT_INDEXED", "message": "This workspace hasn't been indexed yet.", "hint": "Open the folder again to trigger indexing."}}, status_code=400)

    pmp = _get_pmp_store(root)
    files = repo_map.all_files()
    edges = repo_map.all_edges()

    # /remember always runs regardless of file churn -- it represents an
    # explicit decision worth recording right now, independent of whether
    # any file changed. periodic and on-close both skip when nothing has
    # changed since the last snapshot for THIS project (_vcm_last_signature
    # is keyed by the resolved absolute root, so switching between several
    # open projects can never compare one project's files against another's
    # cached signature -- confirmed by the dict lookup itself, not just by
    # convention). on-close was originally always-run on the theory that
    # closing a session is itself "explicit intent," but a snapshot taken
    # moments ago by /remember or the periodic timer with zero file changes
    # since is genuinely redundant work on quit, and re-doing it adds real
    # latency to the on-close grace window for no benefit.
    if reason in ("periodic", "on-close"):
        signature = repr(sorted((f["path"], f["loc"]) for f in files)) + f"|edges={len(edges)}"
        if _vcm_last_signature.get(root) == signature:
            return JSONResponse({"skipped": True, "reason": "unchanged", "file_count": len(files), "experimental": True})
        _vcm_last_signature[root] = signature

    decisions = [{"type": r.type, "text": r.text, "created_at": r.created_at} for r in pmp.recent(limit=20)]
    summary = await _generate_vcm_summary(root)

    # Make sure matplotlib's warm-up (see _warm_up_vcm_matplotlib above) has
    # actually finished before paying for the real render below -- otherwise
    # a snapshot landing in the ~1-2s right after startup would race the
    # warm-up and hit the cold import/first-savefig cost itself instead of
    # benefiting from it. No-op once warm-up has completed.
    if _vcm_warm_up_task is not None and not _vcm_warm_up_task.done():
        await _vcm_warm_up_task

    graph = build_graph_from_repo_map(files, edges)
    context_dir = Path(root) / ".catalase" / "context"
    result = write_snapshot(graph, decisions, summary, out_dir=context_dir)
    return JSONResponse({
        "png": result["png"],
        "json": result["json"],
        "txt": result["txt"],
        "summary": summary,
        "file_count": len(files),
        "experimental": True,
    })


@app.get("/vcm/restore-prompt")
async def vcm_restore_prompt(root: str, date: str | None = None) -> JSONResponse:
    """Builds the VCM restore prompt structure (spec UT-08: image + decision
    log + instruction, < 900 tokens). Returns the structure for the
    renderer to send to a vision-capable model itself (this endpoint
    doesn't call a vision LLM — that requires the user's own BYOK key,
    same pattern as chat) alongside a text-only fallback that's always
    usable regardless of vision-model availability."""
    from vcm_engine import build_restore_prompt

    root = _normalize_root(root)
    context_dir = Path(root) / ".catalase" / "context"
    date_str = date or time.strftime("%Y%m%d")
    png_path = context_dir / f"snapshot_{date_str}.png"
    json_path = context_dir / f"snapshot_{date_str}.json"
    txt_path = context_dir / f"snapshot_{date_str}.txt"

    if not (png_path.exists() and json_path.exists() and txt_path.exists()):
        return JSONResponse({"error": {"code": "NO_SNAPSHOT", "message": f"No VCM snapshot found for {date_str}.", "hint": "Take a snapshot first (spec: on close, every 30 min, or on /remember)."}}, status_code=404)

    decisions = json.loads(json_path.read_text())
    summary = txt_path.read_text()
    text_fallback_prompt = build_restore_prompt(summary, decisions)

    # Inline the PNG as a data URL so the renderer can hand it straight to
    # a vision-capable model's `images` array (same shape as a user-attached
    # chat image in chatPanel.js) without a second round trip to read the
    # file itself. Kept alongside the existing text fallback — a model
    # without vision support still works from summary/decisions/
    # text_fallback_prompt alone, unchanged from before this endpoint grew
    # image support.
    import base64

    png_data_url = "data:image/png;base64," + base64.b64encode(png_path.read_bytes()).decode("ascii")

    return JSONResponse({
        "png_path": str(png_path),
        "png_data_url": png_data_url,
        "decisions": decisions,
        "summary": summary,
        "text_fallback_prompt": text_fallback_prompt,
        "experimental": True,
    })


@app.post("/repo-map/build")
async def repo_map_build(request: Request) -> JSONResponse:
    """Full-project parse, called once on folder open (spec Flow 1). Runs
    synchronously in the request — for the project sizes this targets
    (PT-03: 1,000 files < 10s) that's acceptable; a background task queue
    is only worth the complexity at monorepo scale (Risk Register item,
    noted in TODO.md, not implemented)."""
    body = await request.json()
    root = body.get("root")
    if not root:
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": "root is required."}}, status_code=400)
    root = _normalize_root(root)
    repo_map = _get_repo_map(root)
    summary = build_project(root, repo_map)
    return JSONResponse(summary)


@app.post("/repo-map/update-file")
async def repo_map_update_file(request: Request) -> JSONResponse:
    """Incremental refresh, called on file save (spec: debounced client-side
    before hitting this endpoint — the debounce itself lives in the
    renderer, not here)."""
    body = await request.json()
    root = body.get("root")
    file_path = body.get("file_path")
    if not root or not file_path:
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": "root and file_path are required."}}, status_code=400)
    root = _normalize_root(root)
    # Canonicalize file_path before upsert: the same file referenced under a
    # Windows 8.3 short-name spelling ("JANEDO~1.EXA" vs "jane.doe.example")
    # is NOT folded together by realpath/Path.resolve at the OS level, so
    # storing the path verbatim created duplicate file rows with stale
    # symbol entries under the old spelling (found by the 780-sweep's
    # Repo Map area via an 8.3-vs-long-form double search hit).
    with contextlib.suppress(OSError):
        file_path = os.path.realpath(file_path)
    repo_map = _get_repo_map(root)
    result = update_file(root, file_path, repo_map)
    return JSONResponse(result)


@app.get("/repo-map/find-file")
async def repo_map_find_file(root: str, filename: str) -> JSONResponse:
    """Resolves a bare filename (as referenced in an AI chat response, e.g.
    'cost_tracker.py:24') to a full indexed path, for file:line link
    click-through in the chat panel (spec UX-05)."""
    root = _normalize_root(root)
    if root not in _repo_maps:
        return JSONResponse({"error": {"code": "NOT_INDEXED", "message": "This workspace hasn't been indexed yet."}}, status_code=400)
    repo_map = _repo_maps[root]
    paths = repo_map.find_file(filename)
    return JSONResponse({"paths": paths})


@app.get("/repo-map/fuzzy-files")
async def repo_map_fuzzy_files(root: str, q: str = "") -> JSONResponse:
    """@-mention popover data source (spec Section: Agent Interaction Model
    — 'fuzzy-search popover over the open project's file tree, built on
    the repo-map, not a new index'). Substring match, ranked by filename-
    prefix relevance — distinct from find-file's suffix-only exact-name
    resolution used for chat file:line link click-through."""
    root = _normalize_root(root)
    if root not in _repo_maps:
        return JSONResponse({"error": {"code": "NOT_INDEXED", "message": "This workspace hasn't been indexed yet."}}, status_code=400)
    repo_map = _repo_maps[root]
    paths = repo_map.fuzzy_find_files(q)
    return JSONResponse({"paths": paths})


@app.get("/repo-map/search")
async def repo_map_search(root: str, q: str) -> JSONResponse:
    """The deferred 'AI-powered semantic search' item from the file tree —
    substring symbol search over the indexed graph, not embeddings-based
    semantic search (a separate, bigger feature). Still a real improvement
    over grepping: ranked by name, returns file:line, works across the
    whole indexed project instantly instead of a live filesystem grep."""
    root = _normalize_root(root)
    if root not in _repo_maps:
        return JSONResponse({"error": {"code": "NOT_INDEXED", "message": "This workspace hasn't been indexed yet.", "hint": "Open the folder again to trigger indexing."}}, status_code=400)
    repo_map = _repo_maps[root]
    results = repo_map.find_symbol(q)
    return JSONResponse({"results": results})


MAX_DIFF_CHARS_FOR_PROMPT = 8000  # ~2000 tokens at 4 chars/token, keeps commit-message generation fast and cheap


@app.post("/git/generate-commit-message")
async def git_generate_commit_message(request: Request) -> JSONResponse:
    """AI-generated commit message (spec Phase 2 Git Integration item,
    E2E-04: 'generate commit message < 3s'). Uses the local REALTIME-tier
    model by default — a commit message doesn't need EXPERT-tier
    reasoning, and staying local keeps this fast and free rather than
    routing a routine task through a paid cloud model."""
    body = await request.json()
    diff = body.get("diff", "")
    if not diff.strip():
        return JSONResponse({"error": {"code": "EMPTY_DIFF", "message": "No staged changes to summarize.", "hint": "Stage at least one file first."}}, status_code=400)

    truncated = diff[:MAX_DIFF_CHARS_FOR_PROMPT]
    truncation_note = "\n\n[diff truncated for length]" if len(diff) > MAX_DIFF_CHARS_FOR_PROMPT else ""
    prompt = (
        "Write a concise, conventional git commit message (a single summary line, "
        "under 72 characters, imperative mood, no trailing period) for this diff. "
        "Reply with ONLY the commit message line, nothing else.\n\n"
        f"```diff\n{truncated}{truncation_note}\n```"
    )

    # LOCAL_FALLBACK_MODEL (qwen2.5-coder:7b) is a fixed tag, not a guarantee
    # — a machine that only pulled the smaller qwen2.5-coder:1.5b (or any
    # other local model) got a hard MODEL_NOT_FOUND on every commit-message
    # click with no path forward short of a manual `ollama pull`. Since this
    # feature only needs *some* reasonably-capable local model, not that
    # specific tag, fall back to whatever is actually installed — same
    # "switch and tell the user" shape as the chat path's model fallback
    # (chatPanel.js's '[fallback] switched to X' message). Found via an
    # exhaustive UI sweep that staged a real diff and got a silently-correct
    # error instead of a working feature (2026-09-11).
    # Per-task model routing (Settings > Model routing): an explicit
    # override for "commit_message" wins over the local-default fallback
    # logic below, same precedence HybridRouter.classify() already applies.
    task_override = router.get_task_override("commit_message")
    model_to_use = task_override or LOCAL_FALLBACK_MODEL
    fallback_note = ""
    if not task_override:
        try:
            installed = await ollama.list_models()
            installed_names = {m.get("name") for m in installed}
            if LOCAL_FALLBACK_MODEL not in installed_names and installed_names:
                model_to_use = sorted(installed_names)[0]
                fallback_note = f" (using '{model_to_use}' — '{LOCAL_FALLBACK_MODEL}' is not installed)"
        except Exception:
            pass  # list_models() failing just means we try the configured default and get its real error below

    try:
        parts = []
        api_keys = body.get("api_keys") or {}
        if is_local_model(model_to_use):
            async for delta in local_inference.stream_chat(ollama, model=model_to_use, message=prompt):
                parts.append(delta)
        else:
            async for _used_model, delta in stream_completion_with_fallback(model=model_to_use, message=prompt, api_keys=api_keys):
                parts.append(delta)
        raw_response = "".join(parts).strip()
        # ollama_client.py's stream_chat deliberately yields a friendly
        # "[catalase] Ollama error: ..." string instead of raising, so the
        # rest of the chat pipeline stays exercisable without a working
        # local model — but that means it can't be told apart from a real
        # model response by exception type here. Detect the sentinel
        # prefix explicitly rather than let an error string masquerade as
        # a commit message.
        if raw_response.startswith("[catalase]"):
            raise RuntimeError(raw_response)
        message = raw_response.strip('"').split("\n")[0][:120]
        if not message:
            raise ValueError("model returned an empty message")
        return JSONResponse({"message": message + fallback_note})
    except Exception as exc:
        error = classify_exception(exc, model=model_to_use)
        return JSONResponse({"error": error.to_dict()}, status_code=200)


@app.post("/git/generate-pr-description")
async def git_generate_pr_description(request: Request) -> JSONResponse:
    """AI-generated PR title/body/changelog entry from a branch's diff
    (T3 Code-inspired parity item, 2026-09-13: "auto-generates PR titles,
    bodies, and changelogs from agent threads"). Same local-model-first
    posture as /git/generate-commit-message above — a PR description is
    still a routine summarization task, not EXPERT-tier reasoning, so it
    stays local/free by default.

    This generates the TEXT only. Actually opening the PR (git push +
    `gh pr create` or the GitHub REST API) is a separate real side effect
    with its own failure modes (auth, no `gh` installed, no remote
    configured) — kept in main/prPanel.js rather than folded in here, so a
    user can review/edit the generated text before anything is actually
    published."""
    body = await request.json()
    diff = body.get("diff", "")
    commit_summaries = body.get("commit_summaries", [])  # optional: list of str, one per commit on the branch
    if not diff.strip() and not commit_summaries:
        return JSONResponse({"error": {"code": "EMPTY_DIFF", "message": "No changes to summarize.", "hint": "Make at least one commit on this branch first."}}, status_code=400)

    truncated = diff[:MAX_DIFF_CHARS_FOR_PROMPT]
    truncation_note = "\n\n[diff truncated for length]" if len(diff) > MAX_DIFF_CHARS_FOR_PROMPT else ""
    commits_block = ""
    if commit_summaries:
        commits_block = "\n\nCommits on this branch:\n" + "\n".join(f"- {c}" for c in commit_summaries[:50])

    prompt = (
        "Write a pull request description for this change. Reply with EXACTLY "
        "this format, nothing else:\n\n"
        "TITLE: <one line, under 72 characters, imperative mood>\n"
        "BODY:\n<2-5 sentences explaining what changed and why, in plain prose>\n"
        "CHANGELOG: <one line suitable for a CHANGELOG.md entry, starting with "
        "Added/Fixed/Changed/Removed>\n\n"
        f"{commits_block}\n\n```diff\n{truncated}{truncation_note}\n```"
    )

    task_override = router.get_task_override("pr_description")
    model_to_use = task_override or LOCAL_FALLBACK_MODEL
    fallback_note = ""
    if not task_override:
        try:
            installed = await ollama.list_models()
            installed_names = {m.get("name") for m in installed}
            if LOCAL_FALLBACK_MODEL not in installed_names and installed_names:
                model_to_use = sorted(installed_names)[0]
                fallback_note = f" (using '{model_to_use}' — '{LOCAL_FALLBACK_MODEL}' is not installed)"
        except Exception:
            pass

    try:
        parts = []
        api_keys = body.get("api_keys") or {}
        if is_local_model(model_to_use):
            async for delta in local_inference.stream_chat(ollama, model=model_to_use, message=prompt):
                parts.append(delta)
        else:
            async for _used_model, delta in stream_completion_with_fallback(model=model_to_use, message=prompt, api_keys=api_keys):
                parts.append(delta)
        raw_response = "".join(parts).strip()
        if raw_response.startswith("[catalase]"):
            raise RuntimeError(raw_response)

        # Parse the TITLE:/BODY:/CHANGELOG: sections back out. A small local
        # model will sometimes drift from the exact format (extra blank
        # lines, missing a section) — parse leniently with real fallbacks
        # rather than failing the whole request over formatting noise the
        # user doesn't care about.
        title = ""
        body_lines: list[str] = []
        changelog = ""
        section = None
        for line in raw_response.split("\n"):
            if line.upper().startswith("TITLE:"):
                title = line.split(":", 1)[1].strip()
                section = None
            elif line.upper().startswith("BODY:"):
                section = "body"
                rest = line.split(":", 1)[1].strip()
                if rest:
                    body_lines.append(rest)
            elif line.upper().startswith("CHANGELOG:"):
                changelog = line.split(":", 1)[1].strip()
                section = None
            elif section == "body":
                body_lines.append(line)

        if not title:
            title = raw_response.split("\n")[0][:120]
        pr_body = "\n".join(body_lines).strip() or "(no summary generated)"
        if not changelog:
            changelog = title

        return JSONResponse({
            "title": title[:120] + fallback_note,
            "body": pr_body,
            "changelog": changelog[:200],
        })
    except Exception as exc:
        error = classify_exception(exc, model=model_to_use)
        return JSONResponse({"error": error.to_dict()}, status_code=200)


@app.post("/git/explain-diff")
async def git_explain_diff(request: Request) -> JSONResponse:
    """AI diff-explain button (spec Phase 2 Git Integration item): a plain-
    language summary of what a diff changes and why it might matter,
    distinct from the commit-message endpoint above (a one-line imperative
    summary vs. a few sentences of explanation — different prompt intent,
    not worth conflating into one endpoint with a mode flag)."""
    body = await request.json()
    diff = body.get("diff", "")
    if not diff.strip():
        return JSONResponse({"error": {"code": "EMPTY_DIFF", "message": "Nothing to explain — this diff is empty.", "hint": ""}}, status_code=400)

    truncated = diff[:MAX_DIFF_CHARS_FOR_PROMPT]
    truncation_note = "\n\n[diff truncated for length]" if len(diff) > MAX_DIFF_CHARS_FOR_PROMPT else ""
    prompt = (
        "Explain what this diff changes, in 2-4 plain-language sentences. "
        "Focus on the practical effect of the change, not a line-by-line narration.\n\n"
        f"```diff\n{truncated}{truncation_note}\n```"
    )

    task_override = router.get_task_override("explain_diff")
    model_to_use = task_override or LOCAL_FALLBACK_MODEL
    try:
        parts = []
        api_keys = body.get("api_keys") or {}
        if is_local_model(model_to_use):
            async for delta in local_inference.stream_chat(ollama, model=model_to_use, message=prompt):
                parts.append(delta)
        else:
            async for _used_model, delta in stream_completion_with_fallback(model=model_to_use, message=prompt, api_keys=api_keys):
                parts.append(delta)
        explanation = "".join(parts).strip()
        if explanation.startswith("[catalase]"):
            raise RuntimeError(explanation)
        if not explanation:
            raise ValueError("model returned an empty explanation")
        return JSONResponse({"explanation": explanation})
    except Exception as exc:
        error = classify_exception(exc, model=model_to_use)
        return JSONResponse({"error": error.to_dict()}, status_code=200)


@app.get("/settings/task-model-overrides")
async def get_task_model_overrides() -> JSONResponse:
    """Per-task model routing (Settings > Model routing): lets the user pin
    a specific model to a task type (chat/commit_message/pr_description/
    explain_diff/code_review) instead of relying on tier classification or
    the single session-wide override. Stored in-process on the shared
    `router` singleton — this is a single-user desktop app with one backend
    process per running instance, the same lifetime/consistency model
    HybridRouter._session_override already relies on, so no separate
    settings file is needed here; the renderer re-sends this on
    settings-panel load same as it does for other in-memory session state."""
    return JSONResponse({"overrides": router.get_task_overrides()})


@app.post("/settings/task-model-overrides")
async def set_task_model_overrides(request: Request) -> JSONResponse:
    body = await request.json()
    overrides = body.get("overrides")
    if not isinstance(overrides, dict):
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": "overrides must be an object of task -> model."}}, status_code=400)
    try:
        for task, model in overrides.items():
            router.set_task_override(task, model or None)
    except ValueError as exc:
        return JSONResponse({"error": {"code": "BAD_REQUEST", "message": str(exc)}}, status_code=400)
    return JSONResponse({"overrides": router.get_task_overrides()})


@app.post("/settings/test-key")
async def settings_test_key(request: Request) -> JSONResponse:
    """Confirms a BYOK key is valid + the model is reachable (spec Section
    15: 'test call' on key entry). Called by the Electron main process's
    settings:testKey IPC handler — never receives the key from a checked-in
    file, only from the renderer's Settings panel via safeStorage."""
    body = await request.json()
    provider = body.get("provider")
    key = body.get("key")
    if not provider or not key:
        return JSONResponse(
            {"ok": False, "error": {"code": "BAD_REQUEST", "message": "provider and key are required."}},
            status_code=400,
        )
    try:
        model = await test_key(provider=provider, api_key=key)
        return JSONResponse({"ok": True, "model": model})
    except Exception as exc:
        error = classify_exception(exc, model=provider)
        return JSONResponse({"ok": False, "error": error.to_dict()}, status_code=200)


@app.post("/providers/models")
async def providers_models(request: Request) -> JSONResponse:
    """Live model list from a provider's own GET /models endpoint, using the
    caller-supplied key (same posture as /settings/test-key above: the key
    arrives per-request from the Electron main process and is never stored
    or logged here). Drives the Model dropdown's live rows for BYOK and
    coding-plan providers so the picker tracks what the provider actually
    serves (e.g. new GLM ids) instead of a hardcoded list frozen at release
    time.

    Provider-side failures degrade to {"models": [], "error": ...} rather
    than raising — the renderer keeps its hardcoded fallback rows whenever
    discovery returns nothing, exactly like the OpenRouter group's posture."""
    body = await request.json()
    provider = body.get("provider")
    key = body.get("key")
    if not provider or not key:
        return JSONResponse(
            {"error": {"code": "BAD_REQUEST", "message": "provider and key are required."}},
            status_code=400,
        )
    try:
        models = await discover_provider_models(provider_id=provider, api_key=key)
    except ValueError as exc:
        return JSONResponse(
            {"error": {"code": "BAD_REQUEST", "message": str(exc)}},
            status_code=400,
        )
    except Exception as exc:
        error = classify_exception(exc, model=provider)
        return JSONResponse({"models": [], "error": error.to_dict()}, status_code=200)
    return JSONResponse({"models": models})


@app.post("/claude-code-cli/auth-logout")
async def claude_code_cli_auth_logout_route() -> JSONResponse:
    """Signs the current user out of the `claude` CLI (`claude auth logout`).
    Non-interactive — returns {ok, message} immediately."""
    result = await claude_code_cli_auth_logout()
    return JSONResponse(result)


@app.get("/claude-code-cli/status")
async def claude_code_cli_status() -> JSONResponse:
    """Live status for the onboarding wizard's "Sign in with Claude Pro/Max"
    step and the Settings UI's persistent status row (TODO.md Phase 1,
    "Claude Code CLI Provider"). Re-checked on demand rather than cached, so
    a user who just finished `npm install` or just signed in sees the
    updated state immediately without restarting the sidecar."""
    status: CliStatus = await claude_code_cli_detect()
    return JSONResponse(
        {
            "installed": status.installed,
            "version": status.version,
            "logged_in": status.logged_in,
            "subscription_type": status.subscription_type,
        }
    )


@app.post("/api/complete")
async def api_complete(request: Request) -> JSONResponse:
    """Inline ghost-text completion (TODO.md Phase 1, "Inline AI
    Suggestions"). POST because the prefix/suffix are code blobs that do not
    belong in a query string.

    Always 200, even on failure: this fires on every typing pause, so the
    contract is "a suggestion or an empty string", never an error the editor
    would have to swallow. `reason` carries the diagnosis for logging.

    Privacy: local-only by construction. This path never touches
    litellm/cloud providers, so autocomplete cannot leak code to a third
    party regardless of the privacy-mode setting (E2E-01's "no network
    requests" requirement is structural here, not a toggle)."""
    body = await request.json()
    result = await complete_inline(
        prefix=body.get("prefix", ""),
        suffix=body.get("suffix", ""),
        model=body.get("model") or COMPLETION_DEFAULT_MODEL,
        max_tokens=int(body.get("max_tokens", 128)),
    )
    return JSONResponse(result)


@app.get("/api/complete/latency-expectations")
async def api_complete_latency() -> JSONResponse:
    """Hardware-dependent latency messaging (TODO.md Phase 1: "never promise
    200ms unconditionally"). The UI shows the line matching the detected
    hardware so a CPU-only user is told to expect 500ms-3s rather than being
    left wondering why the editor feels slow."""
    profile = detect_hardware()
    if profile.available_vram_gb is not None and profile.total_vram_gb and profile.total_vram_gb >= 6:
        tier = "gpu_discrete"
    elif profile.gpu_name:
        tier = "gpu_integrated"
    else:
        tier = "cpu_only"
    return JSONResponse(
        {
            "tier": tier,
            "message": COMPLETION_LATENCY_EXPECTATIONS[tier],
            "gpu_name": profile.gpu_name,
            "all": COMPLETION_LATENCY_EXPECTATIONS,
        }
    )


@app.get("/openrouter/models")
async def openrouter_models() -> JSONResponse:
    """Real OpenRouter catalog (cache-first, 24h TTL) for the Cloud (API
    Key) model group. Degrades to an empty list on any fetch failure --
    the renderer always keeps its own hardcoded 'openrouter/auto' entry
    regardless of what this returns, so a stale/unreachable OpenRouter
    never removes a user's known-working default."""
    return JSONResponse({"models": await get_openrouter_models()})


@app.get("/coding-plans")
async def coding_plans() -> JSONResponse:
    """Every subscription/coding-plan provider Catalase can use, with live
    install status for the CLI-based ones (TODO.md Phase 1). Drives the
    Settings UI's "Coding Plans (Subscription)" section so a user can see at
    a glance which of their existing subscriptions this tool can ride on,
    rather than having to know which vendors ship a usable CLI.

    Never raises on a missing vendor CLI — most users will have at most one
    or two installed, so "not installed" is the normal case, not an error."""
    return JSONResponse({"providers": await coding_plan_detect_all()})


@app.get("/mcp/status")
async def mcp_status(root: str) -> JSONResponse:
    """MCP server connection status (Claude Code parity: '/mcp' in the chat
    panel shows connected/failed servers). Does NOT trigger a connection
    attempt itself -- only agent mode does that (ensure_connected is called
    from _handle_agent_chat) -- so this reflects whatever's already
    connected from a prior agent turn, plus the full configured list so an
    unconnected (not-yet-tried, or failed) server is still visible."""
    configured = load_mcp_server_configs(root)
    manager = get_mcp_manager(root)
    connected = {s["name"]: s for s in manager.status()}
    return JSONResponse({
        "servers": [
            {"name": c.name, "command": c.command, "connected": c.name in connected, "tool_count": connected.get(c.name, {}).get("tool_count", 0)}
            for c in configured
        ]
    })


@app.get("/commands")
async def list_custom_commands(root: str) -> JSONResponse:
    """Custom slash commands (Claude Code VS Code extension parity gap:
    Claude Code's command menu includes user-authored commands alongside
    built-ins). Convention: any '.catalase/commands/<name>.md' file in the
    workspace becomes a '/<name>' command; its content is the prompt
    template sent to the model, with '$ARGUMENTS' replaced by whatever text
    followed the command name. No registry, no marketplace -- this is
    deliberately the smallest version of the feature that's still real:
    project-local commands a team can commit to their repo, matching
    Claude Code's own '.claude/commands/*.md' convention closely enough
    that the concept transfers, without building a whole plugin system."""
    commands_dir = Path(root) / ".catalase" / "commands"
    if not commands_dir.is_dir():
        return JSONResponse({"commands": []})
    commands = []
    for path in sorted(commands_dir.glob("*.md")):
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        # First non-empty line as a one-line description, matching how a
        # Markdown file's own title line naturally reads -- no separate
        # frontmatter format to author and keep in sync with the content.
        description = next((line.strip("# ").strip() for line in content.splitlines() if line.strip()), "")
        commands.append({"name": path.stem, "description": description, "template": content})
    return JSONResponse({"commands": commands})


@app.get("/claude-code-cli/install")
async def claude_code_cli_install_stream() -> StreamingResponse:
    """Streams `npm install -g @anthropic-ai/claude-code` progress as
    newline-delimited JSON, matching the existing /ollama/pull pattern
    (main.py's ollama_pull) so the wizard/Settings UI can reuse the same
    progress-bar handling code on the renderer side."""

    async def event_stream():
        async for event in claude_code_cli_install():
            yield json.dumps(event) + "\n"

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


@app.websocket("/")
async def ws_root(websocket: WebSocket) -> None:
    """Single WebSocket endpoint per spec: ws://localhost:7432"""
    await websocket.accept()
    logger.info("client connected")
    # One CostTracker per connection, not a shared module-level instance —
    # otherwise two chat sessions (two browser windows, or a reconnect after
    # a dropped connection) would silently share one budget, showing a user
    # a cost total that includes someone else's spend. Session-scoped for
    # now; persisting budget across reconnects is a separate feature
    # (pmp_store.py's sessions.db, still TODO) not a bug this fixes.
    cost_tracker = CostTracker()

    # Real concurrent multi-agent execution: previously this loop awaited
    # `chat`/`agent_chat` inline, so it could not read the next incoming
    # message until the current turn fully finished — the entire reason
    # turns were serialized, even across different session_ids, despite
    # session_id already being known per-message. Long turns (agent-mode
    # tool-calling loops especially) are now spawned as background tasks
    # via asyncio.create_task, so the loop immediately goes back to
    # receiving — while _get_session_lock (module-level, see its def)
    # still serializes two overlapping turns on the SAME session_id.
    inflight_tasks: set[asyncio.Task] = set()
    # Concurrent tasks may now call websocket.send_json() from different
    # coroutines at the same time; Starlette's WebSocket.send() is not
    # documented safe for concurrent callers, so every send from a spawned
    # task goes through this lock (guards just the send, not the handler,
    # so it doesn't reintroduce serialization between sessions).
    send_lock = asyncio.Lock()

    # A WebSocket has exactly one inbound stream. Before concurrency,
    # _handle_agent_chat's manual-mode approval flow could safely call
    # `await websocket.receive_json()` directly to block on a
    # tool_call_decision, because it was the only thing ever reading from
    # the socket. Now that multiple agent_chat turns can be in flight at
    # once (each possibly waiting on ITS OWN pending approval) while the
    # outer loop below also needs to keep reading to dispatch new incoming
    # messages, only ONE reader may ever call receive_text() on this socket
    # -- the outer loop. A tool_call_decision (or an undo_tool_call/chat/
    # agent_chat arriving while a decision is pending) is routed here to
    # whichever in-flight call is actually waiting for it, via a Future,
    # instead of each task doing its own nested receive. Keyed by the
    # globally-unique tool_call id (not session_id), since that's what a
    # decision message is actually addressed to.
    pending_decisions: dict[str, asyncio.Future] = {}
    # Which session_id each pending tool_call_id belongs to, so a new
    # "chat" message only gets the AWAITING_TOOL_DECISION pushback when
    # ITS OWN session has a pending decision -- an unrelated concurrent
    # session must not be blocked by this at all, or it wouldn't be real
    # concurrency.
    pending_decision_sessions: dict[str, str | None] = {}
    # Live permission-mode switching (2026-10-29, user-reported: flipping the
    # Agent permission dropdown mid-task was frontend-only until the next
    # message). Keyed by session_id, shared with every _handle_agent_chat
    # turn on this connection, which re-reads it before each tool call. A
    # turn's own permission_mode reseeds its session's entry at turn start,
    # so the newest selection wins no matter which channel it arrived on.
    live_mode_overrides: dict[str, str] = {}
    # Mid-task context injections: text the user typed while a session was busy.
    # Keyed by session_id. _handle_agent_chat reads and clears this before each
    # LLM turn so injected context lands as a prepended user note in the next
    # turn — same shape as _load_project_instructions()'s CATALASE.md prepend.
    pending_injections: dict[str, list[str]] = {}

    async def await_tool_call_decision(tool_call_id: str, *, session_id: str | None) -> dict:
        """Replaces the old `await websocket.receive_json()` loop inside
        _handle_agent_chat: registers a Future for this specific
        tool_call_id and awaits it. The outer loop resolves it once a
        matching tool_call_decision message arrives. Other message types
        that can legitimately show up while a decision is pending (a stray
        chat/agent_chat, a legal undo_tool_call for an earlier call, a
        stale decision for an already-resolved call) are still handled by
        the outer loop itself, matching the original inline logic's
        behavior -- this function only ever resolves for the one decision
        it's waiting on.
        """
        future: asyncio.Future = asyncio.get_event_loop().create_future()
        pending_decisions[tool_call_id] = future
        pending_decision_sessions[tool_call_id] = session_id
        try:
            return await future
        finally:
            pending_decisions.pop(tool_call_id, None)
            pending_decision_sessions.pop(tool_call_id, None)

    async def _run_turn(coro, *, session_id: str | None) -> None:
        """Runs one chat/agent_chat turn as a background task: holds the
        per-session_id lock for the turn's duration (turns without a
        session_id, e.g. a side-question, run unlocked — nothing else can
        share their identity to contend on), and turns an unhandled
        exception into a real {"type": "error", ...} event instead of
        letting it vanish into asyncio's default "exception was never
        retrieved" behavior at garbage-collection time.
        """
        lock = _get_session_lock(session_id) if session_id else None
        try:
            if lock:
                async with lock:
                    await coro
            else:
                await coro
        except asyncio.CancelledError:
            # A cancel_turn (the Stop button). CancelledError derives from
            # BaseException, so the `except Exception` below never saw it --
            # without this the client got no terminal event and its activity
            # spinner ran forever. Emit the same error+done pair every other
            # terminal path emits, then let the cancellation propagate so the
            # task really does end as cancelled.
            try:
                async with send_lock:
                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "TURN_CANCELLED",
                            "session_id": session_id,
                            "message": "Run stopped.",
                            "hint": "You stopped this run — send a new message to continue.",
                        }
                    )
                    await websocket.send_json({"type": "done", "session_id": session_id})
            except Exception:
                pass  # connection may already be gone
            raise
        except Exception:
            logger.exception("unhandled error in a concurrent chat/agent_chat turn")
            try:
                async with send_lock:
                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "INTERNAL_ERROR",
                            "session_id": session_id,
                            "message": "An unexpected error occurred handling that turn.",
                            "hint": "Check the ai-backend logs for details.",
                        }
                    )
                    # A client waiting for a terminal "done"/"error" pair to
                    # know the turn ended must not hang forever after a bug
                    # this wrapper had to catch (mirrors the existing
                    # per-handler except-blocks' own error+done pairing) —
                    # "error" alone was never itself the promised terminal
                    # signal the way "done" is.
                    await websocket.send_json({"type": "done", "session_id": session_id})
            except Exception:
                pass  # connection may already be gone; nothing more to do

    # session_id -> the task currently running that session's turn, so a
    # cancel_turn can interrupt exactly one session instead of the client
    # having to drop the whole WebSocket (which killed every other session
    # on the connection and forced a reconnect).
    turn_tasks_by_session: dict[str, asyncio.Task] = {}

    def _spawn_turn(coro, *, session_id: str | None) -> None:
        task = asyncio.create_task(_run_turn(coro, session_id=session_id))
        inflight_tasks.add(task)
        task.add_done_callback(inflight_tasks.discard)
        if session_id:
            turn_tasks_by_session[session_id] = task
            task.add_done_callback(
                lambda t, sid=session_id: turn_tasks_by_session.pop(sid, None)
                if turn_tasks_by_session.get(sid) is t else None
            )

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "INVALID_JSON",
                        "message": "Received a message that wasn't valid JSON.",
                        "hint": "This is a bug in the client — please report it.",
                    }
                )
                continue

            try:
                if not isinstance(msg, dict):
                    raise ValueError(f"expected a JSON object, got {type(msg).__name__}")

                msg_type = msg.get("type")

                if msg_type == "ping":
                    await websocket.send_json({"type": "pong"})
                    continue

                if msg_type == "tool_call_decision":
                    # Route to the specific in-flight agent_chat task that's
                    # actually waiting on this tool_call_id (see
                    # await_tool_call_decision above). A decision for a call
                    # nothing is currently waiting on -- double-click, or a
                    # leftover from a previous/already-resolved turn -- is
                    # harmless; silently drop it, matching the original
                    # inline loop's "stale decision, keep waiting" handling.
                    future = pending_decisions.get(msg.get("id"))
                    if future and not future.done():
                        future.set_result(msg)
                    continue

                if msg_type == "chat":
                    # A user typing a new message while a proposal is
                    # pending is completely normal, not a client bug (see
                    # await_tool_call_decision) -- tell them why it won't go
                    # through instead of silently dropping it or, worse,
                    # spawning a concurrent turn on the same session_id that
                    # would just queue up behind the per-session lock anyway
                    # with no feedback. Scoped to THIS message's session_id
                    # only -- an unrelated concurrent session's pending
                    # decision must never block a different session's chat.
                    incoming_session_id = msg.get("session_id")
                    if incoming_session_id in pending_decision_sessions.values():
                        await websocket.send_json(
                            {
                                "type": "error",
                                "code": "AWAITING_TOOL_DECISION",
                                "session_id": incoming_session_id,
                                "message": "Catalase is waiting for you to Accept or Reject a pending action.",
                                "hint": "Respond to the proposal above, then send your message again.",
                            }
                        )
                        continue
                    _spawn_turn(_handle_chat(websocket, msg, cost_tracker, send_lock=send_lock, pending_injections=pending_injections), session_id=incoming_session_id)
                    continue

                if msg_type == "remember":
                    await _handle_remember(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "agent_chat":
                    agent_session_id = msg.get("session_id")
                    if agent_session_id in pending_decision_sessions.values():
                        await websocket.send_json(
                            {
                                "type": "error",
                                "code": "AWAITING_TOOL_DECISION",
                                "session_id": agent_session_id,
                                "message": "Catalase is waiting for you to Accept or Reject a pending action.",
                                "hint": "Respond to the proposal above, then send your message again.",
                            }
                        )
                        continue
                    _spawn_turn(_handle_agent_chat(websocket, msg, send_lock=send_lock, await_decision=await_tool_call_decision, live_mode_overrides=live_mode_overrides, pending_injections=pending_injections), session_id=agent_session_id)
                    continue

                if msg_type == "set_permission_mode":
                    # Mid-task permission switch: takes effect on the next
                    # tool call of any in-flight agent turn on this session
                    # (the loop re-reads live_mode_overrides per call), not
                    # just on future turns. Plan is deliberately NOT settable
                    # here -- plan is a turn-scoped choice made in the mode
                    # dropdown when sending a message, not a gating mode an
                    # in-flight task can be switched into.
                    mode = msg.get("mode")
                    mode_session_id = msg.get("session_id")
                    if mode in ("manual", "auto", "edit_automatically") and mode_session_id:
                        live_mode_overrides[mode_session_id] = mode
                        # Through send_lock like every spawned task's send --
                        # an in-flight turn may be emitting to this same
                        # socket right now, and Starlette's WebSocket.send is
                        # not documented safe for concurrent callers. (The
                        # older inline replies -- pong etc. -- predate the
                        # concurrency work; new surface should not repeat
                        # that exposure.)
                        async with send_lock:
                            await websocket.send_json({"type": "permission_mode_changed", "session_id": mode_session_id, "mode": mode})
                    else:
                        await websocket.send_json(
                            {
                                "type": "error",
                                "code": "BAD_REQUEST",
                                "session_id": mode_session_id,
                                "message": "set_permission_mode needs a session_id and mode of manual, auto, or edit_automatically.",
                                "hint": "This is a bug in the client — please report it.",
                            }
                        )
                    continue

                if msg_type == "cancel_turn":
                    # Interrupt one session's running turn. The client used
                    # to have to close the WebSocket to stop a run, which
                    # tore down every other session on the connection and
                    # forced a reconnect; cancelling the task is surgical.
                    cancel_session_id = msg.get("session_id")
                    task = turn_tasks_by_session.get(cancel_session_id) if cancel_session_id else None
                    cancelled = bool(task and not task.done())
                    if cancelled:
                        task.cancel()
                    async with send_lock:
                        await websocket.send_json({
                            "type": "turn_cancelled",
                            "session_id": cancel_session_id,
                            "cancelled": cancelled,
                        })
                    continue

                if msg_type == "inject_context":
                    # Append a mid-task note to the in-flight agent session.
                    # _handle_agent_chat drains this buffer before the next LLM
                    # turn — no code change is needed inside that function
                    # because it already reads from pending_injections via the
                    # reference passed below. Ack immediately so the UI can
                    # show the "delivered" chip without waiting for the turn to
                    # consume the injection.
                    inject_session_id = msg.get("session_id")
                    inject_text = (msg.get("text") or "").strip()
                    if inject_session_id and inject_text:
                        pending_injections.setdefault(inject_session_id, []).append(inject_text)
                        async with send_lock:
                            await websocket.send_json({
                                "type": "injection_received",
                                "session_id": inject_session_id,
                                "text": inject_text,
                            })
                    else:
                        await websocket.send_json({
                            "type": "error",
                            "code": "BAD_REQUEST",
                            "message": "inject_context requires session_id and non-empty text.",
                        })
                    continue

                if msg_type == "undo_tool_call":
                    await _handle_undo_tool_call(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "get_usage":
                    await websocket.send_json(
                        {
                            "type": "usage_report",
                            "cumulative_cost": cost_tracker.cumulative_cost,
                            "budget_cap": msg.get("budget_cap", cost_tracker.default_budget),
                            "per_model": cost_tracker.usage_breakdown(),
                        }
                    )
                    continue

                if msg_type == "list_sessions":
                    await _handle_list_sessions(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "create_session":
                    await _handle_create_session(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "rename_session":
                    await _handle_rename_session(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "archive_session":
                    await _handle_archive_session(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "rewind_to_turn":
                    await _handle_rewind_to_turn(websocket, msg, send_lock=send_lock)
                    continue

                if msg_type == "fork_from_turn":
                    await _handle_fork_from_turn(websocket, msg, send_lock=send_lock)
                    continue

                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "UNKNOWN_MESSAGE_TYPE",
                        "message": f"Unknown message type: '{msg_type}'.",
                        "hint": "This is a bug in the client — please report it.",
                    }
                )
            except Exception:
                # Guards the message loop itself: a bug in a handler (or an
                # exception _handle_chat's own try/except didn't anticipate)
                # must not silently kill the connection or crash the server
                # process — always tell the client something went wrong and
                # keep listening for the next message.
                logger.exception("unhandled error in websocket message loop")
                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "INTERNAL_ERROR",
                        "message": "An unexpected error occurred handling that message.",
                        "hint": "Check the ai-backend logs for details.",
                    }
                )
    except WebSocketDisconnect:
        logger.info("client disconnected")
    finally:
        # A dropped connection must not leave orphaned background turns
        # running unseen — cancel whatever's still in flight for this
        # connection rather than letting it keep burning API budget with
        # no one able to receive its output. Cancelling alone only
        # *requests* cancellation; without awaiting the tasks here, they
        # can keep running (mid-await, e.g. resuming from an
        # agent_completion/await_tool_call_decision future) after ws_root
        # has already returned — racing PMP-lock release and any stray
        # websocket.send_json against a connection nobody is watching
        # anymore. Wait for them all to actually unwind before we exit.
        pending = [task for task in list(inflight_tasks) if not task.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


def _load_project_instructions(root: str) -> str | None:
    """Read CATALASE.md or CLAUDE.md from the workspace root (first found wins).

    Returns the stripped file contents, or None if neither file exists or both
    are empty.  Logged at DEBUG so it is visible in dev but not noisy in prod.
    """
    if not root:
        return None
    for name in ("CATALASE.md", "CLAUDE.md"):
        fpath = os.path.join(root, name)
        try:
            with open(fpath, encoding="utf-8") as f:
                content = f.read().strip()
                if content:
                    logger.debug("[project-instructions] loaded %d chars from %s", len(content), fpath)
                    return content
        except (OSError, IOError, UnicodeDecodeError, ValueError):
            pass
    return None


async def _handle_chat(websocket: WebSocket, msg: dict, cost_tracker: CostTracker, *, send_lock: asyncio.Lock, pending_injections: dict[str, list[str]] | None = None) -> None:
    """Route a chat request, stream tokens back, update cost meter.

    Request shape (Section 13.2):
      {type:"chat", model:"auto", message:str, open_files:[...], budget_remaining: float, side_question: bool}
    Response chunks:
      {type:"token"|"cost"|"done"|"error", delta, cumulative_cost}

    side_question (spec Agent Interaction Model, "/btw"): a question the
    user wants answered without derailing or polluting the main
    conversation thread — it does NOT get appended to PMP's persisted
    conversation_turns (so /session/history restore never replays a side
    question as if it were part of the main thread) and does NOT get PMP's
    relevant-context injection prepended (a side question is deliberately
    asked out-of-band; auto-injecting the running conversation's context
    into it would defeat the point). It still streams/costs/counts against
    the budget exactly like a normal chat message — those are orthogonal
    to which thread the exchange belongs to.
    """
    message = msg.get("message", "")
    requested_model = msg.get("model", "auto")
    side_question = bool(msg.get("side_question"))
    # Chat image attachment: renderer sends data: URLs (see chatPanel.js's
    # attach button). The litellm cloud path forwards these as structured
    # vision content; the Claude Code CLI path (claude_code_cli.py) writes
    # them to real temp files and references the paths in the prompt text,
    # verified live against the installed CLI's own file-reading behavior
    # (see _write_images_to_temp_files's docstring). Ollama's plain
    # /api/generate path and the OTHER coding-plan CLIs (Copilot, Codex,
    # Gemini CLI, etc. -- CLI_CODING_PLAN_MODEL_IDS) still don't have any
    # such mechanism, so an attachment against one of those is reported
    # back as an explicit, actionable error rather than silently answering
    # as if the image were never sent.
    images = msg.get("images") or []
    # Session Context Memory (spec Section 5): both optional so chat still
    # works with no workspace open (matches every other workspace-scoped
    # feature — repo map, git panel — none of which require a folder).
    root = msg.get("root")
    session_id = msg.get("session_id")

    # Real concurrent multi-agent execution: tag every event this turn
    # emits with its session_id so the renderer (which may have several
    # sessions running at once, interleaved on one WebSocket) can tell them
    # apart. emit() also serializes the actual socket write against other
    # concurrent turns' sends via send_lock, since Starlette's send() isn't
    # documented safe for concurrent callers.
    async def emit(payload: dict) -> None:
        async with send_lock:
            await websocket.send_json({**payload, "session_id": session_id})

    pmp = _get_pmp_store(root) if root else None
    user_turn_id: int | None = None
    if pmp and session_id and not side_question:
        async with pmp._lock:
            user_turn_id = pmp.append_turn(session_id, "user", message)
            pmp.touch_session(session_id)

    # Catalase Memory Protocol (spec Section 5): inject relevant recorded
    # decisions/conventions/architecture notes into the actual prompt sent
    # to the model — not just persisted for later restore. The persisted
    # conversation_turns entry above stays the raw user message (so
    # /session/history and chat restore show what the user actually typed,
    # not an internally-augmented version); only the outgoing model_input
    # below carries the injected context. Skipped entirely for a side
    # question — see the side_question docstring note above.
    model_input = message
    if pmp and not side_question:
        context_blocks: list[str] = []

        async with pmp._lock:
            relevant_records = pmp.relevant(message, limit=3)
        if relevant_records:
            context_lines = [f"- ({r.type}) {r.text}" for r in relevant_records]
            context_blocks.append("Relevant project context from prior sessions:\n" + "\n".join(context_lines))

        # Conversation history. Without this every message was an isolated
        # completion, so an ordinary follow-up ("now make it async") had no
        # referent and the model answered as if the earlier turn never
        # happened. This is also what IT-07 checks: switching models
        # mid-session must keep the thread, which is only possible if the
        # thread is actually carried in the request.
        #
        # The turn just persisted above is excluded — it *is* the current
        # message, and repeating it as history makes the model think the
        # user asked twice. Bounded to the last few turns because the whole
        # transcript would blow past the context window on a long session
        # and push out the code that matters.
        if session_id:
            async with pmp._lock:
                prior = pmp.history(session_id, limit=CHAT_HISTORY_TURNS + 1)[:-1][-CHAT_HISTORY_TURNS:]
            if prior:
                turns = "\n".join(
                    f"{_turn_role_label(role)}: {content}" for role, content in prior
                )
                context_blocks.append("Earlier in this conversation:\n" + turns)

        if context_blocks:
            model_input = "\n\n".join(context_blocks) + f"\n\nUser message: {message}"
    # F6 — project instructions (CATALASE.md / CLAUDE.md auto-loading):
    # Prepend workspace instructions before every non-side-question turn, just
    # like Claude Code CLI reads CLAUDE.md at the start of every session.
    if root and not side_question:
        _proj_md = _load_project_instructions(root)
        if _proj_md:
            model_input = f"[Project instructions]\n{_proj_md}\n\n{model_input}"
    # Mid-task injections for plain chat. Previously only _handle_agent_chat
    # received pending_injections, so text injected during a plain-chat turn
    # (every non-agent provider: Z.ai, OpenAI chat, ...) was buffered and
    # never read by anything -- it silently vanished. A side question is
    # deliberately out-of-band, so it does not drain the buffer.
    if pending_injections is not None and session_id and not side_question:
        buffered = pending_injections.pop(session_id, [])
        if buffered:
            notes = "\n".join(f"- {t}" for t in buffered)
            model_input = f"[User follow-up]\n{notes}\n\n{model_input}"
    # Context-window usage indicator (Claude Code VS Code extension parity
    # gap): record the actual outgoing prompt size now, before the model
    # string is even resolved below, since model_input is fixed at this
    # point and is what really occupies the window (history + PMP context +
    # the user's message), not just what the user typed.
    cost_tracker.record_input_tokens(prompt_text=model_input)
    # The session budget CAP is client-configured (spec: user sets it in
    # Settings) but how much of it is already spent is tracked server-side
    # in cost_tracker, not trusted from the client — a client that reported
    # its own "remaining" number could just never report reaching zero.
    budget_cap = msg.get("budget_cap", cost_tracker.default_budget)
    budget_remaining_before = cost_tracker.remaining(budget_cap)
    # BYOK: the renderer sends every provider's configured key with each
    # request (chatPanel.js reads all of them via window.catalase.settings,
    # not just the selected model's provider) so the fallback chain below
    # can actually try a different provider on failure — a single api_key
    # field would only ever cover the originally-requested model, making
    # fallback impossible whenever the primary provider is the one failing.
    # Never a process-wide env var; per-request only.
    api_keys = msg.get("api_keys") or {}
    # v0.0.6-alpha: optional sandboxed HOME dir for a specific CLI coding-plan
    # profile. When present (chat uses a model row like
    # "Claude Code (Pro/Max) — Sonnet — Work"), the Claude Code CLI subprocess
    # runs with HOME / USERPROFILE / APPDATA pointing at this dir — the vendor
    # CLI then reads credentials from the profile's own `.claude/` sandbox,
    # not the real user HOME. None = legacy single-account inherited env.
    cli_profile_home = msg.get("cli_profile_home")

    # Privacy: local-only mode is also enforced client-side (chatPanel.js
    # forces the model selection before this request is even sent), but
    # that alone means a modified/buggy client is the only thing standing
    # between "on" and a real cloud call — the spec's own UX-07 says this
    # must be verified by zero network calls, not just a UI hint, so it's
    # enforced again here, authoritatively, regardless of what the client
    # already did.
    privacy_mode_strict = bool(msg.get("local_only"))

    decision = router.classify(message, task="chat", budget_remaining=budget_remaining_before, privacy_mode_strict=privacy_mode_strict)
    model = requested_model if requested_model != "auto" else decision.model

    if privacy_mode_strict and not is_local_model(model):
        model = LOCAL_FALLBACK_MODEL

    # Hard cap: budget already exhausted before this request even starts —
    # force the cheapest local model rather than let one more cloud call
    # blow through the cap (UT-04/IT-05: "on reaching cap, auto-switch to
    # cheapest available local model + user notification").
    hard_capped = False
    if budget_remaining_before <= 0 and not is_local_model(model):
        model = LOCAL_FALLBACK_MODEL
        hard_capped = True

    try:
        cumulative_cost = 0.0
        if hard_capped:
            await emit(
                {
                    "type": "budget_alert",
                    "level": "capped",
                    "message": f"Session budget cap (${budget_cap:.2f}) reached — switched to a local model for this request.",
                    "cumulative_cost": cost_tracker.cumulative_cost,
                    "budget_cap": budget_cap,
                }
            )
        # One-click model switching (spec Section 1, Pillar 5): the model
        # string alone decides the backend. No config file, no per-provider
        # setup step in application code — Ollama models go straight to the
        # local daemon for lowest latency; everything else (Claude, GPT,
        # GLM-4, OpenRouter, ...) goes through litellm's unified API with a
        # fallback chain (spec: "Claude 429 -> GLM-4 within 2s") that tries
        # the next provider with a configured key on a retryable failure.
        model_used = model  # may change mid-request if fallback kicks in — see below
        fallback_notified = False
        crossed_80_percent_alert_sent = False
        assistant_text_parts: list[str] = []

        async def _emit_token(delta: str) -> None:
            nonlocal cumulative_cost, crossed_80_percent_alert_sent
            assistant_text_parts.append(delta)
            cumulative_cost = cost_tracker.add_tokens(model=model_used, text=delta)
            await emit({"type": "token", "delta": delta, "cumulative_cost": cumulative_cost})
            # 80%-of-cap alert (UT-04): fire once per session the first time
            # the running total crosses the threshold, not on every token.
            if not crossed_80_percent_alert_sent and budget_cap > 0 and cumulative_cost >= budget_cap * 0.8:
                crossed_80_percent_alert_sent = True
                await emit(
                    {
                        "type": "budget_alert",
                        "level": "warning",
                        "message": f"You've used 80% of your ${budget_cap:.2f} session budget (${cumulative_cost:.2f} spent).",
                        "cumulative_cost": cumulative_cost,
                        "budget_cap": budget_cap,
                    }
                )

        is_cli_model, cli_model_alias = _parse_claude_code_cli_model(model)
        # Claude Code CLI genuinely supports images now (temp-file-path
        # mechanism in claude_code_cli.py) -- excluded from this block.
        # Other CLI providers (Copilot, Codex, Gemini CLI, etc.) and plain
        # Ollama still have no such path. `is_cli_model` must be excluded
        # from BOTH halves of this check, not just checked directly: a
        # real bug caught live via Playwright -- is_local_model()'s own
        # "has a colon, no slash" Ollama-tag heuristic independently
        # matches "claude-code-cli:sonnet" too (the exact string-shape
        # collision _parse_claude_code_cli_model's docstring already warns
        # about for a different code path), so removing `is_cli_model`
        # from the OR's first term alone still left this block firing via
        # its second term.
        cli_provider_id, cli_provider_model = _parse_cli_provider_model(model)
        if images and not is_cli_model and (cli_provider_id is not None or is_local_model(model)):
            await emit(
                {
                    "type": "error",
                    "code": "IMAGES_NOT_SUPPORTED",
                    "message": f"'{model}' cannot accept image attachments.",
                    "hint": "Switch to a cloud vision model (e.g. Claude Sonnet 5, GPT-4o, Gemini, Claude Code Pro/Max) to send images.",
                }
            )
            return

        if is_cli_model:
            async for delta in claude_code_cli_stream_chat(message=model_input, model=cli_model_alias, images=images, root=root, cli_profile_home=cli_profile_home):
                await _emit_token(delta)
        elif cli_provider_id is not None:
            # Other vendors' coding-plan CLIs (Copilot, Codex, Gemini,
            # opencode). Same contract as the Claude adapter — plain text
            # deltas — so nothing downstream needs to know which CLI
            # answered. cli_provider_model carries a specific model choice
            # for providers whose model_flag is set (opencode-cli today) —
            # None for every other CLI provider, where provider id IS the
            # model id, unchanged from before this parse was generalized.
            async for delta in coding_plan_stream_cli_chat(provider_id=cli_provider_id, message=model_input, model=cli_provider_model):
                await _emit_token(delta)
        elif is_local_model(model):
            async for delta in local_inference.stream_chat(ollama, model=model, message=model_input):
                await _emit_token(delta)
        else:
            effort = msg.get("effort")  # Effort-level picker (Claude Code parity gap): "low"|"medium"|"high", ignored for models that don't support it
            thinking = bool(msg.get("thinking"))  # Claude extended thinking, ignored for models that don't support it
            async for used_model, delta in stream_completion_with_fallback(model=model, message=model_input, api_keys=api_keys, images=images, effort=effort, thinking=thinking):
                if used_model != model_used and not fallback_notified:
                    fallback_notified = True
                    await emit(
                        {
                            "type": "fallback",
                            "from_model": model,
                            "to_model": used_model,
                            "message": f"'{model}' was unavailable — switched to '{used_model}'.",
                        }
                    )
                model_used = used_model
                await _emit_token(delta)
        model = model_used
        cost_tracker.record_turn(model=model)

        if pmp and session_id and not side_question:
            async with pmp._lock:
                pmp.append_turn(session_id, "assistant", "".join(assistant_text_parts))
        await emit(
            {
                "type": "done",
                "total_tokens": cost_tracker.last_totals(),
                "total_cost": cumulative_cost,
                "model": model,
                "tier": decision.tier,
                "hard_capped": hard_capped,
                "context_usage": cost_tracker.context_usage(model=model),
                # Rewind/Fork target a specific persisted user turn
                # (pmp.append_turn's id, computed above when the turn was
                # recorded) — without it here, the renderer's live-streamed
                # bubble never gets a data-turn-id and the hover Rewind/Fork
                # buttons silently never appear until a full page reload
                # re-fetches /session/history (which does carry turn ids).
                # Found via an exhaustive rewind repro that hovered the just-
                # sent turn and got nothing (2026-09-11).
                "user_turn_id": user_turn_id,
            }
        )
    except Exception as exc:
        logger.exception("chat handling failed (model=%s)", model)
        error = classify_exception(exc, model=model)
        await emit(error.to_dict())
        # Without this, a client that (reasonably) waits for a terminal
        # "done"/"error" pair to know the turn ended would hang forever
        # after a mid-stream exception -- error.to_dict() alone was never a
        # promised terminal signal the same way "done" is on the success
        # path above. Found via a test whose fake raised mid-stream and
        # then hung on receive_json() waiting for a "done" that never came.
        # Same field shape as the success path's "done" (chatPanel.js reads
        # data.model/data.total_cost unconditionally) so this doesn't trade
        # one hang for a renderer-side "Cannot read total_cost of
        # undefined" crash instead.
        await emit(
            {
                "type": "done",
                "total_tokens": cost_tracker.last_totals(),
                "total_cost": cost_tracker.cumulative_cost,
                "model": model,
                "tier": None,
                "hard_capped": False,
            }
        )


async def _handle_remember(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """The /remember command, sent over the WebSocket the same way as a
    chat message (so the renderer's existing single-input chat box can
    trigger it — see chatPanel.js's slash-command handling) rather than a
    separate REST round trip mid-conversation."""
    root = msg.get("root")
    text = msg.get("text", "")
    record_type = msg.get("record_type", "NOTE")
    if not root or not text:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "/remember requires an open workspace and non-empty text.", "hint": "Open a folder first."}
            )
        return
    pmp = _get_pmp_store(root)
    try:
        async with pmp._lock:
            record = pmp.remember(text, record_type=record_type)
    except ValueError as exc:
        async with send_lock:
            await websocket.send_json({"type": "error", "code": "INVALID_RECORD_TYPE", "message": str(exc), "hint": "Valid types: DECISION, CONVENTION, ARCHITECTURE, NOTE."})
        return
    async with send_lock:
        await websocket.send_json({"type": "remembered", "id": record.id, "record_type": record.type, "text": record.text})


# Cap on how much of a file is sent as "before" content in a diff preview.
# A proposal payload carrying an entire multi-MB file would bloat the
# WebSocket message and the diff view for no benefit — the point is letting
# the user review a change, not transferring the whole file a second time.
MAX_DIFF_PREVIEW_CHARS = 200_000


def _build_write_file_preview(root: str | None, arguments: dict) -> dict | None:
    """Builds the {before, after} pair for a real inline diff at proposal
    time (matches the Claude Code VS Code extension's review flow: a diff
    appears before you approve, not a raw JSON args dump). Returns None
    on anything that would prevent a meaningful diff — no workspace, a
    malformed path, a path that resolves outside the workspace, or a
    binary/unreadable existing file — so the caller can fall back to
    showing the raw arguments rather than crash the whole proposal."""
    if not root:
        return None
    relative_path = arguments.get("path")
    new_content = arguments.get("content")
    if not relative_path or new_content is None:
        return None
    try:
        target = resolve_within_workspace(root, relative_path)
    except (PermissionError, ValueError, OSError):
        return None

    before = ""
    existed = target.exists()
    if existed:
        try:
            before = target.read_text(encoding="utf-8", errors="strict")
        except (UnicodeDecodeError, OSError):
            # Binary or unreadable — a text diff against garbage bytes is
            # worse than no diff; the raw-arguments fallback still applies.
            return None

    return {
        "path": relative_path,
        "existed": existed,
        "before": before[:MAX_DIFF_PREVIEW_CHARS],
        "after": str(new_content)[:MAX_DIFF_PREVIEW_CHARS],
        "truncated": len(before) > MAX_DIFF_PREVIEW_CHARS or len(str(new_content)) > MAX_DIFF_PREVIEW_CHARS,
    }


async def _handle_agent_chat(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock, await_decision, live_mode_overrides: dict[str, str] | None = None, pending_injections: dict[str, list[str]] | None = None) -> None:
    """Agent mode with real tool-calling (spec Phase 4: Agent Interaction
    Model). Three permission modes built so far — Plan is still TODO:
      - manual (default): every tool call pauses for explicit accept/reject.
      - auto: a low-risk call (classify_tool_call_risk == "low") executes
        immediately with no round trip; a high-risk call still pauses for
        accept/reject, same as manual — Auto only removes the interruption
        for the cases TODO.md calls out as safe to silently approve
        ("single-file, non-destructive"), never for the high-risk ones.
      - edit_automatically: every call executes immediately with no round
        trip at all, regardless of risk (spec: "fastest, highest trust —
        pairs naturally with local/cheap models where mistakes are
        low-cost to redo"). Deliberately still classifies and reports risk
        in the proposal payload (so the UI can still show a risk badge)
        even though it never blocks on it — visibility without a gate.

    Request shape:
      {type:"agent_chat", model, message, root, api_keys, permission_mode}
    Response messages (repeats per tool-call round until the model
    responds with plain content and no further tool calls):
      {type:"agent_text", delta}                                  -- final assistant text
      {type:"tool_call_proposed", id, name, arguments, risk, auto_approved}
      {type:"tool_call_result", id, ok, result|error}              -- after execution
      {type:"agent_done"} | {type:"error", ...}
    In manual mode, or for a high-risk call in auto mode, the client must
    respond to a proposal with:
      {type:"tool_call_decision", id, approved: bool}
    A low-risk call in auto mode sends tool_call_proposed with
    auto_approved:true purely for UI visibility (Activity Dashboard /
    chat log) — the client must NOT send a decision for it; the backend
    executes it immediately without waiting.
    """
    model = msg.get("model", "auto")
    message = msg.get("message", "")
    root = msg.get("root")
    api_keys = msg.get("api_keys") or {}
    cli_profile_home = msg.get("cli_profile_home")  # v0.0.6-alpha; see _handle_chat
    # Image attachments (data: URLs), same shape and same support matrix as plain chat: cloud models get
    # structured vision content, Claude Code CLI reads them from temp files, local models and the other
    # coding-plan CLIs are refused with IMAGES_NOT_SUPPORTED. Agent and Plan mode no longer differ from Chat.
    images = msg.get("images") or []
    # Session Context Memory (spec Section 5), same as plain chat's
    # _handle_chat -- previously entirely absent from agent mode, which is
    # exactly the reported bug: "it does not maintain context, it treats
    # each message as a new request." Every agent turn built a fresh
    # messages=[...] with only the current text, so a follow-up like "now
    # make it async" had no idea what "it" referred to. session_id is
    # optional (older/other clients that don't send one still work, just
    # without cross-turn memory) but chatPanel.js's agent_chat request now
    # always includes it, matching what it already sends for plain chat.
    session_id = msg.get("session_id")

    # Real concurrent multi-agent execution: same emit() pattern as
    # _handle_chat -- tags every event with session_id and serializes the
    # actual socket write against other concurrent turns' sends.
    async def emit(payload: dict) -> None:
        async with send_lock:
            await websocket.send_json({**payload, "session_id": session_id})

    pmp = _get_pmp_store(root) if root else None
    permission_mode = msg.get("permission_mode", "manual")
    effort = msg.get("effort")  # "low"|"medium"|"high" — also scales the tool-round budget below
    thinking = bool(msg.get("thinking"))  # Claude extended thinking, same as the plain-chat handler; agent_completion gates it by model
    if permission_mode not in ("manual", "auto", "edit_automatically", "plan"):
        permission_mode = "manual"
    # Live mode switching (2026-10-29, user-reported: flipping the permission
    # dropdown mid-task changed nothing operationally until the NEXT message).
    # This turn's own permission_mode seeds the per-connection override map
    # for its session, so the newest selection always wins regardless of
    # whether it arrived via a turn start or a mid-turn set_permission_mode
    # message. The loop below re-reads this map for EVERY tool call, so a
    # mode flipped while a long agent task is running takes effect on the
    # very next call, not after the task ends.
    if live_mode_overrides is not None and permission_mode != "plan":
        live_mode_overrides[session_id] = permission_mode
    # Plan mode's second round (Execute): the client re-sends the same
    # conversation with the approved plan text as extra context and a flag
    # saying "now actually do it" — executes as a normal tool-calling loop
    # (manual gating, same as the default mode) rather than a bespoke path.
    executing_plan = bool(msg.get("execute_plan"))
    if not root:
        await emit(
            {"type": "error", "code": "BAD_REQUEST", "message": "Agent mode requires an open workspace.", "hint": "Open a folder first."}
        )
        return

    provider = provider_for_model(model)
    agent_api_base: str | None = None
    if provider == "zhipu":
        # Two possible keys/hosts (BYOK vs Coding Plan) — resolve together,
        # same reasoning as stream_completion_with_fallback's fix.
        api_key, agent_api_base = resolve_zhipu_key_and_base(api_keys)
    else:
        api_key = api_keys.get(provider) if provider else None

    # Persist the user's turn and build the same "Earlier in this
    # conversation: ..." + relevant-PMP-record preamble plain chat already
    # gets — see _handle_chat above for the identical pattern. Not applied
    # when executing an approved plan (that branch below builds its own
    # message referencing the just-proposed plan text, which already
    # carries the needed continuity) or when re-entering plan mode's
    # deliberately context-free first round.
    user_turn_id: int | None = None
    if pmp and session_id:
        async with pmp._lock:
            user_turn_id = pmp.append_turn(session_id, "user", message)
            pmp.touch_session(session_id)
    agent_input = message
    if pmp and not executing_plan:
        context_blocks: list[str] = []
        async with pmp._lock:
            relevant_records = pmp.relevant(message, limit=3)
        if relevant_records:
            context_lines = [f"- ({r.type}) {r.text}" for r in relevant_records]
            context_blocks.append("Relevant project context from prior sessions:\n" + "\n".join(context_lines))
        if session_id:
            async with pmp._lock:
                prior = pmp.history(session_id, limit=CHAT_HISTORY_TURNS + 1)[:-1][-CHAT_HISTORY_TURNS:]
            if prior:
                turns = "\n".join(f"{_turn_role_label(role)}: {content}" for role, content in prior)
                context_blocks.append("Earlier in this conversation:\n" + turns)
        if context_blocks:
            agent_input = "\n\n".join(context_blocks) + f"\n\nUser message: {message}"
    # F6 — project instructions: same as _handle_chat but skip if we are
    # resuming a plan (the plan was already built with the instructions once).
    if root and not executing_plan:
        _proj_md = _load_project_instructions(root)
        if _proj_md:
            agent_input = f"[Project instructions]\n{_proj_md}\n\n{agent_input}"
    # Mid-task injections: drain any context the user typed while this session
    # was busy (inject_context WS messages). Prepended as a [User follow-up]
    # note so the model sees them as extra context for the current task.
    if pending_injections is not None and session_id:
        buffered = pending_injections.pop(session_id, [])
        if buffered:
            notes = "\n".join(f"- {t}" for t in buffered)
            agent_input = f"[User follow-up]\n{notes}\n\n{agent_input}"

    # The Claude Code CLI is its own agent with native file/bash tools, and
    # "claude-code-cli" (or "claude-code-cli:<alias>") is a synthetic model
    # id — passing it to litellm below fails, since it isn't a real litellm
    # provider string. Parsed here, before the Plan-mode branch too: Plan
    # mode's own prompt used to pass the raw `model` straight to
    # agent_completion regardless of which model was selected, so choosing
    # a CLI model in Plan mode reached litellm and failed with
    # CONNECTION_FAILED (litellm tried routing it to Ollama, since a bare
    # "claude-code-cli:opus" string parses as a local-model id) instead of
    # actually asking the CLI for a plan.
    is_cli_model, cli_model_alias = _parse_claude_code_cli_model(model)

    if images and not is_cli_model and (_parse_cli_provider_model(model)[0] is not None or is_local_model(model)):
        await emit(
            {
                "type": "error",
                "code": "IMAGES_NOT_SUPPORTED",
                "message": f"'{model}' cannot accept image attachments.",
                "hint": "Switch to a cloud vision model (e.g. Claude Sonnet 5, GPT-4o, Gemini, Claude Code Pro/Max) to send images.",
            }
        )
        return

    if permission_mode == "plan" and not executing_plan:
        # Plan mode's first round: ask the model to describe files to touch,
        # commands to run, and why — as plain text, with NO tools available
        # at all, so it's structurally impossible for this turn to make any
        # change (no accidental writes from a model that "plans by doing").
        plan_prompt = (
            "Before making any changes, write a short plan for how you would accomplish this task. "
            "List the files you would create or edit, any shell commands you would run, and briefly why. "
            "Do not perform any actions yet — only describe the plan as plain text.\n\n"
            f"Task: {agent_input}"
        )
        try:
            if is_cli_model:
                plan_text = ""
                async for delta in claude_code_cli_stream_chat(message=plan_prompt, model=cli_model_alias, cli_profile_home=cli_profile_home, **({"images": images, "root": root} if images else {})):
                    plan_text += delta
                await emit({"type": "plan_proposed", "plan": plan_text})
            else:
                response = await agent_completion(model=model, messages=[{"role": "user", "content": _build_user_content(plan_prompt, images)}], tools=[], api_key=api_key, api_base=agent_api_base, thinking=thinking)
                await emit({"type": "plan_proposed", "plan": response["content"] or ""})
        except Exception as exc:
            logger.exception("plan generation failed (model=%s)", model)
            error = classify_exception(exc, model=model)
            await emit(error.to_dict())
        return

    if is_cli_model:
        # Accumulated the same way _handle_chat's plain-chat path and the
        # litellm-based agent branch below both already do (assistant_text_parts
        # / final_assistant_text) -- found live (2026-10-01, user-reported):
        # this branch streamed agent_text deltas to the client and called
        # agent_done, but never once called pmp.append_turn(..., "assistant",
        # ...) the way every other reply path does. The user's own turn WAS
        # persisted (line ~2058, above, before this branch), so Resume Session
        # restored every question but silently dropped every answer --
        # "resumed my questions but not the responses." Claude Code (Pro/Max)
        # routes through exactly this branch, so any session that used it in
        # Agent mode lost its assistant history entirely.
        cli_assistant_text_parts: list[str] = []
        # Same resume-completeness fix as the litellm branch below: the CLI's
        # tool activity was never persisted either, so a resumed session
        # showed none of the work it visibly did. Proposals are buffered by
        # id so each result can be recorded with its tool's name/arguments.
        cli_tool_proposals: dict[str, dict] = {}
        cli_tool_events: list[tuple[str, str]] = []
        try:
            async for kind, payload in claude_code_cli_stream_agent_chat(
                message=agent_input, root=root, permission_mode=permission_mode, model=cli_model_alias,
                cli_profile_home=cli_profile_home, **({"images": images} if images else {}),
            ):
                if kind == "agent_text":
                    cli_assistant_text_parts.append(payload)
                    await emit({"type": "agent_text", "delta": payload})
                elif kind == "tool_call_proposed":
                    cli_tool_proposals[payload.get("id", "")] = payload
                    await emit({"type": "tool_call_proposed", **payload})
                elif kind == "tool_call_result":
                    proposal = cli_tool_proposals.get(payload.get("id", ""), {})
                    cli_tool_events.append(("tool", json.dumps({
                        "name": proposal.get("name", "unknown"),
                        "arguments": (proposal.get("arguments") if len(json.dumps(proposal.get("arguments") or {})) <= 400 else json.dumps(proposal.get("arguments") or {})[:400] + "…"),
                        "ok": bool(payload.get("ok", True)),
                        "detail": (payload.get("error") or payload.get("result") or "")[:400],
                    })))
                    await emit({"type": "tool_call_result", **payload})
                elif kind == "error":
                    await emit({"type": "error", **payload})
        except Exception as exc:
            logger.exception("claude-code-cli agent run failed")
            err = classify_exception(exc, model=model)
            await emit(err.to_dict())
        cli_final_assistant_text = "".join(cli_assistant_text_parts)
        if pmp and session_id:
            async with pmp._lock:
                # Tool events first (chronological), then the text -- same
                # ordering the litellm branch's turn_log flushes in.
                for role, content in cli_tool_events:
                    pmp.append_turn(session_id, role, content)
                if cli_final_assistant_text:
                    pmp.append_turn(session_id, "assistant", cli_final_assistant_text)
                pmp.touch_session(session_id)
        await emit({"type": "agent_done"})
        return

    messages = [{"role": "user", "content": _build_user_content(agent_input, images)}]
    if permission_mode == "plan" and executing_plan:
        approved_plan = msg.get("plan", "")
        messages = [
            {
                "role": "user",
                "content": _build_user_content(f"Task: {message}\n\nYou already proposed this plan and the user approved it — execute it now using the available tools:\n{approved_plan}", images),
            }
        ]
        # Executing an approved plan defaults to manual gating — approving a
        # plan isn't the same as approving every individual write. But a mode
        # the user chose AFTER the plan was drafted (live_mode_overrides, via
        # set_permission_mode or a newer turn) wins over that default:
        # RCA 2026-10-29 — this used to be an unconditional "manual", so a
        # user who approved a plan and then picked "Don't ask" got per-call
        # prompts anyway.
        permission_mode = (live_mode_overrides or {}).get(session_id, "manual")
    # Hard cap on tool-call rounds — a misbehaving model that keeps calling
    # tools forever must not turn one chat message into an unbounded loop.
    # Found live (2026-09-10): a legitimate build-and-verify task burns 8
    # rounds on real work (read sources, edit, run tests, read failures,
    # re-edit) — an agent doing everything right could still hit the old flat
    # cap of 8 and die with TOO_MANY_TOOL_ROUNDS. The budget scales with the
    # effort picker. Raised twice now (2026-10-01, user-reported both times:
    # a real multi-page SEO-audit-and-fix task legitimately needed more than
    # either the original 12 or the first-raise 24) -- 150/200/300 by effort
    # tier. This alone doesn't remove the ceiling, just moves it much further
    # out; the real fix for what happens AT the ceiling is the
    # checkpoint-on-exhaustion behavior below, which is what actually ends
    # the dead-end regardless of where the number sits.
    MAX_ROUNDS = {"low": 150, "medium": 200, "high": 300}.get(effort, 200)

    # MCP (Model Context Protocol) support (Claude Code VS Code extension
    # parity gap): connect to whatever's configured in this workspace's
    # .catalase/mcp_servers.json (mcp_client.py), merge their tools
    # alongside the built-ins for this turn. Connections are cached per
    # workspace (mcp_client.get_mcp_manager) so this is a no-op after the
    # first turn in a session, not a fresh subprocess spawn every message.
    # A server that fails to connect is reported once via agent_text, not a
    # hard error -- the built-in tools still work fine without it.
    mcp_tool_defs: list[dict] = []
    mcp_tools_by_qualified_name: dict[str, dict] = {}
    if root:
        mcp_manager = get_mcp_manager(root)
        failed_servers = await mcp_manager.ensure_connected(root)
        if failed_servers:
            await emit({"type": "agent_text", "delta": f"[MCP] Could not connect to: {', '.join(failed_servers)}. Continuing without them.\n\n"})
        for tool in mcp_manager.list_tools():
            mcp_tools_by_qualified_name[tool["qualified_name"]] = tool
            mcp_tool_defs.append({
                "type": "function",
                "function": {
                    "name": tool["qualified_name"],
                    "description": f"[MCP: {tool['server']}] {tool['description']}",
                    "parameters": tool["input_schema"],
                },
            })
    all_tool_defs = TOOL_DEFINITIONS + mcp_tool_defs
    all_known_tool_names = KNOWN_TOOL_NAMES | set(mcp_tools_by_qualified_name)

    try:
        # Tracks (tool name, arguments) of calls that already failed this
        # turn. A small local model observed live retrying the exact same
        # broken shell command ("npm run calculator.html" — not a valid
        # command for an .html file) round after round burns the full
        # 8-round budget on one failing idea instead of stopping or trying
        # something different — real token cost for zero progress.
        failed_calls_seen: set[str] = set()
        final_assistant_text = ""
        # Resume-session completeness (2026-10-29, user-reported: "resume
        # only shows messages I had sent, not what I got from the LLM or
        # tool"). Two gaps in what used to be persisted, confirmed against
        # the real sessions.db: (1) tool-call activity was NEVER written to
        # the conversation log -- a resumed session showed none of the work
        # the live session had visibly done; (2) intermediate assistant
        # narration and any error-terminated turn's partial text were lost
        # -- only the final round's content made it, and the `except` below
        # persisted nothing at all, which is exactly why the user's session
        # had 6 user turns but only 3 assistant replies. turn_log keeps the
        # full chronological record as (role, content) pairs -- "tool" for
        # each executed/rejected call, "assistant" for every text segment --
        # and is flushed at the end of the turn AND in the error handler, so
        # a crashed turn still leaves behind everything it actually did.
        turn_log: list[tuple[str, str]] = []
        turn_log_flushed = False

        def _preview(value, limit: int = 400) -> str:
            text = value if isinstance(value, str) else json.dumps(value)
            return text if len(text) <= limit else text[:limit] + "…"

        async def _flush_turn_log() -> None:
            nonlocal turn_log_flushed
            if turn_log_flushed or not pmp or not session_id or not turn_log:
                return
            turn_log_flushed = True
            async with pmp._lock:
                for role, content in turn_log:
                    pmp.append_turn(session_id, role, content)
                pmp.touch_session(session_id)

        for _round in range(MAX_ROUNDS):
            # Mid-turn injections: text the user typed while THIS turn is
            # still running. Drained at the top of every round, not just at
            # turn start, so a long agentic turn picks the context up on its
            # next LLM call instead of only on the following turn (which is
            # what "add context to the running turn" has to mean to be
            # useful -- a turn doing ten tool calls would otherwise ignore
            # the user until it finished).
            if pending_injections is not None and session_id:
                mid_turn = pending_injections.pop(session_id, [])
                if mid_turn:
                    notes = "\n".join(f"- {t}" for t in mid_turn)
                    messages.append({"role": "user", "content": f"[User follow-up]\n{notes}"})
                    await emit({"type": "injection_applied", "count": len(mid_turn)})
            response = await agent_completion(model=model, messages=messages, tools=all_tool_defs, api_key=api_key, api_base=agent_api_base, thinking=thinking)

            if not response["tool_calls"]:
                final_assistant_text = response["content"] or ""
                turn_log.append(("assistant", final_assistant_text))
                await emit({"type": "agent_text", "delta": final_assistant_text})
                break

            if response["content"]:
                # Narration emitted alongside tool calls (models commonly
                # explain what they're about to do in the same completion) --
                # used to be dropped from persistence entirely.
                turn_log.append(("assistant", response["content"]))

            messages.append({"role": "assistant", "content": response["content"], "tool_calls": [
                {"id": tc["id"], "type": "function", "function": {"name": tc["name"], "arguments": tc["arguments"]}}
                for tc in response["tool_calls"]
            ]})

            for tool_call in response["tool_calls"]:
                arguments = json.loads(tool_call["arguments"]) if isinstance(tool_call["arguments"], str) else tool_call["arguments"]

                call_signature = f"{tool_call['name']}::{tool_call['arguments']}"
                if call_signature in failed_calls_seen:
                    # Observed live: Qwen 1.5B proposing the identical
                    # failing `run_shell_command` (npm run calculator.html)
                    # round after round, burning a full model completion
                    # each time until TOO_MANY_TOOL_ROUNDS. Retrying the
                    # exact same call that already failed cannot succeed —
                    # short-circuit it immediately instead of re-running it
                    # or spending another round letting the model rediscover
                    # the same failure.
                    error_msg = (
                        f"'{tool_call['name']}' was already tried with these exact arguments and failed. "
                        f"Repeating it will not work — use a different tool, different arguments, or explain "
                        f"to the user what is blocking you instead of retrying."
                    )
                    await emit(
                        {"type": "tool_call_result", "id": tool_call["id"], "ok": False, "error": error_msg}
                    )
                    # Negative-test find (2026-10-29): this short-circuit emits
                    # a visible failure live but skipped the persistence pass,
                    # so a resumed session showed neither the dead end nor its
                    # retry. Same record shape as a real execution below.
                    turn_log.append(("tool", json.dumps({
                        "name": tool_call["name"],
                        "arguments": _preview(arguments),
                        "ok": False,
                        "detail": _preview(error_msg),
                    })))
                    messages.append(
                        {"role": "tool", "tool_call_id": tool_call["id"], "content": error_msg}
                    )
                    continue

                if tool_call["name"] not in all_known_tool_names:                    # A hallucinated tool name (observed live: small local
                    # models invent plausible names like
                    # 'create_calculator_html' instead of calling
                    # write_file). Never propose this for approval — it
                    # cannot succeed regardless of what the user clicks, and
                    # asking them to Accept/Reject something guaranteed to
                    # fail is confusing, not a real choice. Tell the model
                    # what actually exists so it can self-correct on the
                    # next round instead of the round budget being spent on
                    # a call nobody could ever approve into working.
                    error_msg = (
                        f"'{tool_call['name']}' is not a real tool. "
                        f"The only tools available are: {', '.join(sorted(all_known_tool_names))}. "
                        f"Use write_file with a 'path' and 'content' argument to create a file."
                    )
                    await emit(
                        {
                            "type": "tool_call_result",
                            "id": tool_call["id"],
                            "ok": False,
                            "error": error_msg,
                        }
                    )
                    # Same negative-test find as the duplicate-retry
                    # short-circuit above: persist the hallucinated attempt's
                    # failure so resume shows what the agent tried, not just
                    # what worked.
                    turn_log.append(("tool", json.dumps({
                        "name": tool_call["name"],
                        "arguments": _preview(arguments),
                        "ok": False,
                        "detail": _preview(error_msg),
                    })))
                    messages.append(
                        {"role": "tool", "tool_call_id": tool_call["id"], "content": error_msg}
                    )
                    continue

                risk = classify_tool_call_risk(tool_call["name"], arguments)
                # Re-read the live override map for EVERY tool call, not once
                # per turn (2026-10-29, user-reported: switching the permission
                # dropdown mid-task only applied on the NEXT message). A long
                # agent task now picks up a manual/auto/edit_automatically
                # flip on the very next call -- including flipping TO manual
                # to stop an auto-approved run, which the turn-start-only
                # snapshot could never do.
                effective_mode = (live_mode_overrides or {}).get(session_id, permission_mode)
                auto_approved = effective_mode == "edit_automatically" or (effective_mode == "auto" and risk == "low")

                # Real inline diff data at proposal time, not just a JSON
                # args dump — matches the Claude Code VS Code extension's
                # review flow (plan -> diff appears -> approve), where the
                # user sees exactly what will change before deciding, not a
                # raw tool-call payload they have to mentally translate into
                # a file edit. Reads the CURRENT on-disk content now, before
                # execution — the undo snapshot captured after execution is
                # too late to show as a "before" state for approval.
                diff_preview = None
                if tool_call["name"] == "write_file":
                    diff_preview = _build_write_file_preview(root, arguments)

                await emit(
                    {
                        "type": "tool_call_proposed",
                        "id": tool_call["id"],
                        "name": tool_call["name"],
                        "arguments": arguments,
                        "risk": risk,
                        "auto_approved": auto_approved,
                        "diff_preview": diff_preview,
                    }
                )

                if auto_approved:
                    result = await execute_tool_call(name=tool_call["name"], arguments=arguments, workspace_root=root)
                else:
                    # Manual mode, or a high-risk call even in auto mode:
                    # block until the client explicitly accepts or rejects
                    # this specific call. Real concurrent multi-agent
                    # execution: this used to be its own
                    # `await websocket.receive_json()` loop here, which
                    # assumed exclusive access to the socket's inbound
                    # stream -- no longer true once other sessions' turns
                    # can be in flight at the same time and the outer
                    # ws_root loop needs to keep reading too. await_decision
                    # (passed in from ws_root) registers this tool_call_id
                    # and awaits a Future that the outer loop resolves once
                    # a matching tool_call_decision arrives; the outer loop
                    # itself now owns the "stray chat while pending" /
                    # "stale decision" / "undo of an earlier call" handling
                    # this block used to do inline (see ws_root's
                    # tool_call_decision/chat/agent_chat dispatch).
                    decision_msg = await await_decision(tool_call["id"], session_id=session_id)

                    if decision_msg.get("approved"):
                        result = await execute_tool_call(name=tool_call["name"], arguments=arguments, workspace_root=root)
                    else:
                        result = {"ok": False, "error": "Rejected by user."}

                # Persist the call itself (what it was, whether it worked) so
                # a resumed session shows the work this turn actually did,
                # not just its final prose -- see turn_log's comment above.
                turn_log.append(("tool", json.dumps({
                    "name": tool_call["name"],
                    "arguments": _preview(arguments),
                    "ok": bool(result.get("ok", True)),
                    "detail": _preview(result.get("error") or result.get("result") or ""),
                })))

                if not result.get("ok", True):
                    failed_calls_seen.add(call_signature)

                # Checkpoints/rewind: persist this call's undo payload tied
                # to the user turn that triggered it, so rewind_to_turn can
                # later find and reverse every file-affecting call made
                # after a given point. Only meaningful for a successful,
                # undoable call (write_file's "undo" key) -- a rejected or
                # failed call, or a tool with nothing to undo (read_file,
                # run_shell_command), gets undo_payload=None and is simply
                # skipped when rewinding.
                if pmp and session_id and user_turn_id is not None:
                    async with pmp._lock:
                        pmp.record_tool_call(tool_call["id"], session_id, user_turn_id, tool_call["name"], result.get("undo"))

                await emit({"type": "tool_call_result", "id": tool_call["id"], **result})
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tool_call["id"],
                        "content": result.get("result") or result.get("error") or "",
                    }
                )
        else:
            # Checkpoint instead of a dead-end (2026-10-01, user-reported: a
            # real multi-page SEO audit-and-fix task hit this and the user
            # had to re-explain the whole task from scratch in a new
            # message, with the agent starting completely cold -- every
            # tool call and result made so far was simply discarded along
            # with the bare error). One more model call, tools disabled (same
            # shape as Plan mode's own no-tools round above), asking it to
            # summarize real progress instead of silently losing it. This
            # becomes a genuine assistant reply -- persisted via the normal
            # pmp.append_turn path below, same as a clean finish -- so a
            # follow-up "continue" naturally has it available via the
            # existing "Earlier in this conversation" context-injection this
            # function already does for every turn (see agent_input, above).
            # Matches how Claude Code itself behaves on a long task: progress
            # is never silently thrown away, the user is told what's done and
            # what's left, and "continue" genuinely continues.
            checkpoint_prompt = (
                "You have used your full tool-call budget for this turn without finishing. "
                "Summarize, in plain text with no more tool calls: (1) what you have concretely "
                "accomplished so far in this conversation, (2) what specifically remains to be done, "
                "and (3) the next concrete step you would take if given more rounds. "
                "End your summary with exactly this line on its own, verbatim: "
                "'Reply \"continue\" and I will pick up from here.'"
            )
            messages.append({"role": "user", "content": checkpoint_prompt})
            # Fallback text (model call itself failed, or returned nothing)
            # always ends with the same explicit, unmissable instruction the
            # prompt above asks the model to include too -- a user should
            # never have to guess that "continue" is the right next move.
            fallback_checkpoint_text = (
                "I used my full tool-call budget for this turn.\n\n"
                "Reply \"continue\" and I will pick up from here."
            )
            try:
                checkpoint_response = await agent_completion(model=model, messages=messages, tools=[], api_key=api_key, api_base=agent_api_base, thinking=thinking)
                final_assistant_text = checkpoint_response["content"] or fallback_checkpoint_text
            except Exception:
                logger.exception("checkpoint summary after TOO_MANY_TOOL_ROUNDS failed (model=%s)", model)
                final_assistant_text = fallback_checkpoint_text
            turn_log.append(("assistant", final_assistant_text))
            await emit({"type": "agent_text", "delta": final_assistant_text})
            await emit(
                {
                    "type": "round_limit_reached",
                    "message": f"Paused after {MAX_ROUNDS} tool-call rounds — not an error, just a checkpoint. Reply \"continue\" to keep going.",
                }
            )

        await _flush_turn_log()

        await emit({"type": "agent_done"})
    except Exception as exc:
        logger.exception("agent_chat handling failed (model=%s)", model)
        error = classify_exception(exc, model=model)
        await emit(error.to_dict())
        # An error-terminated turn must still leave behind everything it did
        # before dying -- the user's own message is already persisted (it's
        # written before this try), so skipping this flush is exactly what
        # produced "resume shows my questions with no answers" (confirmed in
        # the real sessions.db: 6 user turns, 3 assistant replies). Best
        # effort: if the store itself is what failed, let it raise into the
        # ws_root wrapper's existing error path.
        await _flush_turn_log()


async def _handle_undo_tool_call(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Reverses a single completed agent tool call (spec UX-06: "every
    agent action can be undone with a single action, no manual git rebase
    required"). The client sends back the exact `undo` payload it received
    on that call's tool_call_result — the backend never keeps its own undo
    history/log, so this endpoint is stateless between calls, same
    posture as the rest of agent_chat.

    Request shape: {type:"undo_tool_call", id, undo, root}
    Response: {type:"undo_result", id, ok, result|error}
    """
    call_id = msg.get("id")
    undo_info = msg.get("undo")
    root = msg.get("root")
    if not root or not undo_info:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "undo_tool_call requires root and undo.", "hint": "This is a bug in the client — please report it."}
            )
        return
    result = await undo_tool_call(undo_info=undo_info, workspace_root=root)
    async with send_lock:
        await websocket.send_json({"type": "undo_result", "id": call_id, **result})


# --- Multiple concurrent conversations + session history browser ---------
# Claude Code VS Code extension parity gap: Catalase previously had exactly
# one implicit session per workspace (an id generated client-side and
# persisted in localStorage, with no server-side record of a session's
# existence, title, or activity). These four handlers give the renderer a
# real list/create/rename/archive surface backed by pmp_store.py's new
# `sessions` table, so a "Conversations" browser (mirroring Claude Code's
# session history panel) has something real to show.

async def _handle_list_sessions(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"list_sessions", root, include_archived?}
    Response: {type:"sessions_list", sessions:[{id, title, created_at, last_active_at, archived}]}"""
    root = msg.get("root")
    if not root:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "list_sessions requires root.", "hint": "Open a folder first."}
            )
        return
    pmp = _get_pmp_store(root)
    async with pmp._lock:
        sessions = pmp.list_sessions(include_archived=bool(msg.get("include_archived")))
    async with send_lock:
        await websocket.send_json({"type": "sessions_list", "sessions": sessions})


async def _handle_create_session(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"create_session", root, session_id, title?}
    The renderer mints the session_id (crypto.randomUUID(), same as its
    existing default-session path) rather than the backend, so a freshly
    created session is usable immediately without a round trip before the
    first message can be sent.
    Response: {type:"session_created", session_id, title}"""
    root = msg.get("root")
    session_id = msg.get("session_id")
    if not root or not session_id:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "create_session requires root and session_id.", "hint": "This is a bug in the client — please report it."}
            )
        return
    pmp = _get_pmp_store(root)
    title = msg.get("title")
    async with pmp._lock:
        pmp.create_session(session_id, title=title)
    async with send_lock:
        await websocket.send_json({"type": "session_created", "session_id": session_id, "title": title})


async def _handle_rename_session(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"rename_session", root, session_id, title}
    Response: {type:"session_renamed", session_id, title}"""
    root = msg.get("root")
    session_id = msg.get("session_id")
    title = msg.get("title", "").strip()
    if not root or not session_id or not title:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "rename_session requires root, session_id, and a non-empty title.", "hint": "Enter a name for the conversation."}
            )
        return
    pmp = _get_pmp_store(root)
    async with pmp._lock:
        pmp.rename_session(session_id, title)
    async with send_lock:
        await websocket.send_json({"type": "session_renamed", "session_id": session_id, "title": title})


async def _handle_archive_session(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"archive_session", root, session_id, unarchive?}
    Response: {type:"session_archived", session_id, archived}
    Soft-delete only (spec UX-06's "no destructive action without an easy
    undo" spirit) -- archived sessions still exist and can be unarchived,
    matching Claude Code's own archive/unarchive (not permanent delete)."""
    root = msg.get("root")
    session_id = msg.get("session_id")
    if not root or not session_id:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "archive_session requires root and session_id.", "hint": "This is a bug in the client — please report it."}
            )
        return
    pmp = _get_pmp_store(root)
    if msg.get("unarchive"):
        async with pmp._lock:
            pmp.unarchive_session(session_id)
        async with send_lock:
            await websocket.send_json({"type": "session_archived", "session_id": session_id, "archived": False})
    else:
        async with pmp._lock:
            pmp.archive_session(session_id)
        async with send_lock:
            await websocket.send_json({"type": "session_archived", "session_id": session_id, "archived": True})


# --- Checkpoints / conversation rewind ------------------------------------
# Claude Code VS Code extension parity gap: hovering any message there
# offers "fork conversation from here", "rewind code to here", or both.
# Catalase only had per-tool-call undo (one write at a time). These two
# handlers build on the tool_calls table (recorded turn-by-turn in
# _handle_agent_chat above) to reverse every file-affecting call made after
# a chosen turn, and/or branch the conversation into a new session at that
# point.

async def _handle_rewind_to_turn(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"rewind_to_turn", root, session_id, turn_id, mode: "code_only"|"both"}
    Response: {type:"rewind_result", session_id, turn_id, reverted_call_ids, skipped_call_ids, failed}

    Reverts file-affecting tool calls made after `turn_id`, in reverse
    chronological order, stopping at the first failure rather than
    continuing past it -- a failed revert leaves the workspace in a known,
    reported state (some calls successfully reverted, one named failure,
    the rest untouched) instead of either silently giving up or claiming
    full success. Calls with no undo payload (run_shell_command, a
    rejected/failed call) are skipped, not treated as failures: there is
    nothing to revert, not an error reverting it.
    mode="both" also deletes the now-stale conversation_turns rows after
    turn_id once the file-side revert succeeds in full."""
    root = msg.get("root")
    session_id = msg.get("session_id")
    turn_id = msg.get("turn_id")
    mode = msg.get("mode", "both")
    if not root or not session_id or turn_id is None:
        async with send_lock:
            await websocket.send_json(
                {"type": "error", "code": "BAD_REQUEST", "message": "rewind_to_turn requires root, session_id, and turn_id.", "hint": "This is a bug in the client — please report it."}
            )
        return

    pmp = _get_pmp_store(root)
    async with pmp._lock:
        calls = pmp.tool_calls_after_turn(session_id, turn_id)

    reverted: list[str] = []
    skipped: list[str] = []
    failed = None
    for call_id, _turn_id, _tool_name, undo_payload in calls:
        if not undo_payload:
            skipped.append(call_id)
            continue
        result = await undo_tool_call(undo_info=undo_payload, workspace_root=root)
        if not result.get("ok"):
            failed = {"call_id": call_id, "error": result.get("error", "unknown error")}
            break
        async with pmp._lock:
            pmp.mark_tool_call_reverted(call_id)
        reverted.append(call_id)

    if mode == "both" and not failed:
        async with pmp._lock:
            pmp.delete_turns_after(session_id, turn_id)

    async with send_lock:
        await websocket.send_json(
            {
                "type": "rewind_result",
                "session_id": session_id,
                "turn_id": turn_id,
                "reverted_call_ids": reverted,
                "skipped_call_ids": skipped,
                "failed": failed,
                "conversation_truncated": mode == "both" and not failed,
            }
        )


async def _handle_fork_from_turn(websocket: WebSocket, msg: dict, *, send_lock: asyncio.Lock) -> None:
    """Request: {type:"fork_from_turn", root, session_id, turn_id, new_session_id, mode: "code_only"|"both"}
    Response: {type:"fork_created", session_id, title, rewind: {...} | None}

    Branches the conversation at `turn_id` into a brand-new session
    (new_session_id, minted client-side same as create_session) containing
    every turn up to and including turn_id. Code/file state is untouched by
    the fork itself -- matches Claude Code's "fork keeps current files"
    semantics. mode="both" additionally reverts files in the *current*
    workspace (shared across sessions; there is no per-session filesystem)
    the same way rewind_to_turn does, leaving the original session's own
    conversation log intact (only its files change, not its turns)."""
    root = msg.get("root")
    session_id = msg.get("session_id")
    turn_id = msg.get("turn_id")
    new_session_id = msg.get("new_session_id")
    mode = msg.get("mode", "code_only")
    if not root or not session_id or turn_id is None or not new_session_id:
        async with send_lock:
            await websocket.send_json(
                {
                    "type": "error", "code": "BAD_REQUEST",
                    "message": "fork_from_turn requires root, session_id, turn_id, and new_session_id.",
                    "hint": "This is a bug in the client — please report it.",
                }
            )
        return

    pmp = _get_pmp_store(root)
    async with pmp._lock:
        pmp.fork_session(session_id, new_session_id, turn_id)

    rewind_summary = None
    if mode == "both":
        async with pmp._lock:
            calls = pmp.tool_calls_after_turn(session_id, turn_id)
        reverted: list[str] = []
        failed = None
        for call_id, _turn_id, _tool_name, undo_payload in calls:
            if not undo_payload:
                continue
            result = await undo_tool_call(undo_info=undo_payload, workspace_root=root)
            if not result.get("ok"):
                failed = {"call_id": call_id, "error": result.get("error", "unknown error")}
                break
            async with pmp._lock:
                pmp.mark_tool_call_reverted(call_id)
            reverted.append(call_id)
        rewind_summary = {"reverted_call_ids": reverted, "failed": failed}

    async with pmp._lock:
        sessions = pmp.list_sessions(include_archived=True)
    title = next((s["title"] for s in sessions if s["id"] == new_session_id), None)
    async with send_lock:
        await websocket.send_json({"type": "fork_created", "session_id": new_session_id, "title": title, "rewind": rewind_summary})


if __name__ == "__main__":
    import uvicorn

    _bind_host = configured_host()
    if not is_loopback_host(_bind_host):
        # The backend runs agent tools; it is only ever reachable from this machine.
        raise SystemExit(f"Refusing to bind {_bind_host}: the backend only listens on a loopback address.")
    # access_log off: stdout now goes to ai-backend.log, and a line per request would grow it without bound.
    uvicorn.run(app, host=_bind_host, port=configured_port(), access_log=False)
