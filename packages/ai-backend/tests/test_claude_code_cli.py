"""Covers TODO.md Phase 1, "Claude Code CLI Provider" (subscription auth,
no API key). Mocks asyncio.create_subprocess_exec / shutil.which so these
tests never depend on `claude` or `npm` actually being installed on the
machine running the suite."""
from __future__ import annotations

import json

import pytest

import claude_code_cli
from claude_code_cli import (
    CLI_NOT_FOUND_MESSAGE,
    CLI_NOT_LOGGED_IN_MESSAGE,
    MODEL_ID,
    _translate_agent_event,
    auth_logout,
    detect,
    install,
    stream_chat,
)


class _FakeStreamReader:
    def __init__(self, lines: list[bytes] | None = None, whole: bytes = b""):
        self._lines = list(lines or [])
        self._whole = whole

    async def readline(self) -> bytes:
        if not self._lines:
            return b""
        return self._lines.pop(0)

    async def read(self) -> bytes:
        return self._whole


class _FakeStreamWriter:
    """Stands in for proc.stdin -- stream_chat now pipes the prompt via
    stdin (see claude_code_cli.py's stdin-vs-argv comment) rather than a
    positional argv element, so every fake process needs a writable stdin
    even when the test only cares about stdout."""
    def __init__(self):
        self.written = b""
        self.closed = False

    def write(self, data: bytes) -> None:
        self.written += data

    async def drain(self) -> None:
        pass

    def close(self) -> None:
        self.closed = True


class _FakeProc:
    def __init__(self, *, stdout_lines: list[bytes] | None = None, stderr: bytes = b"", returncode: int = 0):
        self.stdin = _FakeStreamWriter()
        self.stdout = _FakeStreamReader(lines=stdout_lines or [])
        self.stderr = _FakeStreamReader(whole=stderr)
        self._returncode = returncode
        self._communicate_result = (b"".join(stdout_lines or []), stderr)

    async def communicate(self):
        return self._communicate_result

    async def wait(self) -> int:
        return self._returncode

    def kill(self) -> None:
        pass

    @property
    def returncode(self) -> int:
        return self._returncode


def test_model_id_is_synthetic_and_not_a_real_provider_string():
    # Must not collide with litellm_adapter.is_local_model's "has a colon,
    # no slash" Ollama-tag heuristic, or main.py's dispatch order would
    # matter more than it should.
    assert ":" not in MODEL_ID


@pytest.mark.asyncio
async def test_detect_not_installed(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: None)
    status = await detect()
    assert status.installed is False
    assert status.logged_in is False
    assert status.version is None


@pytest.mark.asyncio
async def test_detect_installed_and_logged_in(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    calls = []
    auth_status = {
        "loggedIn": True,
        "authMethod": "claude.ai",
        "email": "user@example.com",
        "subscriptionType": "pro",
    }

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        calls.append(cmd)
        if "--version" in cmd:
            return _FakeProc(stdout_lines=[b"2.1.0\n"], returncode=0)
        return _FakeProc(stdout_lines=[(json.dumps(auth_status) + "\n").encode()], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert status.installed is True
    assert status.version == "2.1.0"
    assert status.logged_in is True
    assert status.subscription_type == "pro"
    assert len(calls) == 2
    # Real bug found live against the installed CLI: an earlier version of
    # detect() fired a real -p chat completion as its login probe (~4s,
    # billed API usage) purely to check login status. Confirms the cheaper
    # `auth status --json` subcommand is used instead — no `-p`/chat-style
    # invocation anywhere in the calls detect() actually made.
    assert not any("-p" in cmd for cmd in calls)


@pytest.mark.asyncio
async def test_detect_does_not_leak_email_or_org_into_cli_status(monkeypatch):
    # `claude auth status --json` includes the account email/orgId/orgName
    # — CliStatus deliberately only carries subscription_type through to
    # the backend response, not any account PII.
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")
    auth_status = {
        "loggedIn": True,
        "email": "user@example.com",
        "orgId": "org-123",
        "orgName": "Example Org",
        "subscriptionType": "max",
    }

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        if "--version" in cmd:
            return _FakeProc(stdout_lines=[b"2.1.0\n"], returncode=0)
        return _FakeProc(stdout_lines=[(json.dumps(auth_status) + "\n").encode()], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert not hasattr(status, "email")
    assert not hasattr(status, "org_id")
    assert not hasattr(status, "org_name")
    assert status.subscription_type == "max"


@pytest.mark.asyncio
async def test_detect_installed_but_not_logged_in(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        if "--version" in cmd:
            return _FakeProc(stdout_lines=[b"2.1.0\n"], returncode=0)
        return _FakeProc(stdout_lines=[(json.dumps({"loggedIn": False}) + "\n").encode()], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert status.installed is True
    assert status.logged_in is False
    assert status.subscription_type is None


@pytest.mark.asyncio
async def test_detect_auth_status_command_fails_reports_not_logged_in(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        if "--version" in cmd:
            return _FakeProc(stdout_lines=[b"2.1.0\n"], returncode=0)
        return _FakeProc(stdout_lines=[], stderr=b"not logged in", returncode=1)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert status.installed is True
    assert status.logged_in is False


@pytest.mark.asyncio
async def test_detect_malformed_auth_status_json_reports_not_logged_in(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        if "--version" in cmd:
            return _FakeProc(stdout_lines=[b"2.1.0\n"], returncode=0)
        return _FakeProc(stdout_lines=[b"not valid json\n"], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert status.installed is True
    assert status.logged_in is False


@pytest.mark.asyncio
async def test_detect_version_check_fails_reports_not_installed(monkeypatch):
    # `claude` resolves on PATH but errors out on --version (e.g. a broken
    # shim) — detect() must not crash, and must not falsely report installed.
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[], returncode=1)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    status = await detect()
    assert status.installed is False


@pytest.mark.asyncio
async def test_stream_chat_not_installed_yields_actionable_message(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: None)
    chunks = [chunk async for chunk in stream_chat(message="hi")]
    assert chunks == [CLI_NOT_FOUND_MESSAGE]


@pytest.mark.asyncio
async def test_stream_chat_streams_assistant_text_deltas(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    events = [
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "Hello"}]}},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": ", world"}]}},
        {"type": "result"},
    ]
    lines = [(json.dumps(e) + "\n").encode("utf-8") for e in events]

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=lines, returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    chunks = [chunk async for chunk in stream_chat(message="hi")]
    assert "".join(chunks) == "Hello, world"


@pytest.mark.asyncio
async def test_stream_chat_passes_verbose_flag_alongside_stream_json(monkeypatch):
    # Regression test: found live against the real installed CLI --
    # `--print --output-format stream-json` without `--verbose` fails fast
    # with "requires --verbose" instead of streaming anything (no tokens,
    # no error surfaced to the user, just a confusing empty response before
    # this was caught). Mocked subprocess tests alone didn't catch this
    # because they never assert the actual argv — this test does.
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    captured_cmd = []

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        captured_cmd.extend(cmd)
        return _FakeProc(stdout_lines=[], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    [chunk async for chunk in stream_chat(message="hi")]
    assert "--verbose" in captured_cmd
    assert "stream-json" in captured_cmd


@pytest.mark.asyncio
async def test_stream_chat_ignores_non_text_events(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    events = [
        {"type": "system", "subtype": "init"},
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "ok"}]}},
    ]
    lines = [(json.dumps(e) + "\n").encode("utf-8") for e in events]

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=lines, returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    chunks = [chunk async for chunk in stream_chat(message="hi")]
    assert "".join(chunks) == "ok"


@pytest.mark.asyncio
async def test_stream_chat_not_logged_in_error(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[], stderr=b"Error: not logged in", returncode=1)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    chunks = [chunk async for chunk in stream_chat(message="hi")]
    assert chunks == [CLI_NOT_LOGGED_IN_MESSAGE]


@pytest.mark.asyncio
async def test_stream_chat_malformed_json_line_is_skipped_not_raised(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    lines = [
        b"not json at all\n",
        (json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "fine"}]}}) + "\n").encode(),
    ]

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=lines, returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    chunks = [chunk async for chunk in stream_chat(message="hi")]
    assert "".join(chunks) == "fine"


@pytest.mark.asyncio
async def test_install_streams_progress_and_done(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/npm")

    lines = [b"added 1 package\n", b"done\n"]

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=lines, returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    events = [event async for event in install()]
    assert events[-1] == {"status": "done"}
    assert any(e.get("status") == "progress" for e in events)


@pytest.mark.asyncio
async def test_install_no_npm_yields_error(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: None)
    events = [event async for event in install()]
    assert events == [{"status": "error", "error": "npm not found on PATH — Node.js is required to install the Claude Code CLI."}]


@pytest.mark.asyncio
async def test_install_nonzero_exit_yields_error(monkeypatch):
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/npm")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[b"some output\n"], returncode=1)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    events = [event async for event in install()]
    assert events[-1] == {"status": "error", "error": "npm install exited with code 1."}


# Image attachment support: the CLI has no --image/--attach flag (confirmed
# against the real installed CLI's --help), but genuinely reads a local
# file when its path is referenced in the prompt text (confirmed live:
# `claude -p "what color is <path to a real red PNG>?"` correctly answered
# "Red."). CRITICAL correction verified live after an initial version of
# this feature wrote to the OS temp directory and got every read silently
# rejected: the CLI's own sandboxing only allows reads inside `cwd` ("...
# contains a suspicious Windows path pattern...", then "...may only
# examine file types in the allowed working directories for this
# session."). So images must be written inside the workspace root (`root`)
# and the subprocess's `cwd` must be set to that same `root` -- both
# covered below.

def test_write_images_to_temp_files_decodes_and_writes_real_files(tmp_path):
    import base64

    from claude_code_cli import _write_images_to_temp_files

    raw = b"not a real png but bytes are bytes for this test"
    data_url = f"data:image/png;base64,{base64.b64encode(raw).decode()}"
    paths = _write_images_to_temp_files([data_url], str(tmp_path))
    assert len(paths) == 1
    assert paths[0].exists()
    assert paths[0].read_bytes() == raw
    assert paths[0].suffix == ".png"
    # Must be inside root (or a subfolder of it) -- writing anywhere else
    # (e.g. the OS temp dir) is exactly the bug this test guards against.
    assert tmp_path in paths[0].parents


def test_write_images_to_temp_files_skips_unrecognized_data_urls(tmp_path):
    from claude_code_cli import _write_images_to_temp_files

    paths = _write_images_to_temp_files(["not-a-data-url", "data:text/plain;base64,aGVsbG8="], str(tmp_path))
    assert paths == []  # neither is an image/* data: URL -- skipped, not crashed


@pytest.mark.asyncio
async def test_stream_chat_with_images_references_temp_file_path_via_stdin_and_sets_cwd(monkeypatch, tmp_path):
    import base64

    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    captured_cmd = []
    captured_kwargs = {}
    captured_proc = {}

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        captured_cmd.extend(cmd)
        captured_kwargs.update(kwargs)
        proc = _FakeProc(stdout_lines=[], returncode=0)
        captured_proc["proc"] = proc
        return proc

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    data_url = f"data:image/png;base64,{base64.b64encode(b'fake png bytes').decode()}"
    [chunk async for chunk in stream_chat(message="what is this?", images=[data_url], root=str(tmp_path))]

    # The prompt (with the temp file path appended) is piped via stdin, not
    # a positional argv element -- verified live that argv-based invocation
    # corrupts a multi-line prompt containing a Windows path (see
    # claude_code_cli.py's stdin-vs-argv comment).
    prompt_sent = captured_proc["proc"].stdin.written.decode("utf-8")
    assert "what is this?" in prompt_sent
    assert str(tmp_path) in prompt_sent
    assert ".png" in prompt_sent
    assert captured_proc["proc"].stdin.closed
    # The subprocess's cwd must be `root` -- this is what actually makes
    # the CLI's sandbox treat the image path as allowed to read.
    assert captured_kwargs.get("cwd") == str(tmp_path)
    # Reading the image the app just wrote would otherwise sit behind an
    # interactive approval prompt that -p (non-interactive) mode can never
    # answer (confirmed live: without this, the model reports needing
    # permission and gives up) -- auto-approved narrowly to Read only.
    assert "--permission-mode" in captured_cmd
    assert "acceptEdits" in captured_cmd
    assert "--allowedTools" in captured_cmd
    assert "Read" in captured_cmd


@pytest.mark.asyncio
async def test_stream_chat_without_images_does_not_add_permission_flags(monkeypatch, tmp_path):
    """A plain text-only request has nothing that needs the CLI's normal
    approval flow bypassed -- the permission/allowedTools flags should
    only appear when images are actually attached."""
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    captured_cmd = []

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        captured_cmd.extend(cmd)
        return _FakeProc(stdout_lines=[], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    [chunk async for chunk in stream_chat(message="hi")]
    assert "--permission-mode" not in captured_cmd
    assert "--allowedTools" not in captured_cmd


@pytest.mark.asyncio
async def test_stream_chat_rejects_images_with_no_workspace_root(monkeypatch):
    """Without a real root there is no directory the CLI is allowed to
    read from -- silently ignoring the image (answering as if it were
    never sent) would be worse than an explicit, actionable error."""
    import base64

    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fail_if_called(*cmd, **kwargs):
        raise AssertionError("the CLI must never be invoked when images were sent with no workspace root")

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fail_if_called)

    data_url = f"data:image/png;base64,{base64.b64encode(b'fake png bytes').decode()}"
    chunks = [chunk async for chunk in stream_chat(message="what is this?", images=[data_url], root=None)]

    assert len(chunks) == 1
    assert "Open a folder" in chunks[0]


@pytest.mark.asyncio
async def test_stream_chat_cleans_up_temp_image_files_after_success(monkeypatch, tmp_path):
    import base64


    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    written_paths = []
    real_write = claude_code_cli._write_images_to_temp_files

    def spying_write(images, root):
        paths = real_write(images, root)
        written_paths.extend(paths)
        return paths

    monkeypatch.setattr(claude_code_cli, "_write_images_to_temp_files", spying_write)

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    data_url = f"data:image/png;base64,{base64.b64encode(b'fake png bytes').decode()}"
    [chunk async for chunk in stream_chat(message="what is this?", images=[data_url], root=str(tmp_path))]

    assert len(written_paths) == 1
    assert not written_paths[0].exists()  # cleaned up in the `finally` block after the turn completes


@pytest.mark.asyncio
async def test_stream_chat_cleans_up_temp_image_files_after_timeout(monkeypatch, tmp_path):
    import base64


    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    written_paths = []
    real_write = claude_code_cli._write_images_to_temp_files

    def spying_write(images, root):
        paths = real_write(images, root)
        written_paths.extend(paths)
        return paths

    monkeypatch.setattr(claude_code_cli, "_write_images_to_temp_files", spying_write)

    class _HangingStreamReader:
        async def readline(self):
            import asyncio as _asyncio
            await _asyncio.sleep(10)  # never resolves within the tiny timeout below
            return b""

        async def read(self):
            return b""

    class _HangingProc:
        stdin = _FakeStreamWriter()
        stdout = _HangingStreamReader()
        stderr = _HangingStreamReader()

        def kill(self):
            pass

        async def wait(self):
            return 1

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _HangingProc()

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    data_url = f"data:image/png;base64,{base64.b64encode(b'fake png bytes').decode()}"
    chunks = [chunk async for chunk in stream_chat(message="what is this?", images=[data_url], root=str(tmp_path), timeout=0.05)]

    assert any("timed out" in c for c in chunks)
    assert len(written_paths) == 1
    assert not written_paths[0].exists()  # cleaned up even on the timeout exit path


def test_translate_agent_event_failed_tool_result_carries_an_error_key():
    """Regression test (2026-10-01, user-reported live: an auto-approved
    PowerShell tool call under Claude Code (Pro/Max) rendered "Error:
    undefined" instead of the CLI's real failure message). The CLI's own
    stream-json wire format puts the message in `content` regardless of
    success/failure (there is no separate error field) -- the translation
    used to always key that content as "result", even when `is_error` was
    true, so a failed call's payload had no "error" key at all.
    chatPanel.js's tool-call-result renderer does `Error: ${data.error}`
    unconditionally on failure; with no "error" key, JS stringifies
    `undefined` directly, discarding the real message and showing the
    literal text "Error: undefined" instead."""
    line = json.dumps({
        "type": "user",
        "message": {
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "call-1",
                    "is_error": True,
                    "content": "Select-String: Cannot find path 'D:\\Project\\SEO\\.env.local' because it does not exist.",
                }
            ]
        },
    })
    events = _translate_agent_event(line)
    assert len(events) == 1
    kind, payload = events[0]
    assert kind == "tool_call_result"
    assert payload["ok"] is False
    assert payload["id"] == "call-1"
    assert "error" in payload
    assert "Cannot find path" in payload["error"]
    assert "result" not in payload  # must not ALSO carry a "result" key on failure


def test_translate_agent_event_failed_tool_result_with_empty_content_still_has_a_real_message():
    """Even when the CLI reports is_error with no content at all, the error
    key must carry something a user can read -- not an empty string that
    would itself render as "Error: " with nothing after it."""
    line = json.dumps({
        "type": "user",
        "message": {
            "content": [
                {"type": "tool_result", "tool_use_id": "call-2", "is_error": True, "content": ""}
            ]
        },
    })
    events = _translate_agent_event(line)
    _kind, payload = events[0]
    assert payload["ok"] is False
    assert payload["error"]  # truthy, non-empty


def test_translate_agent_event_successful_tool_result_still_keys_as_result():
    """The fix must not regress the success path -- a successful tool_result
    (is_error absent/false) keeps keying its content as "result", not
    "error", exactly as before."""
    line = json.dumps({
        "type": "user",
        "message": {
            "content": [
                {"type": "tool_result", "tool_use_id": "call-3", "content": "file written"}
            ]
        },
    })
    events = _translate_agent_event(line)
    _kind, payload = events[0]
    assert payload["ok"] is True
    assert payload["result"] == "file written"
    assert "error" not in payload


# ---------------------------------------------------------------------------
# T1-T4 - Negative tests for auth_logout() (Issue 3, commit d92427b)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_auth_logout_returns_not_installed_when_no_exe(monkeypatch):
    """T1: When `claude` is not on PATH, auth_logout must return ok=False with
    a human-readable 'not installed' message — not raise, not hang."""
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: None)
    result = await auth_logout()
    assert result["ok"] is False
    assert "not installed" in result["message"].lower()


@pytest.mark.asyncio
async def test_auth_logout_returns_failure_when_subprocess_returns_none(monkeypatch):
    """T2: _run_capture returns None on timeout or non-zero exit — auth_logout
    must map this to ok=False with a 'timed out' hint rather than treating
    None output as a success."""
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_run_capture(cmd, *, timeout):
        return None  # simulates timeout or non-zero exit

    monkeypatch.setattr(claude_code_cli, "_run_capture", fake_run_capture)
    result = await auth_logout()
    assert result["ok"] is False
    assert "timed out" in result["message"].lower()


@pytest.mark.asyncio
async def test_auth_logout_failure_on_nonzero_exit(monkeypatch):
    """T3: A `claude auth logout` process that exits non-zero is treated by
    _run_capture as a None return (same as T2). auth_logout must not treat
    that as success regardless of what stdout contained."""
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[b"Error: not logged in\n"], returncode=1)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)
    result = await auth_logout()
    assert result["ok"] is False


@pytest.mark.asyncio
async def test_auth_logout_returns_success_when_subprocess_succeeds(monkeypatch):
    """T4: Happy path — `claude auth logout` exits 0 with some output.
    auth_logout must return ok=True and a human-readable confirmation."""
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "/usr/bin/claude")

    async def fake_create_subprocess_exec(*cmd, **kwargs):
        return _FakeProc(stdout_lines=[b"Logged out successfully.\n"], returncode=0)

    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", fake_create_subprocess_exec)
    result = await auth_logout()
    assert result["ok"] is True
    assert result["message"]  # non-empty confirmation string


def test_agent_chat_writes_images_into_prompt_and_cleans_up(monkeypatch, tmp_path):
    """Agent runs accept images like plain chat: files land under <root>/.catalase/tmp-images,
    their paths are appended to the prompt, and they are deleted when the run ends."""
    import asyncio

    import claude_code_cli

    seen = {}

    async def fake_run(*, message, root, **kwargs):
        seen["message"] = message
        seen["files"] = sorted((tmp_path / ".catalase" / "tmp-images").glob("*"))
        yield ("agent_text", "ok")

    monkeypatch.setattr(claude_code_cli, "_stream_agent_chat_run", fake_run)

    async def run():
        return [e async for e in claude_code_cli.stream_agent_chat(
            message="look at this", root=str(tmp_path), images=["data:image/png;base64,aGVsbG8="])]

    events = asyncio.run(run())
    assert events == [("agent_text", "ok")]
    assert len(seen["files"]) == 1 and str(seen["files"][0]) in seen["message"]
    assert not seen["files"][0].exists()


# ---- one stream-json line larger than asyncio's 64 KiB default (RCA: UNKNOWN_ERROR on claude-code-cli) ----
# A tool_result that embeds a whole file is one line. These run a REAL child process, so the StreamReader limit
# is the one the production code asks for, not a fake that never overflows.

_BIG_LINE_CHILD = r"""
import json, sys
sys.stdin.read()
def out(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
out({"type": "assistant", "message": {"content": [{"type": "text", "text": "before"}]}})
out({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "x" * 200_000}]}})
out({"type": "assistant", "message": {"content": [{"type": "text", "text": "after"}]}})
"""


def _spawn_real_child(monkeypatch, seen: dict):
    import asyncio
    import sys

    real = asyncio.create_subprocess_exec

    async def spawn(*argv, **kwargs):
        seen["limit"] = kwargs.get("limit")
        return await real(
            sys.executable, "-c", _BIG_LINE_CHILD,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=kwargs.get("limit", 2 ** 16),
        )

    monkeypatch.setattr(claude_code_cli, "_claude_executable", lambda: "claude")
    monkeypatch.setattr(claude_code_cli.asyncio, "create_subprocess_exec", spawn)


@pytest.mark.asyncio
async def test_agent_run_reads_a_tool_result_line_over_64_kib(monkeypatch, tmp_path):
    seen: dict = {}
    _spawn_real_child(monkeypatch, seen)
    events = [e async for e in claude_code_cli.stream_agent_chat(message="read it", root=str(tmp_path), permission_mode="auto")]
    assert seen["limit"] == claude_code_cli._CLI_STREAM_LIMIT > 2 ** 16
    assert not [e for e in events if e[0] == "error"]
    results = [e[1] for e in events if e[0] == "tool_call_result"]
    assert len(results) == 1 and len(results[0]["result"]) == 200_000
    assert [e[1] for e in events if e[0] == "agent_text"] == ["before", "after"]


@pytest.mark.asyncio
async def test_agent_run_skips_a_line_over_the_limit_and_keeps_going(monkeypatch, tmp_path):
    seen: dict = {}
    _spawn_real_child(monkeypatch, seen)
    monkeypatch.setattr(claude_code_cli, "_CLI_STREAM_LIMIT", 2 ** 16)  # the old default: the 200 KB line cannot fit
    events = [e async for e in claude_code_cli.stream_agent_chat(message="read it", root=str(tmp_path), permission_mode="auto")]
    assert not [e for e in events if e[0] == "error"], "an over-long line must not end the turn"
    assert not [e for e in events if e[0] == "tool_call_result"]
    texts = [e[1] for e in events if e[0] == "agent_text"]
    assert texts[0] == "before" and "after" in texts
    assert any(claude_code_cli.LARGE_OUTPUT_SKIPPED_MESSAGE in t for t in texts), "the user is told something was skipped"


@pytest.mark.asyncio
async def test_plain_chat_reads_past_a_line_over_64_kib(monkeypatch, tmp_path):
    seen: dict = {}
    _spawn_real_child(monkeypatch, seen)
    monkeypatch.setattr(claude_code_cli.shutil, "which", lambda name: "claude")
    chunks = [c async for c in stream_chat(message="hi", root=str(tmp_path))]
    assert seen["limit"] == claude_code_cli._CLI_STREAM_LIMIT
    assert not any("error" in c.lower() for c in chunks)


@pytest.mark.asyncio
async def test_readline_returns_none_for_an_overlong_line_then_continues():
    import asyncio

    reader = asyncio.StreamReader(limit=1024)
    reader.feed_data(b"x" * 5000 + b"\n" + b"ok\n")
    reader.feed_eof()
    assert await claude_code_cli._readline(reader, 5) is None
    assert await claude_code_cli._readline(reader, 5) == b"ok\n"
    assert await claude_code_cli._readline(reader, 5) == b""


def test_a_stream_overflow_valueerror_is_not_reported_as_unknown_error():
    from errors import classify_exception

    for text in ("Separator is not found, and chunk exceed the limit", "Separator is found, but chunk is longer than limit"):
        err = classify_exception(ValueError(text), model="claude-code-cli:sonnet")
        assert err.code == "CLI_OUTPUT_TOO_LARGE" and err.hint
    assert classify_exception(ValueError("something else"), model="m").code == "UNKNOWN_ERROR"
