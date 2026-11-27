"""llama.cpp-backed local inference client — the real AirLLM-style mechanism
(layer-by-layer GGUF weight placement, CPU RAM first then spilling into
VRAM), as opposed to airllm_scheduler.py's Ollama-request scheduler, which
governs Ollama's own black-box HTTP API and cannot control layer placement
at all. This module is Catalase's second local-inference backend, used
when the user picks "llama.cpp" in Settings > Local inference backend
(default: auto-detect, recommended automatically on a low-end machine —
see should_prefer_llamacpp() below).

Real dependency: llama-cpp-python (added to requirements.txt). It ships no
prebuilt wheel for every Python version/OS combination — on a machine with
no C++ build toolchain (no CMake, no MSVC/gcc), `pip install
llama-cpp-python` will fail at build time. This module degrades honestly
when that happens (is_available() reports it, callers fall back to the
existing Ollama backend) rather than crashing the app or claiming to work
via an unverified import.
"""
from __future__ import annotations

import contextlib
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path

from system_profile import HardwareProfile, detect_hardware

DEFAULT_MODELS_DIR = Path.home() / ".catalase" / "models"

# Persists the user-chosen EXTERNAL Python interpreter path (Settings >
# Local inference backend) across backend restarts. Global, not per-
# project, matching DEFAULT_MODELS_DIR's convention — this is a machine-
# level choice ("which Python on this computer has llama-cpp-python"), not
# a per-workspace one.
_CONFIG_PATH = Path.home() / ".catalase" / "llamacpp_config.json"


def get_external_interpreter() -> str | None:
    import json

    try:
        return json.loads(_CONFIG_PATH.read_text()).get("external_interpreter")
    except (FileNotFoundError, ValueError, OSError):
        return None


def set_external_interpreter(interpreter_path: str | None) -> None:
    import json

    _CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    data = {}
    with contextlib.suppress(FileNotFoundError, ValueError, OSError):
        data = json.loads(_CONFIG_PATH.read_text())
    if interpreter_path:
        data["external_interpreter"] = interpreter_path
    else:
        data.pop("external_interpreter", None)
    _CONFIG_PATH.write_text(json.dumps(data, indent=2))

# Which local inference backend chat uses: "auto" (Ollama when its daemon is
# running, llama.cpp over Ollama's downloaded GGUFs when it is not), "ollama",
# or "llamacpp". Stored beside the external-interpreter path, machine-wide.
BACKEND_CHOICES = ("auto", "ollama", "llamacpp")
DEFAULT_BACKEND = "auto"


def get_backend_preference() -> str:
    import json

    try:
        value = json.loads(_CONFIG_PATH.read_text()).get("backend_preference")
    except (FileNotFoundError, ValueError, OSError):
        return DEFAULT_BACKEND
    return value if value in BACKEND_CHOICES else DEFAULT_BACKEND


def set_backend_preference(choice: str) -> None:
    import json

    if choice not in BACKEND_CHOICES:
        raise ValueError(f"backend must be one of {BACKEND_CHOICES}, got {choice!r}")
    _CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    data = {}
    with contextlib.suppress(FileNotFoundError, ValueError, OSError):
        data = json.loads(_CONFIG_PATH.read_text())
    data["backend_preference"] = choice
    _CONFIG_PATH.write_text(json.dumps(data, indent=2))


# Quantization tiers, ordered from smallest/fastest-loading to
# largest/highest-fidelity. Picked per detected hardware in
# recommended_quantization() below. These are llama.cpp's own standard GGUF
# quant-type names (what `llama-quantize`/most GGUF repos already use), not
# a Catalase-specific scheme, so a quantized file this module produces or
# downloads is usable by any other llama.cpp-based tool too.
QUANT_FOR_RAM_GB = [
    (6.0, "Q4_K_M"),   # low-end: <6GB total RAM
    (12.0, "Q5_K_M"),  # mid-range: 6-12GB
    (24.0, "Q6_K"),    # comfortable: 12-24GB
]
DEFAULT_QUANT = "Q8_0"  # >=24GB RAM: minimal quality loss, still smaller than F16


def recommended_quantization(profile: HardwareProfile | None = None) -> str:
    """Sized to the machine's TOTAL RAM (a durable ceiling), same reasoning
    system_profile.classify_fit already uses for the hard not-recommended
    cutoff — a quant choice is a one-time decision at load time, not
    something to redo every time available RAM dips because another app is
    running."""
    profile = profile or detect_hardware()
    for ram_ceiling, quant in QUANT_FOR_RAM_GB:
        if profile.total_ram_gb < ram_ceiling:
            return quant
    return DEFAULT_QUANT


def recommended_gpu_layers(profile: HardwareProfile | None = None, *, total_layers: int | None = None) -> int:
    """How many of the model's transformer layers to place in VRAM (the
    rest stay resident in CPU RAM) — llama.cpp's `n_gpu_layers` parameter.
    This is the actual layer-placement control AirLLM's technique is about
    and that Ollama's HTTP API does not expose to Catalase at all.

    Without a detected GPU, everything stays on CPU (n_gpu_layers=0) — still
    correct, just slower, matching system_profile.classify_fit's existing
    "no GPU -> will run, slower" posture rather than refusing to run.

    With a GPU, layers are budgeted against free VRAM using a conservative
    per-layer memory estimate; a real model's exact per-layer size varies by
    architecture, so this errs toward leaving headroom (other apps, the
    KV-cache) rather than trying to precisely fill every free MB, which is
    what "will run, slower" vs. "OOM crash" hinges on in practice."""
    profile = profile or detect_hardware()
    if not profile.available_vram_gb or profile.available_vram_gb <= 0:
        return 0
    if total_layers is None:
        return -1  # llama.cpp convention: -1 offloads every layer that fits, let it decide
    # ~0.2GB/layer is a conservative estimate for a 7-8B-class quantized
    # model at Q4-Q6; leaves ~1GB headroom for the KV-cache and other
    # processes rather than assuming every free MB is usable.
    usable_vram_gb = max(0.0, profile.available_vram_gb - 1.0)
    est_gb_per_layer = 0.2
    layers_that_fit = int(usable_vram_gb / est_gb_per_layer)
    return max(0, min(total_layers, layers_that_fit))


def should_prefer_llamacpp(profile: HardwareProfile | None = None) -> bool:
    """Settings > Local inference backend defaults to "auto-detect"; this is
    that decision. A genuinely low-end machine (little total RAM, no
    meaningful GPU headroom) benefits from llama.cpp's explicit
    layer-placement control more than a beefy machine does, where Ollama's
    already-good default streaming is plenty."""
    profile = profile or detect_hardware()
    return profile.total_ram_gb < 12.0 and not (profile.available_vram_gb and profile.available_vram_gb >= 6.0)


def is_available() -> bool:
    """True only if llama-cpp-python actually imports IN THIS PROCESS. Only
    meaningful in dev mode (running from source with a real interpreter) —
    a packaged ai-backend.exe is a frozen PyInstaller binary with its own
    sealed environment, so this is always False there regardless of what's
    installed on the system, by construction (see llamacpp_external.py for
    the real mechanism packaged installs use instead: a user-configured
    EXTERNAL interpreter run as a subprocess)."""
    try:
        import llama_cpp  # noqa: F401
        return True
    except ImportError:
        return False


def is_frozen() -> bool:
    """True when running as a packaged PyInstaller exe (sys.frozen is set
    by PyInstaller's bootloader) rather than a plain `python main.py`."""
    import sys

    return bool(getattr(sys, "frozen", False))


@dataclass
class QuantizationResult:
    input_path: Path
    output_path: Path
    quant_type: str
    already_existed: bool


def quantized_path_for(model_path: Path, quant_type: str) -> Path:
    return model_path.with_name(f"{model_path.stem}.{quant_type}.gguf")


# Ordered worst-to-best so "is the source already good enough" can be a
# single index comparison. Matches QUANT_FOR_RAM_GB's tiers plus the
# common finer-grained variants llama.cpp/HuggingFace GGUFs actually ship
# with (Ollama's own downloads included) — a source already at or above the
# recommended tier needs no re-quantization at all.
QUANT_RANK = ["Q2_K", "Q3_K_S", "Q3_K_M", "Q3_K_L", "Q4_0", "Q4_K_S", "Q4_K_M", "Q5_0", "Q5_K_S", "Q5_K_M", "Q6_K", "Q8_0", "F16", "F32"]


def _detect_source_quant(model_path: Path) -> str | None:
    """Reads the quant level already baked into a GGUF's own metadata
    (llama.cpp embeds this at conversion/quantization time) rather than
    assuming every source file needs work. Returns None if the file can't
    be inspected (e.g. llama-cpp-python isn't installed) — callers treat
    that as "unknown, assume requantization is needed"."""
    if not is_available():
        return None
    try:
        from llama_cpp import Llama

        # metadata-only load: vocab_only avoids paying the full weight-load
        # cost just to read a header field.
        llm = Llama(model_path=str(model_path), vocab_only=True, verbose=False)
        file_type = llm.metadata.get("general.file_type")
        # llama.cpp's ftype ids are numeric; the print_info line seen in
        # verbose loads (e.g. "Q4_K - Medium") isn't exposed as a plain
        # string via the Python bindings, so map the common ids directly
        # rather than depend on an internal formatting helper.
        FTYPE_TO_QUANT = {
            "10": "Q2_K", "11": "Q3_K_S", "12": "Q3_K_M", "13": "Q3_K_L",
            "2": "Q4_0", "14": "Q4_K_S", "15": "Q4_K_M",
            "6": "Q5_0", "16": "Q5_K_S", "17": "Q5_K_M",
            "18": "Q6_K", "7": "Q8_0", "1": "F16", "0": "F32",
        }
        return FTYPE_TO_QUANT.get(str(file_type))
    except Exception:
        return None


def ensure_quantized(model_path: Path, quant_type: str | None = None) -> QuantizationResult:
    """Auto-quantization on load: if the source GGUF is already at or above
    the recommended quant tier (common for Ollama-sourced or pre-quantized
    HuggingFace models — verified live: qwen2.5-coder:1.5b's Ollama blob is
    already Q4_K_M), it's used as-is with no re-encode.

    Real, permanent gap (2026-09-14, re-confirmed 2026-09-20): the
    llama-cpp-python PyPI wheel does NOT bundle the standalone
    `llama-quantize` binary (that's a separate llama.cpp build target from
    the Python bindings) — confirmed absent even after a full, successful
    source build/install. This is a packaging limitation, not a bug to fix
    here: making local re-quantization work would mean bundling or locating
    a real llama.cpp build toolchain, out of scope for this client. The
    supported path for "I need a smaller quantization" is downloading a
    model that's ALREADY quantized at the right tier — Ollama and
    HuggingFace both host most models pre-quantized across multiple tiers,
    and Marketplace surfaces the recommended tier for your hardware
    directly (see marketplace.py/model_discovery.py) so you never need a
    local re-encode step at all. A model that's already well-quantized (the
    common case for anything pulled via Ollama or downloaded pre-quantized)
    still loads and runs real inference correctly here with no re-encode;
    only a genuinely under-quantized source (e.g. a raw F16/F32 GGUF) hits
    the unavailable-binary error below, with a message pointing at
    Marketplace instead of a "build llama.cpp yourself" dead end."""
    quant_type = quant_type or recommended_quantization()
    out_path = quantized_path_for(model_path, quant_type)
    if out_path.exists():
        return QuantizationResult(model_path, out_path, quant_type, already_existed=True)

    source_quant = _detect_source_quant(model_path)
    if (
        source_quant in QUANT_RANK
        and quant_type in QUANT_RANK
        and QUANT_RANK.index(source_quant) >= QUANT_RANK.index(quant_type)
    ):
        # Already good enough — use the source file directly, no copy/
        # rename needed since ensure_quantized's contract is "a path
        # that's ready to load", not "a path with this exact filename".
        return QuantizationResult(model_path, model_path, source_quant, already_existed=True)

    import shutil
    import subprocess

    quantize_bin = shutil.which("llama-quantize") or shutil.which("quantize")
    if not quantize_bin:
        raise RuntimeError(
            f"Source model is quantized at '{source_quant or 'unknown'}', below the "
            f"recommended '{quant_type}' for this machine, and llama-quantize (needed "
            "to re-encode it locally) isn't available — it's a separate llama.cpp build "
            "target the llama-cpp-python PyPI wheel doesn't bundle. Instead of building "
            "llama.cpp's own CLI tools, open Marketplace and download this model's "
            f"'{quant_type}' variant directly — it's pre-quantized there, no local "
            "re-encode needed."
        )
    subprocess.run(
        [quantize_bin, str(model_path), str(out_path), quant_type],
        check=True,
        timeout=1800,
    )
    return QuantizationResult(model_path, out_path, quant_type, already_existed=False)


class LlamaCppClient:
    """Loads a GGUF model directly via llama-cpp-python (bypassing Ollama's
    HTTP API entirely), with explicit control over how many layers are
    placed in VRAM vs. kept resident in CPU RAM. One model resident at a
    time — matches airllm_scheduler.py's existing bounded-working-set
    posture, applied here at the layer it actually governs (real weight
    placement) rather than just request concurrency."""

    def __init__(self) -> None:
        self._llm = None
        self._loaded_model_path: Path | None = None
        self._loaded_n_ctx: int | None = None

    def load(self, model_path: Path, *, n_gpu_layers: int | None = None, n_ctx: int = 4096) -> None:
        if not is_available():
            raise RuntimeError(
                "llama-cpp-python is not installed/importable on this machine. "
                "Install a C++ build toolchain (CMake + MSVC or gcc) first, then "
                "`pip install llama-cpp-python`, or continue using the Ollama backend."
            )
        from llama_cpp import Llama

        if self._loaded_model_path == model_path and self._loaded_n_ctx == n_ctx and self._llm is not None:
            return  # already resident — avoid reloading the same weights

        profile = detect_hardware()
        layers = n_gpu_layers if n_gpu_layers is not None else recommended_gpu_layers(profile)
        self._llm = Llama(model_path=str(model_path), n_gpu_layers=layers, n_ctx=n_ctx, verbose=False)
        self._loaded_model_path = model_path
        self._loaded_n_ctx = n_ctx

    def complete(self, *, messages: list[dict], max_tokens: int = 2048) -> str:
        """One non-streaming chat turn over a whole message history (blocking:
        call it from a thread)."""
        if self._llm is None:
            raise RuntimeError("No model loaded — call load() first.")
        result = self._llm.create_chat_completion(messages=messages, max_tokens=max_tokens, temperature=0.2)
        return result["choices"][0]["message"].get("content") or ""

    async def stream_chat(self, *, message: str, max_tokens: int = 1024, chat: bool = False) -> AsyncIterator[str]:
        """chat=True applies the chat template embedded in the GGUF (what an
        instruct model expects, and what Ollama's /api/generate does for the
        caller); chat=False is a raw text completion."""
        if self._llm is None:
            raise RuntimeError("No model loaded — call load() first.")
        # llama-cpp-python's create_completion(stream=True) is a blocking
        # generator (no native asyncio support) — run it in a thread so it
        # doesn't block the event loop the rest of main.py's WebSocket
        # handling runs on, matching how ollama_client.py's async httpx
        # streaming plays with FastAPI/uvicorn's own loop.
        import asyncio

        loop = asyncio.get_event_loop()
        queue: asyncio.Queue[str | None] = asyncio.Queue()

        def _produce() -> None:
            try:
                if chat:
                    stream = self._llm.create_chat_completion(
                        messages=[{"role": "user", "content": message}], max_tokens=max_tokens, stream=True
                    )
                    for chunk in stream:
                        token = chunk["choices"][0].get("delta", {}).get("content")
                        if token:
                            loop.call_soon_threadsafe(queue.put_nowait, token)
                else:
                    for chunk in self._llm.create_completion(message, max_tokens=max_tokens, stream=True):
                        loop.call_soon_threadsafe(queue.put_nowait, chunk["choices"][0]["text"])
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, None)

        loop.run_in_executor(None, _produce)
        while True:
            token = await queue.get()
            if token is None:
                break
            yield token


_default_client: LlamaCppClient | None = None
_default_external_client: object | None = None  # llamacpp_external.ExternalLlamaCppClient, typed loosely to avoid a hard import cycle


def get_client() -> LlamaCppClient:
    """In-process client — only real in dev mode (see is_available())."""
    global _default_client
    if _default_client is None:
        _default_client = LlamaCppClient()
    return _default_client


def get_external_client():
    """Subprocess-based client for a packaged build — real path for
    running llama.cpp against a separately pip-installed llama-cpp-python
    when this process is a frozen exe that can never import it directly.
    Returns None if no external interpreter is configured."""
    global _default_external_client
    interpreter = get_external_interpreter()
    if not interpreter:
        return None
    if _default_external_client is None or _default_external_client.interpreter_path != interpreter:
        from llamacpp_external import ExternalLlamaCppClient

        _default_external_client = ExternalLlamaCppClient(interpreter)
    return _default_external_client


def is_usable() -> bool:
    """The real, honest "can this feature actually run right now" check —
    distinct from is_available() (in-process only, dev-mode-only). True if
    EITHER the in-process import works (dev mode) OR a working external
    interpreter is configured (packaged mode)."""
    return is_available() or get_external_interpreter() is not None
