"""MCP (Model Context Protocol) server support — Claude Code VS Code
extension parity gap. Catalase had no MCP client at all; this is a real,
working one (not a stub): spawns a configured stdio MCP server as a
subprocess, speaks the actual protocol via the official `mcp` SDK, and
exposes its tools so they can be bridged into the existing agent
tool-calling loop (agent_tools.py) alongside read_file/write_file/etc.

Configuration lives in `.catalase/mcp_servers.json` in the workspace root
(a project-local convention, matching how custom slash commands live in
`.catalase/commands/*.md` — see main.py's list_custom_commands), not a
separate global config file:

    {
      "servers": [
        {"name": "github", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": {"GITHUB_TOKEN": "..."}}
      ]
    }

Only stdio-transport servers are supported (the overwhelming majority of
published MCP servers use stdio); remote/SSE servers are a documented
follow-up, not silently pretended to work.
"""
from __future__ import annotations

import asyncio
import json
import logging
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger("catalase.ai-backend")

CONFIG_RELATIVE_PATH = Path(".catalase") / "mcp_servers.json"

# How long a single tool call is allowed to run before Catalase gives up
# and reports a timeout rather than hanging the whole agent turn on a
# misbehaving external server.
CALL_TIMEOUT_SECONDS = 30.0
CONNECT_TIMEOUT_SECONDS = 15.0


@dataclass
class McpServerConfig:
    name: str
    command: str
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)


def load_server_configs(workspace_root: str) -> list[McpServerConfig]:
    """Never raises: a missing or malformed config file means "no MCP
    servers configured," the same normal-not-error posture as a missing
    .catalase/commands directory."""
    config_path = Path(workspace_root) / CONFIG_RELATIVE_PATH
    if not config_path.is_file():
        return []
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("could not read %s: %s", config_path, exc)
        return []
    servers = []
    for entry in data.get("servers", []):
        if not isinstance(entry, dict) or not entry.get("name") or not entry.get("command"):
            continue
        servers.append(
            McpServerConfig(
                name=entry["name"],
                command=entry["command"],
                args=list(entry.get("args", [])),
                env=dict(entry.get("env", {})),
            )
        )
    return servers


@dataclass
class McpConnection:
    config: McpServerConfig
    session: "ClientSession"  # noqa: F821 - imported lazily below
    exit_stack: AsyncExitStack
    tools: list[dict]  # [{"name": str, "description": str, "input_schema": dict}]


class McpManager:
    """One instance per workspace root, cached the same way
    main.py._get_pmp_store caches PMPStore instances — connecting to every
    configured MCP server on every single chat message would be far too
    slow (stdio server startup is a real subprocess spawn), so connections
    are established once and reused."""

    def __init__(self) -> None:
        self._connections: dict[str, McpConnection] = {}  # server name -> connection
        self._lock = asyncio.Lock()

    async def ensure_connected(self, workspace_root: str) -> list[str]:
        """Connects to every configured server not already connected.
        Returns the names of servers that failed to connect (partial
        failure is normal — one broken server config must not prevent the
        others, or a single bad entry would silently disable MCP
        entirely)."""
        import mcp
        from mcp.client.stdio import StdioServerParameters, stdio_client

        failed: list[str] = []
        async with self._lock:
            for config in load_server_configs(workspace_root):
                if config.name in self._connections:
                    continue
                exit_stack = AsyncExitStack()
                try:
                    params = StdioServerParameters(command=config.command, args=config.args, env=config.env or None)
                    read_stream, write_stream = await asyncio.wait_for(
                        exit_stack.enter_async_context(stdio_client(params)), timeout=CONNECT_TIMEOUT_SECONDS
                    )
                    session = await exit_stack.enter_async_context(mcp.ClientSession(read_stream, write_stream))
                    await asyncio.wait_for(session.initialize(), timeout=CONNECT_TIMEOUT_SECONDS)
                    tools_result = await asyncio.wait_for(session.list_tools(), timeout=CONNECT_TIMEOUT_SECONDS)
                    tools = [
                        {
                            "name": t.name,
                            "description": t.description or "",
                            # mcp SDK v1.x exposes this field as `inputSchema` (camelCase);
                            # v2.x renamed it to `input_schema` (snake_case). Try both so
                            # this works across the version range requirements.txt allows
                            # (mcp~=2.2.0) without silently landing every connection in
                            # `failed` via the broad except below on an AttributeError.
                            "input_schema": (getattr(t, "input_schema", None) or getattr(t, "inputSchema", None))
                            or {"type": "object", "properties": {}},
                        }
                        for t in tools_result.tools
                    ]
                    self._connections[config.name] = McpConnection(config=config, session=session, exit_stack=exit_stack, tools=tools)
                except Exception as exc:  # a broken server (bad command, crashes on startup, protocol error) must not take down the others
                    logger.warning("MCP server '%s' failed to connect: %s", config.name, exc)
                    await exit_stack.aclose()
                    failed.append(config.name)
        return failed

    def list_tools(self) -> list[dict]:
        """Every connected server's tools, each tagged with which server it
        came from (mcp__<server>__<tool>, matching the naming convention
        Claude Code's own built-in IDE MCP server tools use) so a name
        collision between two servers' tools can't happen and so
        agent_tools.py can route a call back to the right connection."""
        tools = []
        for name, conn in self._connections.items():
            for tool in conn.tools:
                tools.append(
                    {
                        "server": name,
                        "qualified_name": f"mcp__{name}__{tool['name']}",
                        "name": tool["name"],
                        "description": tool["description"],
                        "input_schema": tool["input_schema"],
                    }
                )
        return tools

    async def call_tool(self, qualified_name: str, arguments: dict) -> dict:
        """Returns {"ok": bool, "result": str} | {"ok": False, "error": str}
        -- the exact same shape agent_tools.execute_tool_call already
        returns, so main.py's dispatch and the frontend's tool-call-result
        rendering don't need an MCP-specific branch at the call-result
        level, only at "which function executes this call" dispatch."""
        parts = qualified_name.split("__", 2)
        if len(parts) != 3 or parts[0] != "mcp":
            return {"ok": False, "error": f"Not a valid MCP tool name: {qualified_name}"}
        _, server_name, tool_name = parts
        conn = self._connections.get(server_name)
        if not conn:
            return {"ok": False, "error": f"MCP server '{server_name}' is not connected."}
        try:
            result = await asyncio.wait_for(conn.session.call_tool(tool_name, arguments), timeout=CALL_TIMEOUT_SECONDS)
        except TimeoutError:
            return {"ok": False, "error": f"MCP tool call to '{qualified_name}' timed out after {CALL_TIMEOUT_SECONDS}s."}
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        text_parts = [c.text for c in result.content if getattr(c, "type", None) == "text"]
        output = "\n".join(text_parts) if text_parts else "(no text output)"
        # Same v1.x/v2.x field-name split as tools' input_schema above:
        # `isError` (v1.x) vs `is_error` (v2.x).
        is_error = getattr(result, "is_error", None)
        if is_error is None:
            is_error = getattr(result, "isError", False)
        return {"ok": False, "error": output} if is_error else {"ok": True, "result": output}

    async def close_all(self) -> None:
        async with self._lock:
            for conn in self._connections.values():
                try:
                    await conn.exit_stack.aclose()
                except Exception:  # a misbehaving server's teardown must not block closing the others or crash server shutdown
                    logger.exception("error closing MCP connection")
            self._connections.clear()

    def status(self) -> list[dict]:
        """For a Settings-panel-style status view, matching
        coding_plan_providers.detect_all()'s shape closely enough to reuse
        the same rendering pattern if desired."""
        return [
            {"name": name, "connected": True, "tool_count": len(conn.tools)}
            for name, conn in self._connections.items()
        ]


# Cached per normalized workspace root, same lifecycle pattern as
# main.py's _pmp_stores and repo_map's per-workspace caches.
_mcp_managers: dict[str, McpManager] = {}


def _normalize_root(root: str) -> str:
    # Duplicated from main.py's identical helper rather than imported, to
    # avoid a circular import (main.py imports this module) for one
    # one-line function. Must stay behaviorally identical to main.py's
    # version -- both exist only so two different-looking path spellings
    # for the same folder resolve to the same cache key.
    return str(Path(root).resolve())


def get_mcp_manager(workspace_root: str) -> McpManager:
    root = _normalize_root(workspace_root)
    if root not in _mcp_managers:
        _mcp_managers[root] = McpManager()
    return _mcp_managers[root]
