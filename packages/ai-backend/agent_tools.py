"""Agent tool-calling foundation (spec Phase 4: Agent Interaction Model /
Permission Modes). Defines the tools an AI agent can propose (never
execute directly — see main.py's Manual-mode gating) and the actual
execution logic, kept deliberately small and workspace-scoped: read a
file, write a file, run a shell command. No arbitrary code execution
beyond a single shell command string, and every tool call is confined to
the workspace root passed in — a path outside the workspace is refused.
"""
from __future__ import annotations

import asyncio
import re
import shlex
import subprocess
from pathlib import Path

TOOL_DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read the contents of a text file in the workspace.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "description": "Path relative to the workspace root."}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Write (create or overwrite) a text file in the workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Path relative to the workspace root."},
                    "content": {"type": "string", "description": "The full new content of the file."},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_shell_command",
            "description": (
                "Run a shell command in the workspace root. Use for builds, tests, installs, etc. "
                "Also the tool for git operations (status, diff, add, commit, branch, log, push) when the "
                "user asks in plain language to commit, create a branch, or summarize changes -- there is no "
                "separate git-specific tool. Before committing: run 'git status' and 'git diff --staged' (or "
                "'git diff' if nothing is staged yet) first so the commit message actually describes what "
                "changed, rather than a generic message. Never run a destructive git command "
                "(push --force, reset --hard, clean -f) without the user having explicitly asked for that exact action."
            ),
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string", "description": "The shell command to run."}},
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_directory",
            "description": (
                "List files and subdirectories at a path in the workspace (non-recursive). "
                "Use this FIRST to discover what actually exists before reading or writing a "
                "file whose exact name/path you're not certain of."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path relative to the workspace root. Omit or use '.' for the workspace root itself.",
                    }
                },
                "required": [],
            },
        },
    },
]

# The real, callable tool names — derived from TOOL_DEFINITIONS rather than
# hand-duplicated, so this can never silently drift out of sync with what's
# actually offered to the model.
KNOWN_TOOL_NAMES = {t["function"]["name"] for t in TOOL_DEFINITIONS}


def is_known_tool(name: str) -> bool:
    """Small local models observably invent plausible-sounding tool names
    instead of using the ones they were actually given (seen live:
    qwen2.5-coder:1.5b called 'create_calculator_html' when only
    read_file/write_file/run_shell_command exist). Without this check that
    hallucination reached the user as a real approval prompt — 'waiting for
    your approval — create_calculator_html' — and only failed with 'Unknown
    tool' *after* they clicked Accept, which is confusing and wastes the
    approval step for something that could never have succeeded. Checking
    here lets the caller short-circuit before ever proposing it."""
    return name in KNOWN_TOOL_NAMES


# High-risk shell command prefixes/patterns worth flagging distinctly from
# a routine build/test command. No longer the only gate (see
# SAFE_SHELL_COMMANDS below) -- kept so these stay "high" even if a future
# allowlist entry would otherwise match them.
HIGH_RISK_SHELL_PATTERNS = ("rm -rf", "git push --force", "git push -f", "del /f", "format ", "rd /s")

# Auto mode runs a "low" shell command with no approval, and a prompt
# injection in a file the agent reads (README, issue text, a dependency's
# docs) can steer what command it proposes. A denylist of destructive
# substrings can't keep up with every spelling (rm -r -f, Remove-Item
# -Recurse, curl ... | sh, powershell -enc ...), so a shell command is
# "low" only when every piece of it matches this allowlist of read-only
# inspection and routine build/test/lint invocations; anything else asks.
#
# Each entry is a token prefix: the command's leading tokens must equal it.
# Build/test entries still execute project code (a test file, a package.json
# script) -- accepted: that is what Auto mode is for, and those files are
# visible edits the user can review, unlike an opaque one-liner.
SAFE_SHELL_COMMANDS: tuple[tuple[str, ...], ...] = (
    # read-only inspection
    ("ls",), ("dir",), ("pwd",), ("cat",), ("type",), ("head",), ("tail",), ("wc",),
    ("grep",), ("rg",), ("find",), ("tree",), ("echo",), ("which",), ("where",),
    ("sort",), ("uniq",), ("get-childitem",), ("get-content",), ("select-string",),
    ("git", "status"), ("git", "diff"), ("git", "log"), ("git", "show"), ("git", "blame"),
    ("git", "rev-parse"), ("git", "ls-files"), ("git", "stash", "list"),
    # version probes
    ("python", "--version"), ("python3", "--version"), ("py", "--version"),
    ("node", "--version"), ("npm", "--version"), ("node", "--check"),
    # tests
    ("pytest",), ("python", "-m", "pytest"), ("python3", "-m", "pytest"), ("py", "-m", "pytest"),
    ("python", "-m", "unittest"), ("python3", "-m", "unittest"),
    ("npm", "test"), ("npm", "run", "test"), ("yarn", "test"), ("pnpm", "test"),
    ("npx", "vitest"), ("npx", "jest"), ("cargo", "test"), ("go", "test"), ("dotnet", "test"),
    ("mvn", "test"), ("gradle", "test"), ("./gradlew", "test"), ("make", "test"),
    # builds and type checks
    ("npm", "run", "build"), ("yarn", "build"), ("pnpm", "build"), ("npx", "tsc"), ("tsc",),
    ("npm", "run", "typecheck"), ("cargo", "build"), ("cargo", "check"), ("go", "build"),
    ("go", "vet"), ("dotnet", "build"), ("mvn", "compile"), ("gradle", "build"), ("./gradlew", "build"),
    # linters / format checks (report-only flags)
    ("npm", "run", "lint"), ("yarn", "lint"), ("pnpm", "lint"), ("npx", "eslint"), ("eslint",),
    ("npx", "prettier", "--check"), ("ruff", "check"), ("ruff", "format", "--check"), ("mypy",),
    ("flake8",), ("black", "--check"), ("cargo", "clippy"), ("cargo", "fmt", "--check"),
)

# Arguments that turn an otherwise read-only allowlisted command into one
# that writes files or runs another program (find -exec, rg --pre, sort -o,
# git diff --output/--ext-diff, eslint/ruff --fix, ...).
UNSAFE_SHELL_ARG_PREFIXES = (
    "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fls",
    "--pre", "--output", "--ext-diff", "--textconv", "--exec", "--upload-pack",
    "--fix", "--write", "-o",
)

# Shell syntax the allowlist can't reason about: command substitution,
# redirection, backgrounding/`&` chaining, and newlines. Pipes and && / || / ;
# are handled by splitting and checking each piece.
_UNSAFE_SHELL_SYNTAX = re.compile(r"`|\$\(|\$\{|[<>]|[\r\n]|(?<!&)&(?!&)")
_SHELL_SEGMENT_SPLIT = re.compile(r"&&|\|\||;|\|")

# Paths that carry outsized blast radius if overwritten unattended — secrets,
# lockfiles that gate CI, and git internals. Auto mode requires explicit
# approval for a write_file touching any of these, regardless of content
# size; Manual mode always requires approval anyway, so this only changes
# Auto mode's behavior.
HIGH_RISK_WRITE_PATH_PATTERNS = (".env", ".git/", "package-lock.json", "id_rsa", ".pem", ".key")

# A single-file write above this size stops being "one small edit" and
# starts looking like a generated/overwritten file worth a second look in
# Auto mode — matches the TODO.md wording "single-file, non-destructive"
# for what Auto is allowed to silently approve.
LARGE_WRITE_CHAR_THRESHOLD = 20_000


def _is_safe_shell_segment(segment: str) -> bool:
    try:
        tokens = shlex.split(segment, posix=True)
    except ValueError:
        return False
    if not tokens:
        return False
    head = tokens[0].lower()
    for suffix in (".exe", ".cmd", ".bat"):
        head = head.removesuffix(suffix)
    tokens = [head, *tokens[1:]]
    if not any(tuple(tokens[: len(prefix)]) == prefix for prefix in SAFE_SHELL_COMMANDS):
        return False
    if any(arg.lower().startswith(UNSAFE_SHELL_ARG_PREFIXES) for arg in tokens[1:]):
        return False
    # shlex (posix mode) eats backslashes, so `..\..\.ssh` reaches the token
    # list as `.....ssh` and looks harmless. On Windows the shell gets the
    # original text, so check the raw words too.
    raw_args = segment.split()[1:]
    return not any(_reaches_outside_workspace(arg) for arg in (*tokens[1:], *raw_args))


# The shell runs in the workspace root, so relative paths stay inside it.
# Anything that can point elsewhere -- an absolute path (/etc, C:\, \\server),
# a home-relative one (~), a parent-directory hop (..), or an environment
# variable ($HOME, %USERPROFILE%) -- makes even a read-only command ask:
# read_file is confined to the workspace, and `cat ~/.ssh/id_rsa` would
# otherwise hand the same files to the model without approval.
_OUTSIDE_WORKSPACE_ARG = re.compile(r"^(?:[\\/~]|[A-Za-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|\$[A-Za-z_{]|%[A-Za-z_]+%")


def _reaches_outside_workspace(arg: str) -> bool:
    # Also check the value of --flag=value style arguments.
    candidates = [arg]
    if arg.startswith("-"):
        # --flag=value, and PowerShell's -Flag:value
        candidates.extend(part for part in re.split(r"[=:]", arg, maxsplit=1)[1:])
    # Backslash is a path separator on Windows; quotes and parentheses may
    # wrap a raw word. Converting every backslash also flags a regex such as
    # `grep \d+ file`, which then asks first: an over-block, never a miss.
    candidates = [c.replace("\\", "/").strip("\"'()") for c in candidates]
    return any(_OUTSIDE_WORKSPACE_ARG.search(candidate) for candidate in candidates)


def classify_shell_risk(command: str) -> str:
    lowered = command.lower()
    if any(pattern in lowered for pattern in HIGH_RISK_SHELL_PATTERNS):
        return "high"
    # "2>&1" is ubiquitous in build/test invocations and only merges streams.
    stripped = command.replace("2>&1", "")
    if not stripped.strip() or _UNSAFE_SHELL_SYNTAX.search(stripped):
        return "high"
    segments = _SHELL_SEGMENT_SPLIT.split(stripped)
    if all(_is_safe_shell_segment(segment) for segment in segments):
        return "low"
    return "high"


def classify_write_risk(path: str, content: str) -> str:
    lowered = path.lower().replace("\\", "/")
    if any(pattern in lowered for pattern in HIGH_RISK_WRITE_PATH_PATTERNS):
        return "high"
    if len(content) > LARGE_WRITE_CHAR_THRESHOLD:
        return "high"
    return "low"


def classify_tool_call_risk(name: str, arguments: dict) -> str:
    """Single entry point for Auto mode's approve/interrupt decision and for
    the risk badge shown in every permission mode's UI — read_file is
    always low risk (no mutation), write_file and run_shell_command each
    have their own heuristics above."""
    if name == "run_shell_command":
        return classify_shell_risk(arguments.get("command", ""))
    if name == "write_file":
        return classify_write_risk(arguments.get("path", ""), arguments.get("content", ""))
    if name.startswith("mcp__"):
        # An MCP tool is arbitrary third-party code Catalase has no
        # visibility into (could delete data, call a paid API, post to a
        # public service, ...). Unlike the built-ins above, there's no way
        # to inspect its arguments and say "this specific call is safe" --
        # defaulting to high risk means Auto mode still gates it for
        # explicit approval, same as a destructive shell command, rather
        # than silently auto-running an unknown external tool.
        return "high"
    return "low"


def _resolve_within_workspace(workspace_root: str, relative_path: str) -> Path:
    """Resolves a tool-provided path against the workspace root and refuses
    anything that escapes it (../.. traversal, absolute paths elsewhere) —
    a tool call is scoped to the workspace by construction, not by trusting
    the model to behave."""
    root = Path(workspace_root).resolve()
    candidate = (root / relative_path).resolve()
    if root not in candidate.parents and candidate != root:
        raise PermissionError(f"'{relative_path}' resolves outside the workspace root — refused.")
    return candidate


# Public alias: main.py needs this same workspace-scoping check to build a
# diff preview at proposal time (before the call is approved/executed), and
# must use the identical traversal rule execute_tool_call itself enforces —
# a second, slightly-different implementation would be a real path where
# the preview and the actual write could disagree about what's in-bounds.
resolve_within_workspace = _resolve_within_workspace


async def execute_tool_call(*, name: str, arguments: dict, workspace_root: str) -> dict:
    """Actually performs a tool call — only ever invoked AFTER a permission
    mode has approved it (main.py's _handle_agent_chat), never directly
    from the model's proposal. Returns {"ok": bool, "result"|"error": str}."""
    try:
        if name.startswith("mcp__"):
            # MCP tool support (Claude Code VS Code extension parity gap):
            # any tool a connected MCP server offers is namespaced
            # "mcp__<server>__<tool>" (mcp_client.py's list_tools) and
            # routed here rather than to one of the built-ins below.
            # Import kept local: agent_tools.py has no other dependency on
            # mcp_client.py, and importing at module load time would pull
            # in the `mcp` package for every agent call even when no MCP
            # server is configured for a given workspace.
            from mcp_client import get_mcp_manager

            manager = get_mcp_manager(workspace_root)
            return await manager.call_tool(name, arguments)

        if name == "read_file":
            path = _resolve_within_workspace(workspace_root, arguments["path"])
            if not path.exists():
                return {"ok": False, "error": f"File not found: {arguments['path']}"}
            return {"ok": True, "result": path.read_text(encoding="utf-8", errors="replace")}

        if name == "write_file":
            path = _resolve_within_workspace(workspace_root, arguments["path"])
            # Captures enough to reverse this exact write with a single
            # action (spec UX-06: "every agent action can be undone with a
            # single action, no manual git rebase required") — pre-write
            # state, not a diff, since a diff still needs the pre-state to
            # apply. `existed: False` distinguishing "restore old content"
            # from "delete the file" (a write that CREATED a new file is
            # undone by removing it, not by writing empty content).
            previous_content = path.read_text(encoding="utf-8", errors="replace") if path.exists() else None
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(arguments["content"], encoding="utf-8")
            return {
                "ok": True,
                "result": f"Wrote {len(arguments['content'])} chars to {arguments['path']}",
                "undo": {"type": "write_file", "path": arguments["path"], "previous_content": previous_content, "existed": previous_content is not None},
            }

        if name == "list_directory":
            # Reported live: "the tool is not able to read the files in the
            # folder open — I have to guide each file path when explaining
            # the request." Root cause was structural, not a bug in
            # read_file itself -- there was no tool that let the model
            # discover what's in the workspace at all, only one that reads
            # a file whose exact path it already knows. Non-recursive and
            # capped, same reasoning as run_shell_command's output cap: a
            # full recursive tree of a large repo would blow the context
            # window on a single tool result.
            rel_path = arguments.get("path") or "."
            dir_path = _resolve_within_workspace(workspace_root, rel_path)
            if not dir_path.exists():
                return {"ok": False, "error": f"Directory not found: {rel_path}"}
            if not dir_path.is_dir():
                return {"ok": False, "error": f"Not a directory: {rel_path}"}
            entries = sorted(dir_path.iterdir(), key=lambda p: (p.is_file(), p.name.lower()))
            MAX_ENTRIES = 500
            lines = [f"{'file' if e.is_file() else 'dir '}  {e.name}" for e in entries[:MAX_ENTRIES]]
            if len(entries) > MAX_ENTRIES:
                lines.append(f"... and {len(entries) - MAX_ENTRIES} more entries (truncated)")
            return {"ok": True, "result": "\n".join(lines) if lines else "(empty directory)"}

        if name == "run_shell_command":
            command = arguments["command"]
            proc = await asyncio.create_subprocess_shell(
                command,
                cwd=workspace_root,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            try:
                stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=60.0)
            except TimeoutError:
                proc.kill()
                return {"ok": False, "error": f"Command timed out after 60s: {command}"}
            output = stdout.decode("utf-8", errors="replace")[:8000]  # cap output size, same reasoning as diff truncation elsewhere
            if proc.returncode != 0:
                return {"ok": False, "error": f"Command exited {proc.returncode}:\n{output}"}
            return {"ok": True, "result": output or "(no output)"}

        return {"ok": False, "error": f"Unknown tool: {name}"}
    except PermissionError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:  # a tool execution failure must never crash the WS handler
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


async def undo_tool_call(*, undo_info: dict, workspace_root: str) -> dict:
    """Reverses a single completed write_file call using the `undo` payload
    execute_tool_call returned for it (spec UX-06). Scoped to write_file
    only — run_shell_command's effects (a build, a package install,
    whatever the command actually did) aren't generically reversible, and
    read_file has no effect to undo in the first place."""
    if undo_info.get("type") != "write_file":
        return {"ok": False, "error": f"Undo not supported for this action type: {undo_info.get('type')}"}
    try:
        path = _resolve_within_workspace(workspace_root, undo_info["path"])
        if undo_info["existed"]:
            path.write_text(undo_info["previous_content"], encoding="utf-8")
            return {"ok": True, "result": f"Restored previous content of {undo_info['path']}"}
        if path.exists():
            path.unlink()
        return {"ok": True, "result": f"Removed {undo_info['path']} (it did not exist before this action)"}
    except PermissionError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:  # an undo failure must never crash the WS handler, same reasoning as execute_tool_call
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


def _shlex_split_for_display(command: str) -> list[str]:
    """Not used for execution (the real command runs via the shell as a
    single string, matching how a human would type it) — only for a
    friendlier display in the UI's Accept/Reject prompt."""
    try:
        return shlex.split(command)
    except ValueError:
        return [command]
