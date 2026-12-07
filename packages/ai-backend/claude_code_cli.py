"""Claude Code CLI provider — subscription-based access, no API key
(TODO.md Phase 1, "Claude Code CLI Provider").

Pro/Max subscribers authenticate to Anthropic's own `claude` CLI via its
OAuth login flow, not an API key — there is no API key issued to them at
all. Catalase does not (and will not) attempt to reimplement or impersonate
that OAuth flow itself: that was already evaluated and explicitly rejected
(see SESSION_HANDOFF.md) as a ToS-incompatible workaround for a policy
boundary, not a solvable research problem.

This module takes a different, ToS-compliant path: it shells out to the
user's own already-installed, already-logged-in `claude` CLI as a
subprocess. The CLI owns and manages its OAuth session entirely on its own
(same credential store as if the user ran it directly in a terminal) —
Catalase only pipes a prompt in and streams tokens back out. No credentials
of any kind pass through this module or are ever stored by Catalase.

Model string convention: "claude-code-cli" is a synthetic model id (not a
real litellm/Ollama model string) that main.py special-cases before
dispatch, the same way LOCAL_FALLBACK_MODEL is special-cased for Ollama.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import platform
import re
import shutil
import tempfile
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger("catalase.ai-backend")

# The CLI writes ONE JSON object per line, and a tool_result can carry a whole file or diff. asyncio's
# StreamReader refuses a line longer than its limit (64 KiB unless told otherwise) with
# ValueError("Separator is not found, and chunk exceed the limit"). That ValueError reached the user as
# "[UNKNOWN_ERROR] Something went wrong talking to 'claude-code-cli:sonnet'", on whichever turn first read a
# large file. 10 MiB covers large reads and diffs and still bounds the memory held for one line.
_CLI_STREAM_LIMIT = 10 * 1024 * 1024

LARGE_OUTPUT_SKIPPED_MESSAGE = (
    "[catalase] Part of the Claude Code CLI output was too large to read and was skipped. "
    "Ask for a smaller file or range if something looks missing."
)


async def _readline(stream, timeout: float) -> bytes | None:
    """The next line of a CLI stream: b"" at end of stream, None when the line was longer than the stream's
    limit. An over-long line is dropped, not fatal: the turn carries on with the lines after it (the tail of
    a line that was cut is not valid JSON, so the translators ignore it)."""
    try:
        return await asyncio.wait_for(stream.readline(), timeout=timeout)
    except (asyncio.LimitOverrunError, ValueError):
        return None


def _env_for_profile_home(home_override: str | None) -> dict[str, str] | None:
    """Build the subprocess env for a sandboxed CLI profile (v0.0.6-alpha).

    Returns None when no override is requested — the subprocess then inherits
    the real user HOME (pre-0.0.6 single-account behavior). Otherwise returns
    a full env dict with HOME / USERPROFILE / APPDATA / LOCALAPPDATA (Windows)
    or HOME / XDG_CONFIG_HOME / XDG_DATA_HOME (POSIX) pointed at the sandbox
    dir, so the CLI's os.homedir() / ~ expansion reads from the profile's
    own credential store instead of the real user HOME.
    """
    if not home_override:
        return None
    env = dict(os.environ)
    env["HOME"] = home_override
    if platform.system() == "Windows":
        env["USERPROFILE"] = home_override
        env["APPDATA"] = os.path.join(home_override, "AppData", "Roaming")
        env["LOCALAPPDATA"] = os.path.join(home_override, "AppData", "Local")
    else:
        env["XDG_CONFIG_HOME"] = os.path.join(home_override, ".config")
        env["XDG_DATA_HOME"] = os.path.join(home_override, ".local", "share")
    return env

MODEL_ID = "claude-code-cli"

CLI_NOT_FOUND_MESSAGE = (
    "[catalase] Claude Code CLI not found on PATH — install it "
    "(`npm install -g @anthropic-ai/claude-code`) or add a key via "
    "Settings -> API Keys instead."
)
CLI_NOT_LOGGED_IN_MESSAGE = (
    "[catalase] Claude Code CLI is installed but not signed in — "
    "run `claude` in a terminal to sign in with your Pro/Max account, "
    "or connect via Settings -> AI Behaviour -> Models."
)


@dataclass
class CliStatus:
    installed: bool
    version: str | None
    logged_in: bool
    subscription_type: str | None = None


def _claude_executable() -> str | None:
    return shutil.which("claude")


async def detect(*, timeout: float = 5.0) -> CliStatus:
    """Non-blocking check of whether `claude` is installed and signed in.
    Used by both the onboarding wizard and the Settings UI status row —
    a short timeout keeps a hung/misbehaving CLI from blocking the UI.

    Uses `claude auth status --json`, a real local auth-status subcommand
    (confirmed live: ~0.7s, no billed API call) rather than firing a
    minimal chat request to infer login state — an earlier version of this
    function did the latter (a real `-p "hi"` completion) purely as a
    login-status probe, which is both slow (~4s) and needlessly costs the
    user's own account real usage just to render a settings row. `auth
    status`'s JSON output also includes the account's subscription tier
    (e.g. "pro"/"max"), so this is authoritative confirmation the user is
    actually on a paid plan, not just logged in at all."""
    exe = _claude_executable()
    if not exe:
        return CliStatus(installed=False, version=None, logged_in=False)

    version = await _run_capture([exe, "--version"], timeout=timeout)
    if version is None:
        # `claude` resolved on PATH but wouldn't even answer --version —
        # treat as not usably installed rather than crash the caller.
        return CliStatus(installed=False, version=None, logged_in=False)

    auth_output = await _run_capture([exe, "auth", "status", "--json"], timeout=timeout)
    if auth_output is None:
        # A failure here doesn't distinguish "not logged in" from "network
        # down"; either way the honest answer is "can't confirm login,"
        # reported as logged_in=False so the UI prompts the user to
        # (re)connect rather than claiming false success.
        return CliStatus(installed=True, version=version.strip(), logged_in=False)

    try:
        auth_status = json.loads(auth_output)
    except json.JSONDecodeError:
        return CliStatus(installed=True, version=version.strip(), logged_in=False)

    logged_in = bool(auth_status.get("loggedIn"))
    subscription_type = auth_status.get("subscriptionType") if logged_in else None

    return CliStatus(
        installed=True,
        version=version.strip(),
        logged_in=logged_in,
        subscription_type=subscription_type,
    )


async def _run_capture(cmd: list[str], *, timeout: float) -> str | None:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except TimeoutError:
            proc.kill()
            await proc.wait()
            return None
        if proc.returncode != 0:
            return None
        return stdout.decode("utf-8", errors="replace")
    except (FileNotFoundError, OSError):
        return None


async def install(*, timeout: float = 300.0) -> AsyncIterator[dict]:
    """Runs `npm install -g @anthropic-ai/claude-code`, streaming raw
    stdout/stderr lines back as progress events. Node/npm are already a
    hard dependency of the Electron toolchain (apps/desktop), so this
    introduces no new dependency — only an optional global npm package the
    user opts into installing.
    """
    npm = shutil.which("npm")
    if not npm:
        yield {"status": "error", "error": "npm not found on PATH — Node.js is required to install the Claude Code CLI."}
        return

    try:
        proc = await asyncio.create_subprocess_exec(
            npm,
            "install",
            "-g",
            "@anthropic-ai/claude-code",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
    except OSError as exc:
        yield {"status": "error", "error": f"Failed to start npm: {exc}"}
        return

    assert proc.stdout is not None
    try:
        while True:
            line = await asyncio.wait_for(proc.stdout.readline(), timeout=timeout)
            if not line:
                break
            yield {"status": "progress", "line": line.decode("utf-8", errors="replace").rstrip()}
    except TimeoutError:
        proc.kill()
        await proc.wait()
        yield {"status": "error", "error": "npm install timed out."}
        return

    returncode = await proc.wait()
    if returncode == 0:
        yield {"status": "done"}
    else:
        yield {"status": "error", "error": f"npm install exited with code {returncode}."}


async def auth_logout(*, timeout: float = 10.0) -> dict:
    """Runs `claude auth logout` to sign the user out of the Claude CLI.
    Non-interactive — no TTY required. Returns a dict with 'ok' (bool) and
    'message' (str) for the UI to display."""
    exe = _claude_executable()
    if not exe:
        return {"ok": False, "message": "Claude Code CLI is not installed."}
    output = await _run_capture([exe, "auth", "logout"], timeout=timeout)
    if output is None:
        return {"ok": False, "message": "Sign-out failed or timed out. Try running `claude auth logout` in a terminal."}
    return {"ok": True, "message": "Signed out. Click Recheck to confirm."}


# Model ids accepted by the `claude` CLI's own --model flag. Distinct from
# the litellm-routed "anthropic/claude-*" ids used for direct-API-key
# access above -- the CLI takes its own bare aliases, not a provider-
# prefixed litellm model string. Also used to validate a caller-supplied
# id before it reaches the subprocess (an invalid --model value fails the
# whole CLI invocation, so bad input is worth catching before spawning it).
CLI_MODEL_ALIASES = ("sonnet", "opus", "haiku")
DEFAULT_CLI_MODEL_ALIAS = "sonnet"


_DATA_URL_PATTERN = re.compile(r"^data:image/(?P<ext>png|jpeg|jpg|gif|webp);base64,(?P<data>.+)$", re.DOTALL)


def _write_images_to_temp_files(images: list[str], root: str) -> list[Path]:
    """The `claude` CLI's non-interactive -p mode has no image-attachment
    flag (confirmed against `claude --help` -- --file only downloads a
    remote resource by id, nothing accepts local image bytes) but DOES read
    and understand an image when its file path is simply referenced by name
    in the prompt text: verified live by asking `claude -p "what color is
    the image at <path>?"` against a real generated PNG and getting the
    correct color back, using its own file-reading tool internally
    (num_turns: 2 in the CLI's own JSON output).

    Critical correction from an earlier version of this function: writing
    to the OS temp directory (tempfile.gettempdir()) does NOT work -- the
    CLI's own sandboxing rejects it outright ("suspicious Windows path
    pattern that requires manual approval", then "may only examine file
    types in the allowed working directories for this session"), confirmed
    live against the real CLI. The CLI only allows reads inside `cwd` (the
    directory it's launched from, which stream_chat now sets to `root` via
    the subprocess's `cwd=` kwarg, matching stream_agent_chat's existing
    pattern below). So images must be written inside `root` itself, in a
    dedicated subfolder cleaned up after the turn -- not anywhere in
    the OS temp tree, regardless of how that path is spelled."""
    paths: list[Path] = []
    tmp_dir = Path(root) / ".catalase" / "tmp-images"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for i, data_url in enumerate(images):
        match = _DATA_URL_PATTERN.match(data_url)
        if not match:
            continue  # not a recognized image data: URL -- skip rather than crash the whole turn over one bad attachment
        ext = match.group("ext")
        raw = base64.b64decode(match.group("data"))
        path = tmp_dir / f"{next(tempfile._get_candidate_names())}.{ext}"
        path.write_bytes(raw)
        paths.append(path)
    return paths


IMAGES_NEED_WORKSPACE_MESSAGE = (
    "[catalase] Open a folder to send images to Claude Code CLI — it can "
    "only read files inside its allowed working directory, so an image "
    "attachment needs a real workspace to write into."
)


async def stream_chat(
    *, message: str, model: str | None = None, images: list[str] | None = None, root: str | None = None,
    timeout: float = 120.0, cli_profile_home: str | None = None,
) -> AsyncIterator[str]:
    """Stream a completion from the installed `claude` CLI's non-interactive
    print mode, translating its stream-json output into plain text deltas —
    the same delta-chunk shape ollama_client.stream_chat and
    litellm_adapter.stream_completion already produce, so main.py's
    _handle_chat/_emit_token needs no special-casing beyond dispatch.

    Auth lives entirely in the CLI's own credential store — this function
    never reads, stores, or forwards any credential.

    model: one of CLI_MODEL_ALIASES ("sonnet"/"opus"/"haiku"), passed to the
    CLI's own --model flag. Reported live: "where is the option to switch
    between models" for coding-plan/CLI providers -- previously the CLI
    always ran with whatever its own default happened to be, with no way
    to ask for a specific one from Catalase.

    images: optional list of data: URLs (same shape the renderer's
    attach-image feature already produces for the litellm/API-key path,
    see litellm_adapter.py's _build_user_content) -- written to a real file
    inside `root` and referenced by path in the prompt (see
    _write_images_to_temp_files's docstring for why it must be inside
    `root` specifically, not the OS temp directory). Requires `root` to be
    set; the caller (main.py) already rejects an image-carrying request
    with no workspace open before reaching here for every other model
    path, so this mirrors that rather than silently ignoring the images.

    root: workspace directory, also passed as the subprocess's `cwd` (same
    pattern stream_agent_chat already uses) -- without this, the CLI ran
    from wherever the Python process happened to start, which is neither
    guaranteed nor meaningful for a request scoped to the user's project."""
    # Checked before looking for the CLI: it needs no CLI, and the answer
    # must not depend on whether `claude` happens to be installed.
    if images and not root:
        yield IMAGES_NEED_WORKSPACE_MESSAGE
        return

    exe = _claude_executable()
    if not exe:
        yield CLI_NOT_FOUND_MESSAGE
        return

    cli_model = model if model in CLI_MODEL_ALIASES else DEFAULT_CLI_MODEL_ALIAS

    image_paths = _write_images_to_temp_files(images, root) if images else []
    if image_paths:
        file_list = "\n".join(str(p) for p in image_paths)
        message = f"{message}\n\n(Attached image file(s) -- read and consider them as part of this request:\n{file_list})"

    argv = [
        exe,
        "-p",
        # The prompt is piped via stdin rather than passed as a positional
        # argv element -- verified live that argv-based invocation
        # silently corrupts a multi-line prompt containing a Windows file
        # path (the npm-installed `claude` resolves to claude.CMD, and
        # Windows batch-file argument re-quoting mangles a message like
        # this one before the real CLI ever sees it: the model reported
        # "no image was attached" even though the path was right there in
        # the string, and --output-format/--verbose were silently dropped
        # too -- CMD's re-quoting broke the whole argv, not just the image
        # reference). Piping via stdin sidesteps CMD's argv handling
        # entirely and was confirmed live to correctly deliver a
        # multi-line prompt with a Windows path, including recovering via
        # its own Glob tool when Read's first path guess needed a
        # forward/back-slash correction -- real, working, self-correcting
        # behavior.
        "--model",
        cli_model,
        "--output-format",
        "stream-json",
        # --verbose is mandatory alongside --print --output-format
        # stream-json in current CLI versions (confirmed live: omitting
        # it fails fast with "requires --verbose" instead of streaming)
        # — it does not add extra chat content, only enables the
        # streaming event format itself; _extract_delta still only
        # forwards assistant text deltas, so no extra noise reaches the
        # chat panel.
        "--verbose",
    ]
    if image_paths:
        # Reading the image file(s) this function just wrote would
        # otherwise sit behind the CLI's normal per-tool-use approval
        # prompt -- which -p (non-interactive) mode has no way to answer,
        # so the turn would stall or the model gives up and says it needs
        # permission (confirmed live). These are ephemeral files Catalase
        # itself created a moment ago specifically for this one request,
        # not an arbitrary path the user asked the model to go read, so
        # auto-approving only the read-only Read tool for this turn is a
        # narrow, low-risk exception -- not the same as the broader
        # Auto/Edit-Automatically permission modes stream_agent_chat
        # exposes for full agent sessions (that stay opt-in and unrelated
        # to this plain-chat path).
        argv += ["--permission-mode", "acceptEdits", "--allowedTools", "Read"]

    try:
        try:
            env_override = _env_for_profile_home(cli_profile_home)
            proc = await asyncio.create_subprocess_exec(
                *argv,
                limit=_CLI_STREAM_LIMIT,
                cwd=root,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env_override,  # None = inherit parent (legacy default)
            )
        except OSError:
            yield CLI_NOT_FOUND_MESSAGE
            return

        assert proc.stdin is not None
        proc.stdin.write(message.encode("utf-8"))
        await proc.stdin.drain()
        proc.stdin.close()

        assert proc.stdout is not None
        saw_any_output = False
        skipped = 0
        try:
            while True:
                line = await _readline(proc.stdout, timeout)
                if line is None:
                    skipped += 1
                    continue
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                delta = _extract_delta(text)
                if delta:
                    saw_any_output = True
                    yield delta
        except TimeoutError:
            proc.kill()
            await proc.wait()
            yield "[catalase] Claude Code CLI timed out."
            return
        if skipped:
            logger.warning("claude-code-cli: skipped %d output line(s) over %d bytes", skipped, _CLI_STREAM_LIMIT)
            yield "\n\n" + LARGE_OUTPUT_SKIPPED_MESSAGE

        returncode = await proc.wait()
        if returncode != 0 and not saw_any_output:
            stderr = await proc.stderr.read() if proc.stderr else b""
            stderr_text = stderr.decode("utf-8", errors="replace").strip()
            if "not logged in" in stderr_text.lower() or "authentication" in stderr_text.lower():
                yield CLI_NOT_LOGGED_IN_MESSAGE
            else:
                yield f"[catalase] Claude Code CLI error: {stderr_text or f'exit code {returncode}'}"
    finally:
        # Temp image files exist only to give the CLI a real path to read --
        # nothing downstream needs them after this one turn, on any exit
        # path (success, timeout, CLI-not-found, or a genuine CLI error).
        for path in image_paths:
            path.unlink(missing_ok=True)


def _extract_delta(line: str) -> str:
    """Claude Code's --output-format stream-json emits one JSON object per
    line. Only assistant-message text-delta events carry user-visible
    content; tool-use/system/result events are relevant to a full agentic
    session but not to Catalase's plain-chat path, so they're ignored here
    rather than surfaced as garbled non-text chunks."""
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return ""
    if not isinstance(event, dict):
        return ""

    event_type = event.get("type")
    if event_type == "assistant":
        message = event.get("message") or {}
        content = message.get("content") or []
        parts = [block.get("text", "") for block in content if isinstance(block, dict) and block.get("type") == "text"]
        return "".join(parts)
    if event_type == "content_block_delta":
        delta = event.get("delta") or {}
        return delta.get("text", "")
    return ""


# --- Agent mode -------------------------------------------------------
#
# The `claude` CLI is itself a full agent with native Read/Write/Edit/Bash
# tools. Catalase's own tool-calling loop (litellm + TOOL_DEFINITIONS)
# cannot drive it: "claude-code-cli" is a synthetic model id, so passing it
# to litellm fails with "LLM Provider NOT provided" and surfaced to users
# as a bare UNKNOWN_ERROR with no way forward.
#
# So rather than forcing Catalase's protocol onto the CLI, agent mode lets
# the CLI do the agentic work and translates its stream-json tool events
# into the same {type:"tool_call_proposed"|"tool_call_result"} shape the
# chat panel already renders. The trade-off is honest and worth stating:
# per-call Accept/Reject is NOT possible here, because the CLI decides and
# executes internally rather than pausing for an external approver. What
# Catalase controls instead is the up-front permission grant, mapped from
# the user's chosen mode — which is a coarser gate, so the UI must not
# imply an approval prompt is coming.

# Catalase permission mode -> (claude --permission-mode, --allowedTools).
# 'manual' deliberately grants read-only tools: Catalase cannot offer a
# real per-write approval prompt through this adapter, and silently
# writing files while the UI says "every action needs approval" would be
# worse than declining to write at all.
_PERMISSION_MODE_MAP = {
    "manual": ("default", "Read,Grep,Glob"),
    "plan": ("plan", "Read,Grep,Glob"),
    "auto": ("acceptEdits", "Read,Grep,Glob,Write,Edit"),
    "edit_automatically": ("acceptEdits", "Read,Grep,Glob,Write,Edit,Bash"),
}

MANUAL_MODE_UNSUPPORTED_MESSAGE = (
    "Claude Code (Pro/Max) runs as its own agent, so Catalase cannot pause it "
    "for per-action approval. In Manual mode it is limited to reading files. "
    "Switch to Auto to let it edit files, or pick a different model to get "
    "per-action Accept/Reject."
)


async def stream_agent_chat(*, message: str, root: str, permission_mode: str = "manual", model: str | None = None, timeout: float = 300.0, cli_profile_home: str | None = None, images: list[str] | None = None):
    """Agent run with optional image attachments. The images are written inside
    `root` and referenced by path in the prompt, exactly as stream_chat does (the
    CLI reads them with its own Read tool, which every permission mode already
    allows), and deleted when the run ends on any path."""
    image_paths = _write_images_to_temp_files(images, root) if images else []
    if image_paths:
        file_list = "\n".join(str(p) for p in image_paths)
        message = f"{message}\n\n(Attached image file(s) -- read and consider them as part of this request:\n{file_list})"
    try:
        async for event in _stream_agent_chat_run(
            message=message, root=root, permission_mode=permission_mode, model=model, timeout=timeout, cli_profile_home=cli_profile_home,
        ):
            yield event
    finally:
        for path in image_paths:
            path.unlink(missing_ok=True)


async def _stream_agent_chat_run(*, message: str, root: str, permission_mode: str = "manual", model: str | None = None, timeout: float = 300.0, cli_profile_home: str | None = None):
    """Runs the `claude` CLI as an agent inside `root`, yielding Catalase
    protocol events: ("tool_call_proposed", payload), ("tool_call_result",
    payload), ("agent_text", text), or ("error", payload).

    Auth stays entirely inside the CLI's own credential store; nothing
    passes through here.
    """
    exe = _claude_executable()
    if not exe:
        yield ("error", {"code": "CLI_NOT_FOUND", "message": CLI_NOT_FOUND_MESSAGE, "hint": "Install it, then re-check in Settings."})
        return

    cli_mode, allowed_tools = _PERMISSION_MODE_MAP.get(permission_mode, _PERMISSION_MODE_MAP["manual"])
    cli_model = model if model in CLI_MODEL_ALIASES else DEFAULT_CLI_MODEL_ALIAS
    if permission_mode in ("manual", "plan"):
        # Said once, up front, so the user is never left waiting for an
        # approval prompt that this adapter structurally cannot show.
        yield ("agent_text", MANUAL_MODE_UNSUPPORTED_MESSAGE + "\n\n")

    try:
        env_override = _env_for_profile_home(cli_profile_home)
        proc = await asyncio.create_subprocess_exec(
            exe, "-p",
            # The prompt goes in via stdin, NOT as an argv element -- the same
            # fix stream_chat above already carries, and for the same reason:
            # the npm-installed `claude` is a .CMD shim on Windows, and batch
            # argument re-quoting corrupts any multi-line prompt before the
            # real CLI sees it. Observed live: a one-line agent request
            # succeeded while a multi-line spec silently produced nothing at
            # all -- no output, no error, the turn just never progressed.
            "--model", cli_model,
            "--output-format", "stream-json",
            "--verbose",
            "--permission-mode", cli_mode,
            "--allowedTools", allowed_tools,
            limit=_CLI_STREAM_LIMIT,
            cwd=root,
            env=env_override,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError:
        yield ("error", {"code": "CLI_NOT_FOUND", "message": CLI_NOT_FOUND_MESSAGE, "hint": "Install it, then re-check in Settings."})
        return

    assert proc.stdin is not None
    proc.stdin.write(message.encode("utf-8"))
    await proc.stdin.drain()
    proc.stdin.close()

    assert proc.stdout is not None
    saw_output = False
    skipped = 0
    try:
        while True:
            line = await _readline(proc.stdout, timeout)
            if line is None:
                skipped += 1
                continue
            if not line:
                break
            text = line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            for event in _translate_agent_event(text):
                saw_output = True
                yield event
    except (TimeoutError, asyncio.TimeoutError):
        proc.kill()
        await proc.wait()
        yield ("error", {"code": "CLI_TIMEOUT", "message": f"Claude Code CLI timed out after {timeout:.0f}s.", "hint": "Try a narrower request."})
        return
    if skipped:
        logger.warning("claude-code-cli: skipped %d output line(s) over %d bytes", skipped, _CLI_STREAM_LIMIT)
        yield ("agent_text", "\n\n" + LARGE_OUTPUT_SKIPPED_MESSAGE + "\n")

    returncode = await proc.wait()
    if returncode != 0 and not saw_output:
        stderr = await proc.stderr.read() if proc.stderr else b""
        detail = stderr.decode("utf-8", errors="replace").strip()
        if "not logged in" in detail.lower() or "authentication" in detail.lower():
            yield ("error", {"code": "CLI_NOT_LOGGED_IN", "message": CLI_NOT_LOGGED_IN_MESSAGE, "hint": "Run `claude` in a terminal to sign in."})
        else:
            yield ("error", {"code": "CLI_ERROR", "message": f"Claude Code CLI failed: {detail or f'exit code {returncode}'}", "hint": "Check that `claude` runs in a terminal."})


def _translate_agent_event(line: str) -> list[tuple[str, object]]:
    """Maps one CLI stream-json line to Catalase protocol events.

    The CLI reports a tool call and its result as two separate events, so
    each tool_use becomes a tool_call_proposed already marked executed —
    there is no approval gate to represent, and pretending otherwise would
    show an Accept button that does nothing.
    """
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return []
    if not isinstance(event, dict):
        return []

    events: list[tuple[str, object]] = []
    event_type = event.get("type")

    if event_type == "assistant":
        for block in (event.get("message") or {}).get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and block.get("text"):
                events.append(("agent_text", block["text"]))
            elif block.get("type") == "tool_use":
                events.append(("tool_call_proposed", {
                    "id": block.get("id", ""),
                    "name": block.get("name", "unknown"),
                    "arguments": block.get("input") or {},
                    "risk": "low",
                    # Already executed by the CLI itself — the UI must not
                    # render Accept/Reject for something already done.
                    "auto_approved": True,
                    "diff_preview": None,
                }))

    elif event_type == "user":
        for block in (event.get("message") or {}).get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                content = block.get("content")
                if isinstance(content, list):
                    content = " ".join(c.get("text", "") for c in content if isinstance(c, dict))
                is_error = block.get("is_error", False)
                # The CLI's own wire format puts the message in `content`
                # whether the call succeeded or failed -- there is no
                # separate error field to read. This used to always key it
                # as "result", even when is_error was true, so a failed call
                # carried no "error" key at all. chatPanel.js's result
                # renderer unconditionally does `Error: ${data.error}` for a
                # failed result -- with no "error" key, template-literal
                # interpolation of `undefined` produced the literal text
                # "Error: undefined" on screen, discarding whatever real
                # failure message the CLI actually reported (confirmed live:
                # auto-approved PowerShell calls against .env.local showing
                # exactly this). Key it as "error" on failure, "result" on
                # success, matching every other tool_call_result producer in
                # this codebase (see agent_tools.py's {"ok": False, "error":
                # ...} shape).
                result_payload = {
                    "id": block.get("tool_use_id", ""),
                    "ok": not is_error,
                }
                if is_error:
                    result_payload["error"] = str(content or "Tool call failed with no further detail from the CLI.")
                else:
                    result_payload["result"] = str(content or "")
                events.append(("tool_call_result", result_payload))

    return events
