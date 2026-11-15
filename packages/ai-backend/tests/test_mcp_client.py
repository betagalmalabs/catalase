"""MCP (Model Context Protocol) support -- Claude Code VS Code extension
parity gap. Catalase had no MCP client at all before this."""
from __future__ import annotations

import json

import pytest

import agent_tools
import mcp_client
from mcp_client import McpConnection, McpManager, McpServerConfig, load_server_configs


def test_load_server_configs_returns_empty_when_no_config_file(tmp_path):
    assert load_server_configs(str(tmp_path)) == []


def test_load_server_configs_parses_real_config(tmp_path):
    config_dir = tmp_path / ".catalase"
    config_dir.mkdir()
    (config_dir / "mcp_servers.json").write_text(json.dumps({
        "servers": [
            {"name": "github", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": {"TOKEN": "x"}},
        ]
    }))
    configs = load_server_configs(str(tmp_path))
    assert configs == [McpServerConfig(name="github", command="npx", args=["-y", "@modelcontextprotocol/server-github"], env={"TOKEN": "x"})]


def test_load_server_configs_skips_malformed_entries(tmp_path):
    config_dir = tmp_path / ".catalase"
    config_dir.mkdir()
    (config_dir / "mcp_servers.json").write_text(json.dumps({
        "servers": [
            {"name": "valid", "command": "echo"},
            {"command": "no-name"},
            {"name": "no-command"},
            "not even a dict",
        ]
    }))
    configs = load_server_configs(str(tmp_path))
    assert [c.name for c in configs] == ["valid"]


def test_load_server_configs_degrades_gracefully_on_bad_json(tmp_path):
    config_dir = tmp_path / ".catalase"
    config_dir.mkdir()
    (config_dir / "mcp_servers.json").write_text("{not valid json")
    assert load_server_configs(str(tmp_path)) == []


def test_get_mcp_manager_caches_per_normalized_root(tmp_path):
    mcp_client._mcp_managers.clear()
    m1 = mcp_client.get_mcp_manager(str(tmp_path))
    m2 = mcp_client.get_mcp_manager(str(tmp_path) + "/")  # trailing slash, same real path once resolved
    assert m1 is m2


@pytest.mark.asyncio
async def test_call_tool_rejects_malformed_qualified_name():
    manager = McpManager()
    result = await manager.call_tool("not_mcp_prefixed", {})
    assert result == {"ok": False, "error": "Not a valid MCP tool name: not_mcp_prefixed"}


@pytest.mark.asyncio
async def test_call_tool_reports_unconnected_server():
    manager = McpManager()
    result = await manager.call_tool("mcp__github__search_issues", {})
    assert result["ok"] is False
    assert "not connected" in result["error"]


class _FakeContent:
    def __init__(self, text):
        self.type = "text"
        self.text = text


class _FakeCallToolResult:
    def __init__(self, text, is_error=False):
        self.content = [_FakeContent(text)]
        self.isError = is_error


class _FakeSession:
    def __init__(self, result):
        self._result = result
        self.called_with = None

    async def call_tool(self, name, arguments):
        self.called_with = (name, arguments)
        return self._result


@pytest.mark.asyncio
async def test_call_tool_routes_to_the_right_connection_and_returns_ok_shape():
    manager = McpManager()
    fake_session = _FakeSession(_FakeCallToolResult("issue #42 found"))
    manager._connections["github"] = McpConnection(
        config=McpServerConfig(name="github", command="npx"),
        session=fake_session,
        exit_stack=None,
        tools=[{"name": "search_issues", "description": "", "input_schema": {}}],
    )
    result = await manager.call_tool("mcp__github__search_issues", {"query": "bug"})
    assert result == {"ok": True, "result": "issue #42 found"}
    assert fake_session.called_with == ("search_issues", {"query": "bug"})


@pytest.mark.asyncio
async def test_call_tool_surfaces_server_side_error():
    manager = McpManager()
    fake_session = _FakeSession(_FakeCallToolResult("rate limited", is_error=True))
    manager._connections["github"] = McpConnection(
        config=McpServerConfig(name="github", command="npx"),
        session=fake_session,
        exit_stack=None,
        tools=[],
    )
    result = await manager.call_tool("mcp__github__search_issues", {})
    assert result == {"ok": False, "error": "rate limited"}


def test_list_tools_qualifies_names_by_server():
    manager = McpManager()
    manager._connections["github"] = McpConnection(
        config=McpServerConfig(name="github", command="npx"),
        session=None,
        exit_stack=None,
        tools=[{"name": "search_issues", "description": "Search issues", "input_schema": {"type": "object"}}],
    )
    tools = manager.list_tools()
    assert tools == [{
        "server": "github", "qualified_name": "mcp__github__search_issues",
        "name": "search_issues", "description": "Search issues", "input_schema": {"type": "object"},
    }]


# --- agent_tools.py dispatch/risk integration ------------------------------

def test_mcp_tool_defaults_to_high_risk():
    assert agent_tools.classify_tool_call_risk("mcp__github__delete_repo", {}) == "high"


@pytest.mark.asyncio
async def test_execute_tool_call_routes_mcp_names_to_the_manager(monkeypatch, tmp_path):
    called = {}

    class _FakeManager:
        async def call_tool(self, name, arguments):
            called["name"] = name
            called["arguments"] = arguments
            return {"ok": True, "result": "done"}

    monkeypatch.setattr(mcp_client, "get_mcp_manager", lambda root: _FakeManager())
    result = await agent_tools.execute_tool_call(name="mcp__github__search_issues", arguments={"query": "x"}, workspace_root=str(tmp_path))
    assert result == {"ok": True, "result": "done"}
    assert called == {"name": "mcp__github__search_issues", "arguments": {"query": "x"}}


# --- GET /mcp/status --------------------------------------------------

def test_mcp_status_endpoint_lists_configured_servers_as_not_connected(tmp_path):
    import json as json_module

    from fastapi.testclient import TestClient

    import main

    config_dir = tmp_path / ".catalase"
    config_dir.mkdir()
    (config_dir / "mcp_servers.json").write_text(json_module.dumps({
        "servers": [{"name": "github", "command": "npx", "args": []}]
    }))

    client = TestClient(main.app)
    resp = client.get("/mcp/status", params={"root": str(tmp_path)})
    data = resp.json()
    assert data["servers"] == [{"name": "github", "command": "npx", "connected": False, "tool_count": 0}]


def test_mcp_status_endpoint_empty_when_no_config(tmp_path):
    from fastapi.testclient import TestClient

    import main

    client = TestClient(main.app)
    resp = client.get("/mcp/status", params={"root": str(tmp_path)})
    assert resp.json() == {"servers": []}
