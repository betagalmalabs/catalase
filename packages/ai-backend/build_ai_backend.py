"""Freezes packages/ai-backend into a standalone executable (no Python
required on the target machine) via PyInstaller, for bundling into the
Electron installer (apps/desktop's electron-builder config expects the
result at packages/ai-backend/dist/ai-backend[.exe]).

Usage: python build_ai_backend.py
Run from packages/ai-backend/ with its own .venv active (or point
PyInstaller's `python` at that venv) — the frozen build only includes
what's importable in the environment it runs in.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parent
TIKTOKEN_CACHE_DIR = ROOT / "build_assets" / "tiktoken_cache"


def ensure_tiktoken_cache() -> None:
    """Pre-downloads and caches the cl100k_base encoding so the frozen
    binary never needs network access on first run (see main.py's
    sys._MEIPASS/TIKTOKEN_CACHE_DIR handling for the runtime half of this).
    Idempotent — skips if already cached from a prior build."""
    TIKTOKEN_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if any(TIKTOKEN_CACHE_DIR.iterdir()):
        print(f"tiktoken cache already populated at {TIKTOKEN_CACHE_DIR}, skipping download")
        return
    import os

    os.environ["TIKTOKEN_CACHE_DIR"] = str(TIKTOKEN_CACHE_DIR)
    import tiktoken

    tiktoken.get_encoding("cl100k_base")
    print(f"tiktoken cache populated at {TIKTOKEN_CACHE_DIR}")


def main() -> None:
    ensure_tiktoken_cache()

    dist_dir = ROOT / "dist"
    build_dir = ROOT / "build"
    for stale in (dist_dir, build_dir):
        if stale.exists():
            shutil.rmtree(stale)

    add_data_sep = ";" if sys.platform == "win32" else ":"
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--name",
        "ai-backend",
        "--onefile",
        "--console",
        "main.py",
        "--exclude-module",
        "spacy",
        "--exclude-module",
        "sqlalchemy",
        "--exclude-module",
        "ruff",
        # litellm.proxy is the optional LiteLLM gateway server (needs the
        # litellm[proxy] extras such as orjson); the backend only uses litellm
        # as a client library, so keep it out of the bundle.
        "--exclude-module",
        "litellm.proxy",
        "--exclude-module",
        "litellm.enterprise",
        "--collect-all",
        "litellm",
        # tiktoken discovers its encodings (cl100k_base, etc.) via a
        # pkgutil-based plugin registry over the tiktoken_ext namespace
        # package — PyInstaller's static import analysis doesn't see that
        # dynamic discovery, so tiktoken_ext.openai_public (where
        # cl100k_base's constructor actually lives) silently isn't bundled
        # without this, and get_encoding("cl100k_base") fails at runtime
        # with "Unknown encoding" / "Plugins found: []" despite the cache
        # file itself being present and correct.
        "--hidden-import",
        "tiktoken_ext.openai_public",
        "--collect-all",
        "tiktoken_ext",
        "--collect-all",
        "tree_sitter_python",
        "--collect-all",
        "tree_sitter_javascript",
        "--collect-all",
        "tree_sitter_typescript",
        "--collect-data",
        "matplotlib",
        "--add-data",
        f"{TIKTOKEN_CACHE_DIR}{add_data_sep}tiktoken_cache",
        # model_catalog.py loads the bundled baseline from
        # <_MEIPASS>/data/model_catalog_baseline.json when frozen. This file
        # was never added here, so in EVERY packaged release the frozen exe
        # 500'd on GET /models/catalog (FileNotFoundError inside
        # _load_baseline) and the app's model pickers silently fell back to
        # their five-entry placeholder seeds — the root cause of the "the
        # picker only shows a handful of models" reports against installs
        # that never reproduced from source. Destination "data/" matches the
        # non-frozen layout (Path(__file__).parent / "data").
        "--add-data",
        f"{ROOT / 'data' / 'model_catalog_baseline.json'}{add_data_sep}data",
        # cost_tracker.py loads data/pricing.json at import time (the price
        # table that the budget cap is enforced against) and refuses to start
        # without it, so a build that forgot this line would produce a backend
        # that never answers /health. Same "data/" destination as above.
        "--add-data",
        f"{ROOT / 'data' / 'pricing.json'}{add_data_sep}data",
        # llamacpp_worker.py is spawned as a standalone subprocess under a
        # separate, user-chosen interpreter (see llamacpp_external.py's
        # check_interpreter()) -- nothing in main.py imports it, so
        # PyInstaller's static analysis never bundles it on its own. Without
        # this, Path(__file__).parent / "llamacpp_worker.py" resolves to a
        # nonexistent file inside the frozen exe's extraction dir in every
        # packaged build, so the worker subprocess spawn fails immediately
        # and check_interpreter() falls back to its generic "does not
        # behave like a Python interpreter" message for EVERY interpreter
        # check -- including a perfectly good Python that's just missing
        # llama_cpp (bug B7, confirmed unfixed in 1.0.8 by directly testing
        # the real installed ai-backend.exe). Destination "." (bundle root)
        # matches where main.py and its sibling modules already land when
        # frozen onefile -- the same convention TIKTOKEN_CACHE_DIR's own
        # runtime lookup (main.py's sys._MEIPASS handling) relies on.
        "--add-data",
        f"{ROOT / 'llamacpp_worker.py'}{add_data_sep}.",
    ]
    print("Running:", " ".join(cmd))
    subprocess.run(cmd, cwd=ROOT, check=True)

    exe_name = "ai-backend.exe" if sys.platform == "win32" else "ai-backend"
    exe_path = dist_dir / exe_name
    if not exe_path.exists():
        raise SystemExit(f"Expected frozen binary at {exe_path}, but it wasn't produced.")
    print(f"Built {exe_path} ({exe_path.stat().st_size / 1_000_000:.1f} MB)")


if __name__ == "__main__":
    main()
