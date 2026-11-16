"""Regression guards for the bugs found in the 0.0.4 assessment.

Each bug gets BOTH a positive case (the fix works) and a negative case (the
fix didn't over-apply and break the behaviour it sits next to) -- a fix that
only has a positive test can pass while having broken everything around it.

Bug numbering matches ISSUES-AND-FIXES.md.
"""
from __future__ import annotations

import base64
import subprocess

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


# ---------------------------------------------------------------------------
# B1 -- POST /shutdown exists and is shaped correctly.
#
# The endpoint's real effect (process exit) can't be exercised against
# TestClient, which never starts a signal-handling server -- that half is
# covered live in the packaged-build verification. What IS testable here, and
# what actually regressed before, is that the route exists at all: the
# packaged app calls it blind, and a missing route silently degrades straight
# back to force-kill (and therefore back to the _MEI leak).
# ---------------------------------------------------------------------------

def test_b1_shutdown_route_is_registered():
    paths = {getattr(r, "path", None) for r in main.app.routes}
    assert "/shutdown" in paths


def test_b1_shutdown_route_is_post_only():
    """GET must not trigger it. A shutdown reachable by GET could be fired by
    anything that merely *browses* the API surface -- a link preview, a
    crawler, an over-eager dev tool."""
    route = next(r for r in main.app.routes if getattr(r, "path", None) == "/shutdown")
    assert route.methods == {"POST"}


def test_b1_negative_health_still_works_and_does_not_shut_down(client):
    """The endpoint next door must be untouched -- /health is polled
    constantly by waitForHealth/reclaimStalePort, and if adding /shutdown had
    disturbed it the app could never confirm the backend was up.

    /health's body grew a "version" field (2026-10-01) so
    reclaimStalePort (apps/desktop/main/aiBackend.js) can tell a stale
    orphaned backend from a previous install apart from this build's own --
    previously ANY healthy response was reused unconditionally, so a user
    installing a newer Catalase while an old ai-backend.exe was still alive
    on port 7432 silently kept talking to the old one forever, with every
    backend-side fix in the new version never actually applying."""
    for _ in range(3):
        body = client.get("/health").json()
        assert body["status"] == "ok"
        assert body["version"] == main.BACKEND_VERSION


# ---------------------------------------------------------------------------
# A6 -- Claude Code CLI image attachments.
# ---------------------------------------------------------------------------

_PNG_DATA_URL = "data:image/png;base64," + base64.b64encode(b"fake png bytes").decode()


def test_a6_positive_images_reach_cli_with_alias_suffixed_model(client, monkeypatch, tmp_path):
    """The id the real model selector sends is 'claude-code-cli:sonnet'. That
    string ALSO matches litellm_adapter.is_local_model()'s "has a colon, no
    slash" Ollama heuristic, which is exactly how the rejection kept firing
    after the first fix attempt."""
    seen = {}

    async def fake_stream_chat(*, message, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        seen["images"] = images
        seen["root"] = root
        yield "described"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "claude-code-cli:sonnet",
            "images": [_PNG_DATA_URL], "root": str(tmp_path),
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert data["type"] == "done", f"expected success, got {data}"
    assert seen["images"] == [_PNG_DATA_URL]
    assert seen["root"] == str(tmp_path), "root must reach the CLI: it sets cwd, which is what makes the image path readable"


def test_a6_positive_images_reach_cli_with_bare_model_id(client, monkeypatch, tmp_path):
    """The bare id has no colon, so it never tripped is_local_model -- which is
    why it passed while the suffixed form was broken. Keep both covered."""
    seen = {}

    async def fake_stream_chat(*, message, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        seen["images"] = images
        yield "described"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "claude-code-cli",
            "images": [_PNG_DATA_URL], "root": str(tmp_path),
        })
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert data["type"] == "done"
    assert seen["images"] == [_PNG_DATA_URL]


def test_a6_negative_ollama_still_rejects_images(client, monkeypatch, tmp_path):
    """The fix must NOT have opened the floodgates: a plain Ollama model has no
    mechanism to receive an image, and silently answering as though it had seen
    one is worse than refusing."""
    async def fail_if_called(*args, **kwargs):
        raise AssertionError("ollama must not be called when the image was rejected")
        yield  # pragma: no cover

    monkeypatch.setattr(main.ollama, "stream_chat", fail_if_called)

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": "qwen2.5-coder:1.5b",
            "images": [_PNG_DATA_URL], "root": str(tmp_path),
        })
        data = ws.receive_json()

    assert data["type"] == "error"
    assert data["code"] == "IMAGES_NOT_SUPPORTED"


def test_a6_negative_other_coding_plan_clis_still_reject_images(client, monkeypatch, tmp_path):
    """Only the Claude Code CLI got the temp-file mechanism. Copilot/Codex/etc.
    must still refuse rather than silently dropping the attachment."""
    other_cli = next(iter(main.CLI_CODING_PLAN_MODEL_IDS), None)
    if other_cli is None:
        pytest.skip("no non-Claude CLI coding-plan providers configured")

    with client.websocket_connect("/") as ws:
        ws.send_json({
            "type": "chat", "message": "what is this?", "model": other_cli,
            "images": [_PNG_DATA_URL], "root": str(tmp_path),
        })
        data = ws.receive_json()

    assert data["type"] == "error"
    assert data["code"] == "IMAGES_NOT_SUPPORTED"


def test_a6_negative_text_only_cli_chat_still_works(client, monkeypatch):
    """Regression guard for the stdin change: switching the prompt from argv to
    stdin touches EVERY cli chat, not just image ones."""
    seen = {}

    async def fake_stream_chat(*, message, model=None, images=None, root=None, timeout=120.0, cli_profile_home=None):
        seen["images"] = images
        yield "hello"

    monkeypatch.setattr(main, "claude_code_cli_stream_chat", fake_stream_chat)

    with client.websocket_connect("/") as ws:
        ws.send_json({"type": "chat", "message": "hi", "model": "claude-code-cli:sonnet"})
        while True:
            data = ws.receive_json()
            if data["type"] in ("done", "error"):
                break

    assert data["type"] == "done"
    assert not seen["images"], "a text-only turn must not fabricate an images payload"


# ---------------------------------------------------------------------------
# A6 -- image temp files must live inside the workspace root.
#
# This is the constraint the CLI's own sandbox enforces: it refuses to read
# outside its cwd ("may only examine file types in the allowed working
# directories"). Writing to the OS temp dir was the first failed attempt.
# ---------------------------------------------------------------------------

def test_a6_images_are_written_inside_workspace_root(tmp_path):
    from claude_code_cli import _write_images_to_temp_files

    raw = b"some png bytes"
    data_url = "data:image/png;base64," + base64.b64encode(raw).decode()
    paths = _write_images_to_temp_files([data_url], str(tmp_path))

    assert len(paths) == 1
    assert paths[0].exists()
    assert paths[0].read_bytes() == raw
    assert tmp_path in paths[0].parents, (
        "image must be written inside the workspace root -- the CLI sandbox "
        "refuses to read anywhere else, which is what broke the first attempt"
    )


def test_a6_negative_non_image_data_urls_are_skipped(tmp_path):
    """One malformed attachment must not take down the whole turn."""
    from claude_code_cli import _write_images_to_temp_files

    paths = _write_images_to_temp_files(
        ["not-a-data-url", "data:text/plain;base64,aGVsbG8="], str(tmp_path)
    )
    assert paths == []


def test_a6_negative_images_without_workspace_root_are_refused():
    """No root means no directory the CLI is allowed to read from. Refusing
    loudly beats answering as if the image had been seen."""
    import asyncio

    import claude_code_cli

    async def run():
        return [
            chunk async for chunk in claude_code_cli.stream_chat(
                message="what is this?", images=[_PNG_DATA_URL], root=None
            )
        ]

    chunks = asyncio.run(run())
    assert len(chunks) == 1
    assert "Open a folder" in chunks[0]


# ---------------------------------------------------------------------------
# B6 -- git writes "no changes added to commit" to STDOUT, not stderr.
#
# Pinned against the real binary rather than a fixture: this is a fact about
# git's behaviour that the fix depends on, and if a future git version moved
# the message to stderr the classifier would silently stop matching.
# ---------------------------------------------------------------------------

@pytest.mark.skipif(not __import__("shutil").which("git"), reason="git not on PATH")
def test_b6_git_writes_nothing_to_commit_on_stdout(tmp_path):
    def git(*args):
        return subprocess.run(
            ["git", *args], cwd=tmp_path, capture_output=True, text=True
        )

    git("init")
    git("config", "user.email", "t@t.local")
    git("config", "user.name", "T")
    (tmp_path / "a.txt").write_text("hello\n")
    git("add", "-A")
    git("commit", "-m", "initial")
    (tmp_path / "a.txt").write_text("hello\nmodified\n")

    result = git("commit", "-m", "should fail")

    assert result.returncode != 0
    assert "no changes added to commit" in result.stdout, (
        "the message the classifier keys on must be on stdout"
    )
    assert "no changes added to commit" not in result.stderr, (
        "stderr-only matching is exactly the bug -- if this ever fails, the "
        "message moved and gitPanel.js's combined-stream match needs review"
    )
