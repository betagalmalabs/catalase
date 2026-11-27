"""Downloads a model's GGUF straight from the Ollama model registry, with no
Ollama daemon or binary involved, so llama.cpp can run on a machine that has
never had Ollama.

The registry speaks the standard OCI/Docker v2 protocol:

    GET {registry}/v2/<namespace>/<name>/manifests/<tag>   -> JSON manifest
    GET {registry}/v2/<namespace>/<name>/blobs/<digest>    -> layer (usually a redirect to a CDN)

Files land in Catalase's own folder, using the same manifests/ + blobs/ layout
Ollama uses, so ollama_blobs.py finds them with no special casing:

    ~/.catalase/ollama-models/manifests/registry.ollama.ai/<namespace>/<name>/<tag>
    ~/.catalase/ollama-models/blobs/sha256-<hex>

Only the weights layer is fetched. llama.cpp reads the chat template from the
GGUF itself, so Ollama's separate template/params layers are not needed.
Public library models need no login. Nothing here is ever written to, or
deleted from, Ollama's own models folder.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
from collections.abc import AsyncIterator
from pathlib import Path

import httpx

import ollama_blobs

REGISTRY_URL = os.environ.get("CATALASE_OLLAMA_REGISTRY", "https://registry.ollama.ai")
REGISTRY_HOST = "registry.ollama.ai"
MANIFEST_ACCEPT = "application/vnd.docker.distribution.manifest.v2+json"
STALL_SECONDS = float(os.environ.get("CATALASE_PULL_STALL_SECONDS", "120"))
CHUNK = 1024 * 1024
_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def own_models_dir() -> Path:
    """Resolved at call time so a changed HOME (tests, portable setups) is honoured."""
    return Path.home() / ".catalase" / "ollama-models"


def parse_tag(tag: str) -> tuple[str, str, str] | None:
    """'qwen2.5-coder:1.5b' -> ('library', 'qwen2.5-coder', '1.5b'). None for
    anything the public registry does not serve (other hosts, odd characters)."""
    tag = tag.strip()
    name_part, sep, tag_part = tag.rpartition(":")
    if not sep or "/" in tag_part:
        name_part, tag_part = tag, "latest"
    pieces = name_part.split("/")
    if len(pieces) == 1:
        namespace, name = "library", pieces[0]
    elif len(pieces) == 2:
        namespace, name = pieces
    else:
        return None  # e.g. hf.co/user/repo: a different registry
    if "." in namespace and namespace != "library":
        return None  # looks like a host name
    if not (_NAME_RE.match(namespace) and _NAME_RE.match(name) and _TAG_RE.match(tag_part)):
        return None
    return namespace, name, tag_part


def _error(code: str, message: str) -> dict:
    return {"status": "error", "code": code, "error": message}


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


async def pull(tag: str, *, models_dir: Path | None = None, client: httpx.AsyncClient | None = None) -> AsyncIterator[dict]:
    """Streams Ollama-style progress events ({status, total, completed}, then
    {status: 'success'}), the same shape OllamaClient.pull_model yields, so the
    existing UI renders either. Failures arrive as a single error event."""
    parsed = parse_tag(tag)
    if parsed is None:
        yield _error("unsupported_model", f"'{tag}' can't be downloaded without Ollama (only models from the Ollama library can).")
        return
    namespace, name, version = parsed
    root = models_dir or own_models_dir()
    owns_client = client is None
    client = client or httpx.AsyncClient(timeout=httpx.Timeout(connect=15.0, read=60.0, write=30.0, pool=30.0), follow_redirects=True)
    try:
        yield {"status": "pulling manifest"}
        try:
            resp = await client.get(
                f"{REGISTRY_URL}/v2/{namespace}/{name}/manifests/{version}", headers={"Accept": MANIFEST_ACCEPT}
            )
        except httpx.HTTPError as exc:
            yield _error("registry_unreachable", f"Could not reach the Ollama model registry ({type(exc).__name__}). Check your internet connection.")
            return
        if resp.status_code == 404:
            yield _error("model_not_found", f"{tag} does not exist in the Ollama library. Check the name for typos.")
            return
        if resp.status_code >= 400:
            yield _error("registry_error", f"The Ollama model registry answered {resp.status_code}. Try again in a moment.")
            return
        try:
            manifest = resp.json()
            layer = next(
                x for x in manifest["layers"] if x.get("mediaType") == ollama_blobs.MODEL_LAYER_MEDIA_TYPE
            )
            digest = str(layer["digest"])
            size = int(layer["size"])
        except (ValueError, KeyError, StopIteration, TypeError):
            yield _error("bad_manifest", f"{tag} has no downloadable model file.")
            return
        match = re.match(r"^sha256:([0-9a-f]{64})$", digest)
        if not match:
            yield _error("bad_manifest", f"{tag} has an unrecognised file digest.")
            return
        hexd = match.group(1)

        blobs = root / "blobs"
        final = blobs / f"sha256-{hexd}"
        partial = blobs / f"sha256-{hexd}.partial"
        manifest_path = root / "manifests" / REGISTRY_HOST / namespace / name / version
        try:
            blobs.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            yield _error("disk_error", f"Could not create the model folder {blobs}: {exc.strerror or exc}")
            return

        if not (final.is_file() and final.stat().st_size == size):
            have = partial.stat().st_size if partial.is_file() else 0
            if have > size:
                partial.unlink()
                have = 0
            headers = {"Range": f"bytes={have}-"} if have else {}
            label = f"pulling {hexd[:12]}"
            try:
                async with client.stream("GET", f"{REGISTRY_URL}/v2/{namespace}/{name}/blobs/{digest}", headers=headers) as blob:
                    if blob.status_code >= 400 and blob.status_code != 416:
                        yield _error("registry_error", f"The download server answered {blob.status_code}. Try again in a moment.")
                        return
                    resume = have > 0 and blob.status_code == 206
                    if not resume:
                        have = 0
                    mode = "ab" if resume else "wb"
                    chunks = blob.aiter_bytes(CHUNK).__aiter__()
                    done = have
                    last_emit = 0.0
                    with partial.open(mode) as out:
                        while True:
                            try:
                                chunk = await asyncio.wait_for(chunks.__anext__(), timeout=STALL_SECONDS)
                            except StopAsyncIteration:
                                break
                            except asyncio.TimeoutError:
                                yield _error(
                                    "stalled",
                                    f"No download progress for {int(STALL_SECONDS)}s, so the install of {tag} was stopped. "
                                    "Check your connection and free disk space, then try again (it resumes where it left off).",
                                )
                                return
                            out.write(chunk)
                            done += len(chunk)
                            loop_time = asyncio.get_running_loop().time()
                            if loop_time - last_emit >= 0.25:
                                last_emit = loop_time
                                yield {"status": label, "total": size, "completed": min(done, size)}
                    yield {"status": label, "total": size, "completed": min(done, size)}
            except httpx.HTTPError as exc:
                yield _error(
                    "connection_lost",
                    f"The download of {tag} was interrupted ({type(exc).__name__}). Try again — it resumes where it left off.",
                )
                return
            except OSError as exc:
                code = "insufficient_disk" if getattr(exc, "errno", None) == 28 else "disk_error"
                yield _error(code, f"Could not write the model file: {exc.strerror or exc}")
                return

            if partial.stat().st_size != size:
                yield _error("incomplete", f"The download of {tag} ended early ({partial.stat().st_size} of {size} bytes). Try again to resume.")
                return
            yield {"status": "verifying sha256 digest"}
            if await asyncio.to_thread(_sha256_file, partial) != hexd:
                partial.unlink(missing_ok=True)
                yield _error("corrupt", f"The downloaded file for {tag} failed its integrity check and was discarded. Try again.")
                return
            if not ollama_blobs._is_gguf(partial):
                partial.unlink(missing_ok=True)
                yield _error("not_gguf", f"{tag} is not a GGUF model file llama.cpp can run.")
                return
            partial.replace(final)

        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(json.dumps({"schemaVersion": 2, "layers": [layer]}), encoding="utf-8")
        yield {"status": "success"}
    finally:
        if owns_client:
            await client.aclose()


def delete(tag: str, *, models_dir: Path | None = None) -> bool:
    """Removes a model Catalase downloaded itself (and its weights file when no
    other manifest uses it). Never touches Ollama's own folder. True if the
    model was present here."""
    parsed = parse_tag(tag)
    root = models_dir or own_models_dir()
    if parsed is None:
        return False
    namespace, name, version = parsed
    manifest_path = root / "manifests" / REGISTRY_HOST / namespace / name / version
    if not manifest_path.is_file():
        return False
    blob_names: list[str] = []
    try:
        for layer in json.loads(manifest_path.read_text(encoding="utf-8")).get("layers", []):
            m = re.match(r"^sha256:([0-9a-f]{64})$", str(layer.get("digest", "")))
            if m:
                blob_names.append(f"sha256-{m.group(1)}")
    except (OSError, ValueError):
        pass
    manifest_path.unlink()
    still_used: set[str] = set()
    for other in (root / "manifests").rglob("*"):
        if other.is_file():
            try:
                still_used.update(
                    f"sha256-{str(x.get('digest', ''))[7:]}" for x in json.loads(other.read_text(encoding="utf-8")).get("layers", [])
                )
            except (OSError, ValueError):
                continue
    for blob_name in blob_names:
        if blob_name not in still_used:
            (root / "blobs" / blob_name).unlink(missing_ok=True)
    return True


def is_own_model(tag: str, *, models_dir: Path | None = None) -> bool:
    parsed = parse_tag(tag)
    if parsed is None:
        return False
    namespace, name, version = parsed
    return ((models_dir or own_models_dir()) / "manifests" / REGISTRY_HOST / namespace / name / version).is_file()
