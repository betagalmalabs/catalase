"""Covers TODO.md Phase 1, "Marketplace: Model Catalog" hardware-fit
classification. classify_fit is pure (takes a HardwareProfile in, returns a
label out), so these tests don't touch psutil/nvidia-smi/subprocess at all —
detection itself is covered by test_detect_hardware_survives_missing_gpu_
tooling below."""
from __future__ import annotations

import system_profile
from system_profile import (
    FIT_NOT_RECOMMENDED,
    FIT_PREFERRED,
    FIT_WILL_RUN_SLOWER,
    HardwareProfile,
    classify_fit,
    detect_hardware,
)


def _profile(*, ram_gb: float, vram_gb: float | None = None) -> HardwareProfile:
    return HardwareProfile(
        total_ram_gb=ram_gb,
        available_ram_gb=ram_gb,
        gpu_name="Fake GPU" if vram_gb is not None else None,
        total_vram_gb=vram_gb,
        available_vram_gb=vram_gb,
        is_ssd=True,
    )


def test_ram_only_model_preferred_when_recommended_met():
    profile = _profile(ram_gb=16)
    fit = classify_fit(profile, min_ram_gb=8, recommended_ram_gb=8)
    assert fit == FIT_PREFERRED


def test_ram_only_model_slower_when_below_recommended_but_above_min():
    profile = _profile(ram_gb=6)
    fit = classify_fit(profile, min_ram_gb=4, recommended_ram_gb=8)
    assert fit == FIT_WILL_RUN_SLOWER


def test_ram_only_model_not_recommended_when_below_minimum():
    profile = _profile(ram_gb=2)
    fit = classify_fit(profile, min_ram_gb=4, recommended_ram_gb=8)
    assert fit == FIT_NOT_RECOMMENDED


def test_gpu_model_preferred_when_ram_and_vram_both_meet_recommended():
    profile = _profile(ram_gb=32, vram_gb=16)
    fit = classify_fit(profile, min_ram_gb=8, recommended_ram_gb=16, min_vram_gb=8, recommended_vram_gb=16)
    assert fit == FIT_PREFERRED


def test_gpu_model_with_no_gpu_detected_runs_slower_not_unrecommended():
    # No GPU doesn't mean "can't run" — it means CPU fallback, same as the
    # existing hardware-latency messaging (TODO.md: "CPU-only: 500ms-3s").
    profile = _profile(ram_gb=32, vram_gb=None)
    fit = classify_fit(profile, min_ram_gb=8, recommended_ram_gb=16, min_vram_gb=8, recommended_vram_gb=16)
    assert fit == FIT_WILL_RUN_SLOWER


def test_gpu_model_with_insufficient_free_vram_runs_slower():
    # GPU present but not enough currently-free VRAM (e.g. eaten by other
    # apps) — must not silently report "preferred" based on total VRAM.
    profile = _profile(ram_gb=32, vram_gb=4)
    fit = classify_fit(profile, min_ram_gb=8, recommended_ram_gb=16, min_vram_gb=8, recommended_vram_gb=16)
    assert fit == FIT_WILL_RUN_SLOWER


def test_insufficient_ram_is_not_recommended_even_with_plenty_of_vram():
    profile = _profile(ram_gb=2, vram_gb=24)
    fit = classify_fit(profile, min_ram_gb=8, recommended_ram_gb=16, min_vram_gb=8, recommended_vram_gb=16)
    assert fit == FIT_NOT_RECOMMENDED


def test_tight_headroom_on_a_capable_machine_downgrades_but_does_not_reject():
    # 32GB total but only 3GB free right now (browser + Docker running).
    # Transient load must not brand a model the machine can clearly host as
    # "not recommended" — the user can close apps and the OS reclaims cache.
    # It downgrades to "will run, slower" instead.
    profile = HardwareProfile(
        total_ram_gb=32, available_ram_gb=3, gpu_name=None, total_vram_gb=None, available_vram_gb=None, is_ssd=True
    )
    fit = classify_fit(profile, min_ram_gb=4, recommended_ram_gb=8)
    assert fit == FIT_WILL_RUN_SLOWER


def test_total_ram_below_minimum_is_a_hard_reject():
    # A real ceiling — no amount of closing apps makes a 40GB model fit in 8GB.
    profile = HardwareProfile(
        total_ram_gb=8, available_ram_gb=7, gpu_name=None, total_vram_gb=None, available_vram_gb=None, is_ssd=True
    )
    assert classify_fit(profile, min_ram_gb=40, recommended_ram_gb=64) == FIT_NOT_RECOMMENDED


def test_idle_capable_machine_is_preferred():
    profile = HardwareProfile(
        total_ram_gb=32, available_ram_gb=28, gpu_name=None, total_vram_gb=None, available_vram_gb=None, is_ssd=True
    )
    assert classify_fit(profile, min_ram_gb=4, recommended_ram_gb=8) == FIT_PREFERRED


def test_detect_hardware_survives_missing_gpu_tooling(monkeypatch):
    # No nvidia-smi on PATH, no lsblk/PowerShell/diskutil available — must
    # still return a profile (RAM-only) rather than raising.
    monkeypatch.setattr(system_profile.shutil, "which", lambda name: None)
    monkeypatch.setattr(
        system_profile.subprocess,
        "run",
        lambda *a, **k: (_ for _ in ()).throw(FileNotFoundError()),
    )
    profile = detect_hardware()
    assert profile.total_ram_gb > 0
    assert profile.gpu_name is None
    assert profile.available_vram_gb is None
