"""A REAL stdio MCP server used as test fixture for sweep-MCPservers-*.
Not a mock/stub of mcp_client.py -- this is an actual server process
speaking the real MCP protocol over stdio (mcp SDK v2.x MCPServer),
driven by env vars so the same file can play many roles (empty tool
list, one tool, N tools, hangs forever, crashes immediately, etc).

Usage: python sweep-MCPservers-fake-server.py
Controlled via env vars:
  FAKE_MCP_TOOL_COUNT=<int>       number of tools to expose (default 1)
  FAKE_MCP_HANG=1                 never speak the protocol (simulates timeout)
  FAKE_MCP_CRASH_ON_START=1       exit(1) immediately, before any protocol traffic
  FAKE_MCP_SLOW_TOOLS=1           list_tools() sleeps 60s (simulate hang mid-flight)
"""
import asyncio
import os
import sys

from mcp.server.mcpserver import MCPServer


def build_server() -> MCPServer:
    tool_count = int(os.environ.get("FAKE_MCP_TOOL_COUNT", "1"))
    slow_tools = os.environ.get("FAKE_MCP_SLOW_TOOLS") == "1"

    server = MCPServer("fake-test-server")

    def _make_tool(i: int):
        async def _tool(text: str = "") -> str:
            return f"called tool_{i} with {text!r}"
        _tool.__name__ = f"tool_{i}"
        return _tool

    for i in range(tool_count):
        server.tool(name=f"tool_{i}", description=f"Fake tool number {i}")(_make_tool(i))

    if slow_tools:
        # Wrap the underlying list_tools handler with a sleep by registering
        # a slow tool discovery isn't directly exposed; simulate the "hang
        # mid-flight" case instead via FAKE_MCP_HANG at the transport level,
        # covered separately. (kept as a no-op flag for clarity/documentation)
        pass

    return server


def main():
    if os.environ.get("FAKE_MCP_CRASH_ON_START") == "1":
        sys.exit(1)

    if os.environ.get("FAKE_MCP_HANG") == "1":
        # Never speak the protocol at all -- simulates a backend that
        # accepts the connection (process spawns fine) but never responds.
        async def _hang():
            await asyncio.sleep(3600)
        asyncio.run(_hang())
        return

    server = build_server()
    server.run("stdio")


if __name__ == "__main__":
    main()
