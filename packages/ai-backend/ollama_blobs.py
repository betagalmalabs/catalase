"""Finds the GGUF weight files already on this machine, so llama.cpp can run
them without Ollama's daemon (or even its binary) being present: Ollama's own
downloads, Catalase's direct downloads, and GGUFs fetched by other llama.cpp
tools into the Hugging Face cache (~/.cache/huggingface/hub) or llama.cpp's
own cache folder.

Ollama stores models content-addressed (Catalase's own downloads use the same layout):

    <models dir>/manifests/<host>/<namespace>/<name>/<tag>   JSON manifest
    <models dir>/blobs/sha256-<hex>                          layer files

A manifest's layer with mediaType ``application/vnd.ollama.image.model`` is
the GGUF weights. Nothing here talks to Ollama or writes anything: it only
reads those files, and only returns a blob that really exists and starts with
the GGUF magic bytes.
"""
from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

MODEL_LAYER_MEDIA_TYPE = "application/vnd.ollama.image.model"
DEFAULT_REGISTRY = "registry.ollama.ai"
_DIGEST_RE = re.compile(r"^sha256:([0-9a-f]{64})$")
_GGUF_MAGIC = b"GGUF"


@dataclass(frozen=True)
class BlobModel:
    tag: str  # what the user selects, e.g. "qwen2.5-coder:1.5b"
    path: Path  # the GGUF blob
    size_bytes: int

    @property
    def size_gb(self) -> float:
        return round(self.size_bytes / (1024**3), 2)


def models_dirs() -> list[Path]:
    """Every plausible Ollama models folder that exists on this machine, in
    priority order. OLLAMA_MODELS wins; the Linux system-service location is
    included because a root-installed Ollama keeps models there, not in ~."""
    candidates: list[Path] = []
    override = os.environ.get("OLLAMA_MODELS")
    if override:
        candidates.append(Path(override))
    candidates.append(Path.home() / ".ollama" / "models")
    if sys.platform.startswith("linux"):
        candidates.append(Path("/usr/share/ollama/.ollama/models"))
    # Models Catalase downloaded itself (ollama_registry.py), same layout.
    candidates.append(Path.home() / ".catalase" / "ollama-models")
    seen: set[str] = set()
    found: list[Path] = []
    for path in candidates:
        key = str(path)
        if key in seen:
            continue
        seen.add(key)
        try:
            if (path / "manifests").is_dir():
                found.append(path)
        except OSError:
            continue
    return found


# ---- GGUFs fetched by other llama.cpp tools (Hugging Face / llama.cpp caches) --

_QUANT_RE = re.compile(r"(IQ\d_[A-Z0-9_]+|Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32)", re.IGNORECASE)
_SHARD_RE = re.compile(r"-(\d{5})-of-(\d{5})$")


def gguf_cache_dirs() -> list[Path]:
    """Existing folders other llama.cpp tools download GGUFs into.
    Hugging Face hub layout: HF_HUB_CACHE, HF_HOME/hub, ~/.cache/huggingface/hub.
    llama.cpp's flat cache: LLAMA_CACHE, then the per-OS default."""
    home = Path.home()
    candidates: list[Path] = []
    for var, sub in (("HF_HUB_CACHE", ""), ("HUGGINGFACE_HUB_CACHE", ""), ("HF_HOME", "hub"), ("LLAMA_CACHE", "")):
        value = os.environ.get(var)
        if value:
            candidates.append(Path(value) / sub if sub else Path(value))
    candidates.append(home / ".cache" / "huggingface" / "hub")
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        candidates.append(Path(local_app) / "llama.cpp")
    candidates += [home / ".cache" / "llama.cpp", home / "Library" / "Caches" / "llama.cpp"]
    seen: set[str] = set()
    found: list[Path] = []
    for path in candidates:
        if str(path) in seen:
            continue
        seen.add(str(path))
        try:
            if path.is_dir():
                found.append(path)
        except OSError:
            continue
    return found


def _quant_of(stem: str) -> str:
    matches = _QUANT_RE.findall(stem)
    return matches[-1].upper() if matches else ""


def _usable_gguf(path: Path) -> bool:
    """A runnable chat model file: not a vision projector, embedding or draft model, and for split models only
    the first shard (llama.cpp finds the rest next to it)."""
    stem = path.stem
    lowered = stem.lower()
    # Vision projectors, embedding models and speculative-decoding draft models
    # ("mtp-...") are not chat models.
    if path.suffix.lower() != ".gguf" or "mmproj" in lowered or "embed" in lowered or lowered.startswith("mtp-"):
        return False
    shard = _SHARD_RE.search(stem)
    return not shard or shard.group(1) == "00001"


def _total_size(path: Path) -> int:
    """File size, summed across shards for a split model."""
    shard = _SHARD_RE.search(path.stem)
    try:
        if not shard:
            return path.stat().st_size
        prefix = path.stem[: shard.start()]
        return sum(p.stat().st_size for p in path.parent.glob(f"{prefix}-*-of-{shard.group(2)}.gguf"))
    except OSError:
        return 0


def _hf_models(hub: Path) -> list[BlobModel]:
    """models--<org>--<repo>/snapshots/<rev>/<file>.gguf -> hf.co/<org>/<repo>:<QUANT>."""
    out: list[BlobModel] = []
    try:
        repos = [p for p in hub.iterdir() if p.is_dir() and p.name.startswith("models--")]
    except OSError:
        return out
    for repo_dir in sorted(repos):
        repo = repo_dir.name[len("models--"):].replace("--", "/")
        snapshots = repo_dir / "snapshots"
        try:
            revs = sorted((p for p in snapshots.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            continue
        seen: set[str] = set()
        for rev in revs:  # newest snapshot wins for a given file
            try:
                files = sorted(p for p in rev.rglob("*.gguf") if p.is_file())
            except OSError:
                continue
            for f in files:
                if not _usable_gguf(f) or not _is_gguf(f):
                    continue
                stem = _SHARD_RE.sub("", f.stem)
                label = _quant_of(stem) or stem
                if label in seen:
                    label = stem  # two files with one quant label: tell them apart by name
                if label in seen:
                    continue
                seen.add(label)
                out.append(BlobModel(tag=f"hf.co/{repo}:{label}", path=f, size_bytes=_total_size(f)))
    return out


def _flat_cache_models(folder: Path) -> list[BlobModel]:
    """llama.cpp's own cache: flat files named <owner>_<repo>_<file>.gguf."""
    out: list[BlobModel] = []
    try:
        files = sorted(p for p in folder.glob("*.gguf") if p.is_file())
    except OSError:
        return out
    for f in files:
        if not _usable_gguf(f) or not _is_gguf(f):
            continue
        stem = _SHARD_RE.sub("", f.stem)
        quant = _quant_of(stem)
        base = stem[: stem.upper().rfind(quant)].rstrip("-_.") if quant else stem
        out.append(BlobModel(tag=f"{base or stem}:{quant or 'gguf'}", path=f, size_bytes=_total_size(f)))
    return out


def _is_gguf(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            return handle.read(4) == _GGUF_MAGIC
    except OSError:
        return False


def _model_blob(models_dir: Path, manifest_path: Path) -> tuple[Path, int] | None:
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    layers = manifest.get("layers") if isinstance(manifest, dict) else None
    if not isinstance(layers, list):
        return None
    for layer in layers:
        if not isinstance(layer, dict) or layer.get("mediaType") != MODEL_LAYER_MEDIA_TYPE:
            continue
        match = _DIGEST_RE.match(str(layer.get("digest", "")))
        if not match:  # also blocks any path-traversal attempt via a hand-edited manifest
            return None
        blob = models_dir / "blobs" / f"sha256-{match.group(1)}"
        try:
            if blob.is_file() and _is_gguf(blob):
                return blob, blob.stat().st_size
        except OSError:
            return None
        return None
    return None


def _display_tag(parts: tuple[str, ...]) -> str:
    """('registry.ollama.ai','library','qwen2.5-coder','1.5b') -> 'qwen2.5-coder:1.5b'"""
    host, *name_parts, tag = parts
    namespace, name = (name_parts[0], "/".join(name_parts[1:])) if len(name_parts) > 1 else ("", name_parts[0])
    if host == DEFAULT_REGISTRY:
        prefix = "" if namespace == "library" else f"{namespace}/"
    else:
        prefix = f"{host}/{namespace}/" if namespace else f"{host}/"
    return f"{prefix}{name}:{tag}"


def list_blob_models() -> list[BlobModel]:
    """Every downloaded model whose GGUF file is present. First hit wins when
    the same tag exists in more than one place."""
    out: dict[str, BlobModel] = {}
    for models_dir in models_dirs():
        manifests = models_dir / "manifests"
        try:
            files = [p for p in manifests.rglob("*") if p.is_file()]
        except OSError:
            continue
        for manifest_path in sorted(files):
            parts = manifest_path.relative_to(manifests).parts
            if len(parts) < 3:  # host/name/tag at the very least
                continue
            found = _model_blob(models_dir, manifest_path)
            if found is None:
                continue
            tag = _display_tag(parts)
            out.setdefault(tag, BlobModel(tag=tag, path=found[0], size_bytes=found[1]))
    for cache in gguf_cache_dirs():
        for model in _hf_models(cache) + _flat_cache_models(cache):
            out.setdefault(model.tag, model)  # Ollama's / Catalase's own copies win
    return sorted(out.values(), key=lambda m: m.tag)


def normalize_tag(tag: str) -> str:
    """'qwen2.5-coder' -> 'qwen2.5-coder:latest' (Ollama's own default)."""
    tag = tag.strip()
    _, sep, rest = tag.rpartition(":")
    if sep and "/" not in rest:
        return tag
    return f"{tag}:latest"


def find_blob_for_tag(tag: str) -> BlobModel | None:
    wanted = normalize_tag(tag)
    for model in list_blob_models():
        if model.tag == wanted:
            return model
    return None
