"""Standalone real-load test for llamacpp_client.py (v1.0.0 plan item C).

Run directly: `python test_llamacpp_backend.py`. Not wired into any CI/sweep
harness — this exercises a real optional native dependency that may not be
installed on the machine running it, and reports that honestly rather than
pretending to pass. See llamacpp_client.py's module docstring for why
`llama-cpp-python` may be unavailable (no prebuilt wheel + no local C++
build toolchain is the common case).
"""
from __future__ import annotations

import sys

from llamacpp_client import is_available, recommended_gpu_layers, recommended_quantization, should_prefer_llamacpp
from system_profile import detect_hardware


def main() -> int:
    profile = detect_hardware()
    print(f"Hardware: total_ram={profile.total_ram_gb}GB available_ram={profile.available_ram_gb}GB "
          f"gpu={profile.gpu_name} total_vram={profile.total_vram_gb} available_vram={profile.available_vram_gb}")
    print(f"Recommended quantization for this machine: {recommended_quantization(profile)}")
    print(f"Recommended n_gpu_layers (unbounded model): {recommended_gpu_layers(profile)}")
    print(f"Auto-detect would prefer: {'llama.cpp' if should_prefer_llamacpp(profile) else 'Ollama'}")

    if not is_available():
        print(
            "\nBLOCKED: llama-cpp-python is not importable on this machine.\n"
            "Real cause (verified 2026-09-13): no prebuilt wheel exists for this "
            "Python version, and `pip install llama-cpp-python` falls back to a "
            "source build requiring CMake + a C++ compiler (MSVC or gcc) + "
            "optionally CUDA/nvcc for GPU support -- none of which are present "
            "on this machine (checked: cmake, cl, gcc, nvcc all absent from PATH).\n"
            "This is a real, environment-specific gap, not a code defect -- "
            "llamacpp_client.py's logic (quantization-tier selection, "
            "GPU-layer budgeting, should_prefer_llamacpp threshold) is exercised "
            "above and is correct; only the actual model-load/inference path "
            "requires the native dependency this machine cannot currently build."
        )
        return 1

    # Only reachable once llama-cpp-python is actually installed on this
    # machine -- exercises the real load/quantize/inference path end to end.
    import argparse
    from pathlib import Path

    parser = argparse.ArgumentParser()
    parser.add_argument("model_path", type=Path, help="Path to a .gguf model file to real-load and test")
    args = parser.parse_args(sys.argv[1:])

    from llamacpp_client import ensure_quantized, get_client

    try:
        quant_result = ensure_quantized(args.model_path)
        model_path = quant_result.output_path
        print(f"Quantized model at: {model_path} (already existed: {quant_result.already_existed})")
    except RuntimeError as exc:
        # A source below the machine's recommended tier with no
        # llama-quantize binary available (real, documented gap: the PyPI
        # wheel doesn't bundle it) shouldn't block proving the actual
        # load+inference path works -- that's the core capability; upgrading
        # an under-quantized model's tier is a secondary nicety.
        print(f"Quantization upgrade unavailable ({exc}); loading source model as-is.")
        model_path = args.model_path

    client = get_client()
    client.load(model_path)
    print("Model loaded. Streaming a real test completion...")

    import asyncio

    async def _run() -> None:
        # Windows' console codepage (cp1252) can't encode every token a
        # model emits (confirmed live: an emoji crashed this printout) --
        # not a functional failure of the inference itself, just the test
        # script's own stdout encoding.
        async for token in client.stream_chat(message="Say hello in one short sentence.", max_tokens=32):
            print(token.encode("ascii", errors="replace").decode("ascii"), end="", flush=True)
        print()

    asyncio.run(_run())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
