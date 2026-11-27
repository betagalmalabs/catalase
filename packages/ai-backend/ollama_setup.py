"""First-run / health logic for the local Ollama daemon.

Catalase runs local models through Ollama, but Ollama is a separate install.
Without this module a machine with no Ollama, a stopped daemon, an empty
model list, or a model too big for the hardware all look the same to the
user: chat silently returns a one-line "[catalase] ..." token or a pull hangs
until a timeout nobody sees. Everything here turns those states into explicit,
actionable data the desktop UI can render:

  * ``get_status()``      - not_installed / not_running / no_models / ready
  * ``recommend_model()`` - the best catalog model that fits this hardware
  * ``preflight_pull()``  - disk + RAM verdict BEFORE a multi-GB download
  * ``friendly_error()``  - maps Ollama's raw error strings to plain advice
  * ``start_daemon()``    - best-effort ``ollama serve`` for an installed daemon
"""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import sys
from pathlib import Path

from ollama_client import OLLAMA_BASE_URL, OllamaClient, probe_ollama

OLLAMA_DOWNLOAD_URL = "https://ollama.com/download"

# Headroom Ollama needs beyond the raw blob size: a pull stages layers and
# verifies digests, so free space must exceed the model size, not equal it.
DISK_MARGIN_FACTOR = 1.1
DISK_MARGIN_GB = 0.5
# A loaded model needs its weights plus KV cache/runtime overhead in memory.
RAM_OVERHEAD_FACTOR = 1.2

STATE_NOT_INSTALLED = "not_installed"
STATE_NOT_RUNNING = "not_running"
STATE_NO_MODELS = "no_models"
STATE_READY = "ready"


def find_ollama_binary() -> str | None:
    """Locates the ``ollama`` executable. The packaged backend may run with a
    trimmed PATH (a GUI launch on macOS/Windows does not inherit the shell's),
    so the well-known install locations are checked after PATH."""
    found = shutil.which("ollama")
    if found:
        return found
    candidates: list[Path] = []
    if sys.platform == "win32":
        local = os.environ.get("LOCALAPPDATA")
        if local:
            candidates.append(Path(local) / "Programs" / "Ollama" / "ollama.exe")
        for env in ("ProgramFiles", "ProgramFiles(x86)"):
            base = os.environ.get(env)
            if base:
                candidates.append(Path(base) / "Ollama" / "ollama.exe")
    elif sys.platform == "darwin":
        candidates += [
            Path("/Applications/Ollama.app/Contents/Resources/ollama"),
            Path("/usr/local/bin/ollama"),
            Path("/opt/homebrew/bin/ollama"),
        ]
    else:
        candidates += [Path("/usr/local/bin/ollama"), Path("/usr/bin/ollama"), Path("/opt/ollama/bin/ollama")]
    for path in candidates:
        try:
            if path.is_file():
                return str(path)
        except OSError:
            continue
    return None


def models_dir() -> Path:
    """Where Ollama stores blobs (honours OLLAMA_MODELS)."""
    override = os.environ.get("OLLAMA_MODELS")
    return Path(override) if override else Path.home() / ".ollama" / "models"


def free_disk_gb(path: Path | None = None) -> float | None:
    """Free space on the volume that will receive the download. Walks up to
    the nearest existing parent, since the models dir does not exist before
    the first pull."""
    target = path or models_dir()
    try:
        probe = target
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        return round(shutil.disk_usage(probe).free / (1024**3), 2)
    except OSError:
        return None


async def get_status(client: OllamaClient | None = None) -> dict:
    """Single source of truth for the UI's first-run and banner states."""
    client = client or OllamaClient()
    reachable, models = await probe_ollama(client.base_url)
    binary = find_ollama_binary()
    installed = reachable or binary is not None
    if reachable:
        state = STATE_READY if models else STATE_NO_MODELS
    elif installed:
        state = STATE_NOT_RUNNING
    else:
        state = STATE_NOT_INSTALLED
    names = [m.get("name") or m.get("model") for m in models]
    return {
        "state": state,
        "installed": installed,
        "running": reachable,
        "model_count": len(models),
        "models": [n for n in names if n],
        "base_url": client.base_url or OLLAMA_BASE_URL,
        "download_url": OLLAMA_DOWNLOAD_URL,
        "message": _status_message(state),
    }


def _status_message(state: str) -> str:
    return {
        STATE_NOT_INSTALLED: (
            "Ollama is not installed. Catalase runs local models through Ollama: "
            f"install it from {OLLAMA_DOWNLOAD_URL}, or use a cloud API key instead."
        ),
        STATE_NOT_RUNNING: "Ollama is installed but not running. Start it to use local models.",
        STATE_NO_MODELS: "Ollama is running but has no models yet. Install one to start chatting.",
        STATE_READY: "Ollama is ready.",
    }[state]


async def start_daemon(client: OllamaClient | None = None, *, wait_seconds: float = 10.0) -> dict:
    """Best-effort ``ollama serve`` for an installed-but-stopped daemon.
    Detached so it outlives this request (and, deliberately, behaves like the
    user having started Ollama themselves)."""
    client = client or OllamaClient()
    reachable, _ = await probe_ollama(client.base_url)
    if reachable:
        return {"started": False, "running": True}
    binary = find_ollama_binary()
    if not binary:
        return {"started": False, "running": False, "error": _status_message(STATE_NOT_INSTALLED)}
    kwargs: dict = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    if sys.platform == "win32":
        kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    try:
        subprocess.Popen([binary, "serve"], **kwargs)
    except OSError as exc:
        return {"started": False, "running": False, "error": f"Could not start Ollama: {exc}"}
    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait_seconds
    while loop.time() < deadline:
        await asyncio.sleep(0.5)
        reachable, _ = await probe_ollama(client.base_url)
        if reachable:
            return {"started": True, "running": True}
    return {
        "started": True,
        "running": False,
        "error": "Started Ollama but it did not answer within "
        f"{int(wait_seconds)}s. Open the Ollama app, or run `ollama serve` in a terminal.",
    }


def recommend_model(profile=None) -> dict | None:
    """Best curated model for this machine: the largest one whose minimum RAM
    fits comfortably in what is free now, never one that would fail to load.
    Falls back to the smallest catalog entry when nothing fits (the caller's
    preflight then reports the shortfall honestly)."""
    from marketplace import CATALOG
    from system_profile import detect_hardware

    profile = profile or detect_hardware()
    headroom = min(profile.total_ram_gb, profile.available_ram_gb)
    fitting = [m for m in CATALOG if m.min_ram_gb <= headroom]
    if fitting:
        defaults = [m for m in fitting if "default" in m.tags]
        best = defaults[0] if defaults else max(fitting, key=lambda m: m.size_gb)
    else:
        best = min(CATALOG, key=lambda m: m.size_gb)
    return {
        "id": best.id,
        "name": best.name,
        "ollama_tag": best.ollama_tag,
        "size_gb": best.size_gb,
        "min_ram_gb": best.min_ram_gb,
        "fits": bool(fitting),
    }


def _catalog_entry_for_tag(tag: str):
    from marketplace import CATALOG

    for m in CATALOG:
        if m.ollama_tag == tag:
            return m
    return None


def preflight_pull(
    model: str, *, size_gb: float | None = None, min_ram_gb: float | None = None, profile=None, target_dir: Path | None = None
) -> dict:
    """Verdict on a pull BEFORE it starts, so a doomed multi-GB download fails
    in a second with a reason instead of timing out minutes later with none.

    ``level``:
      ok     - proceed
      warn   - will work but tight (low free RAM now); proceed, show the note
      block  - disk too small (cannot succeed) or total RAM below the model's
               minimum (it will not load). ``can_override`` is True only for
               RAM, since a user may knowingly pull a model for a bigger
               machine; a full disk can never be overridden.
    """
    from system_profile import detect_hardware

    profile = profile or detect_hardware()
    entry = _catalog_entry_for_tag(model)
    if size_gb is None and entry is not None:
        size_gb = entry.size_gb
    if min_ram_gb is None:
        if entry is not None:
            min_ram_gb = entry.min_ram_gb
        elif size_gb:
            min_ram_gb = round(size_gb * RAM_OVERHEAD_FACTOR, 1)

    free_gb = free_disk_gb(target_dir)  # None = where Ollama stores models
    result: dict = {
        "model": model,
        "level": "ok",
        "can_override": False,
        "code": None,
        "message": "",
        "size_gb": size_gb,
        "min_ram_gb": min_ram_gb,
        "free_disk_gb": free_gb,
        "total_ram_gb": profile.total_ram_gb,
        "available_ram_gb": profile.available_ram_gb,
    }

    if size_gb is not None and free_gb is not None:
        needed = round(size_gb * DISK_MARGIN_FACTOR + DISK_MARGIN_GB, 1)
        result["needed_disk_gb"] = needed
        if free_gb < needed:
            result.update(
                level="block",
                code="insufficient_disk",
                message=(
                    f"Not enough disk space for {model}: it needs about {needed} GB free but only "
                    f"{free_gb} GB is available on the drive Ollama stores models on. "
                    "Free up space or choose a smaller model."
                ),
            )
            return result

    if min_ram_gb is not None:
        if profile.total_ram_gb < min_ram_gb:
            result.update(
                level="block",
                can_override=True,
                code="insufficient_ram",
                message=(
                    f"{model} needs about {min_ram_gb} GB of RAM but this machine has "
                    f"{profile.total_ram_gb} GB. It would download but fail to load. "
                    "Choose a smaller model, or use a cloud model instead."
                ),
            )
        elif profile.available_ram_gb < min_ram_gb:
            result.update(
                level="warn",
                code="low_free_ram",
                message=(
                    f"{model} needs about {min_ram_gb} GB of RAM and only {profile.available_ram_gb} GB is "
                    "free right now. Close other applications before loading it, or it may be very slow."
                ),
            )
    return result


def friendly_error(raw: str, model: str | None = None) -> tuple[str, str]:
    """(code, plain-language message) for a raw Ollama error string."""
    text = (raw or "").strip()
    low = text.lower()
    name = model or "the model"
    if "requires more system memory" in low or "out of memory" in low or "insufficient memory" in low:
        return (
            "insufficient_ram",
            f"{name} is too large for this machine's free memory ({text}). Close other applications, "
            "choose a smaller model, or use a cloud model.",
        )
    if "no space left" in low or "disk full" in low or "not enough space" in low:
        return ("insufficient_disk", f"The disk is full, so {name} could not be downloaded. Free up space and retry.")
    if "not found" in low or "file does not exist" in low or ("manifest" in low and "unknown" in low):
        return (
            "model_not_found",
            f"{name} is not installed or does not exist in the Ollama library. "
            "Install it from the Marketplace, or check the name for typos.",
        )
    if "connection refused" in low or "dial tcp" in low:
        return ("ollama_not_running", "Ollama is not running. Start Ollama and try again.")
    if "timeout" in low or "timed out" in low or "deadline" in low:
        return ("timeout", f"The request for {name} timed out. The model may be too large for this machine.")
    return ("ollama_error", text or "Ollama reported an unknown error.")
