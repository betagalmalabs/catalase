"""Hardware detection & model-fit classification for the Marketplace Model
Catalog (TODO.md Phase 1, "Marketplace: Model Catalog").

Two kinds of numbers, sampled differently:
  - Capability (GPU model, disk type, total RAM/VRAM): doesn't change during
    a session, detected once and cached.
  - Headroom (currently-available RAM/VRAM): changes constantly as other
    apps/tasks run, re-sampled on every call so a model's fit badge reflects
    what's actually free right now, not what was free when Catalase started
    — a machine that was fine an hour ago may not be if a browser with 40
    tabs and a Docker Desktop instance are now running.

Detection is best-effort and platform-dependent (NVIDIA via nvidia-smi,
Apple Silicon unified memory via sysctl, AMD has no reliable cross-platform
free-VRAM query and is reported as unknown). A failed/partial detection
degrades to whatever signal is available rather than raising — the
Marketplace catalog must still render with "Unknown fit" labels rather than
fail to load (TODO.md verification requirement).
"""
from __future__ import annotations

import platform
import shutil
import subprocess
from dataclasses import dataclass

import psutil

FIT_PREFERRED = "preferred"
FIT_WILL_RUN_SLOWER = "will_run_slower"
FIT_NOT_RECOMMENDED = "not_recommended"
FIT_UNKNOWN = "unknown"


@dataclass
class HardwareProfile:
    total_ram_gb: float
    available_ram_gb: float
    gpu_name: str | None
    total_vram_gb: float | None
    available_vram_gb: float | None
    is_ssd: bool | None  # None = could not be determined


def _bytes_to_gb(n: int) -> float:
    return round(n / (1024**3), 2)


def _detect_nvidia_vram() -> tuple[str | None, float | None, float | None]:
    """Returns (gpu_name, total_vram_gb, free_vram_gb) via nvidia-smi, or
    all-None if no NVIDIA GPU/driver is present. free (not just total) is
    queried directly from the driver so it already accounts for VRAM other
    processes (a browser, another model already loaded) are holding."""
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return None, None, None
    try:
        result = subprocess.run(
            [
                nvidia_smi,
                "--query-gpu=name,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        )
        # Multi-GPU: take the first entry — Ollama/local inference in
        # Catalase's MVP scope targets a single default GPU, not explicit
        # multi-GPU placement.
        first_line = result.stdout.strip().splitlines()[0]
        name, total_mib, free_mib = (part.strip() for part in first_line.split(","))
        return name, round(float(total_mib) / 1024, 2), round(float(free_mib) / 1024, 2)
    except (subprocess.SubprocessError, OSError, ValueError, IndexError):
        return None, None, None


def _detect_disk_is_ssd() -> bool | None:
    """Best-effort SSD/NVMe vs HDD check for the current working directory's
    drive. Returns None (unknown) rather than guessing on platforms/setups
    where the check isn't reliably available — an unknown disk type still
    lets RAM/VRAM-based classification proceed, it just can't factor in
    disk-bound load speed."""
    system = platform.system()
    try:
        if system == "Windows":
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command", "(Get-PhysicalDisk | Select-Object -First 1 -ExpandProperty MediaType)"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            media_type = result.stdout.strip().lower()
            if not media_type:
                return None
            return "ssd" in media_type or "nvme" in media_type
        if system == "Linux":
            result = subprocess.run(
                ["lsblk", "-d", "-o", "rota", "-n"], capture_output=True, text=True, timeout=5
            )
            lines = [line.strip() for line in result.stdout.strip().splitlines() if line.strip()]
            if not lines:
                return None
            # rota=0 means non-rotational (SSD/NVMe); take the first disk found.
            return lines[0] == "0"
        if system == "Darwin":
            result = subprocess.run(
                ["diskutil", "info", "/"], capture_output=True, text=True, timeout=5
            )
            return "solid state" in result.stdout.lower()
    except (subprocess.SubprocessError, OSError):
        return None
    return None


def detect_hardware() -> HardwareProfile:
    """Runs all detection steps. Safe to call repeatedly — GPU/RAM queries
    here are all sub-100ms in practice, so callers needing fresh headroom
    numbers (e.g. GET /marketplace/models) can call this per-request rather
    than needing a separate cached-vs-live split at this layer; only the
    disk-type check is meaningfully slower and still safe to call each
    request at this scale (single local dev workload, not a hot loop)."""
    vm = psutil.virtual_memory()
    gpu_name, total_vram, available_vram = _detect_nvidia_vram()
    is_ssd = _detect_disk_is_ssd()
    return HardwareProfile(
        total_ram_gb=_bytes_to_gb(vm.total),
        available_ram_gb=_bytes_to_gb(vm.available),
        gpu_name=gpu_name,
        total_vram_gb=total_vram,
        available_vram_gb=available_vram,
        is_ssd=is_ssd,
    )


def classify_fit(
    profile: HardwareProfile,
    *,
    min_ram_gb: float,
    recommended_ram_gb: float,
    min_vram_gb: float = 0.0,
    recommended_vram_gb: float = 0.0,
) -> str:
    """Compares currently-available headroom (not installed totals) against
    a model's requirement fields.

    A GPU-optional model (min_vram_gb == 0) is classified on RAM alone —
    VRAM headroom only gates fit for models that actually need it. A
    GPU-requiring model with no detected GPU falls through to "will run,
    slower" (CPU fallback) rather than "not recommended", matching the
    existing hardware-dependent latency messaging (TODO.md: 'CPU-only:
    500ms-3s') — no GPU doesn't mean the model can't run at all.

    Total vs. available RAM are weighed separately and deliberately.
    Installing a model is a durable decision, but available RAM is a
    transient snapshot — a machine sitting at 88% usage because a browser
    and Docker are open would otherwise mark even a 1.6GB model "not
    recommended", which is useless advice: the user can close things, and
    the OS reclaims cache under pressure. So the hard "won't run" verdict
    keys off *total* RAM (a real ceiling that can't be freed), while merely
    tight *available* RAM downgrades to "will run, slower" — honest about
    current load without pretending a capable machine is incapable.
    """
    if profile.total_ram_gb < min_ram_gb:
        # A true ceiling: even an idle machine can't host this model.
        return FIT_NOT_RECOMMENDED

    ram_headroom_tight = profile.available_ram_gb < min_ram_gb

    needs_gpu = recommended_vram_gb > 0 or min_vram_gb > 0
    has_gpu = profile.available_vram_gb is not None

    # "Preferred" requires both a machine big enough for the recommended
    # tier AND enough free right now to actually hit that speed; tight
    # headroom on a capable machine is the "will run, slower" case.
    ram_meets_recommended = (
        profile.total_ram_gb >= recommended_ram_gb
        and profile.available_ram_gb >= recommended_ram_gb
        and not ram_headroom_tight
    )

    if not needs_gpu:
        return FIT_PREFERRED if ram_meets_recommended else FIT_WILL_RUN_SLOWER

    if not has_gpu:
        # No GPU detected for a GPU-accelerated model: runs on CPU, which is
        # never "preferred" for a model that lists a recommended VRAM tier.
        return FIT_WILL_RUN_SLOWER

    if profile.available_vram_gb < min_vram_gb:
        # GPU present but not enough free VRAM to use it for this model —
        # still runs (falls back to CPU/system RAM), just not accelerated.
        return FIT_WILL_RUN_SLOWER

    vram_meets_recommended = profile.available_vram_gb >= recommended_vram_gb
    if ram_meets_recommended and vram_meets_recommended:
        return FIT_PREFERRED
    return FIT_WILL_RUN_SLOWER
