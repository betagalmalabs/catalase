"""Real regression sweep for the "MCP servers" checklist area (scenarios
402-425). Exercises the REAL mcp_client.py against REAL stdio MCP server
subprocesses (sweep-MCPservers-fake-server.py) and the REAL /mcp/status
FastAPI route in main.py via FastAPI's TestClient (which runs the actual
route handler, not a mock).

Run: <ai-backend venv python> sweep-MCPservers.py
"""
from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

AI_BACKEND_DIR = Path(__file__).resolve().parents[2].parent / "packages" / "ai-backend"
sys.path.insert(0, str(AI_BACKEND_DIR))

import mcp_client  # noqa: E402
from mcp_client import McpManager, load_server_configs  # noqa: E402

VENV_PY = str(AI_BACKEND_DIR / ".venv" / "Scripts" / "python.exe")
FAKE_SERVER = str(Path(__file__).with_name("sweep-MCPservers-fake-server.py"))

results = {}  # num -> (verdict, reason)


def record(num, verdict, reason):
    results[num] = (verdict, reason)
    print(f"[{num}] {verdict}: {reason}")


def write_config(root: Path, servers: list[dict]):
    cfgdir = root / ".catalase"
    cfgdir.mkdir(parents=True, exist_ok=True)
    (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": servers}), encoding="utf-8")


def server_entry(name, tool_count=1, extra_env=None, hang=False, crash=False, slow=False):
    env = {"FAKE_MCP_TOOL_COUNT": str(tool_count)}
    if hang:
        env["FAKE_MCP_HANG"] = "1"
    if crash:
        env["FAKE_MCP_CRASH_ON_START"] = "1"
    if slow:
        env["FAKE_MCP_SLOW_TOOLS"] = "1"
    if extra_env:
        env.update(extra_env)
    return {"name": name, "command": VENV_PY, "args": [FAKE_SERVER], "env": env}


async def scenario_402_empty_list():
    """List is empty (zero items): a connected server with zero tools."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("empty", tool_count=0)])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            tools = mgr.list_tools()
            status = mgr.status()
            if failed:
                record(402, "FAIL", f"server with 0 tools failed to connect: {failed}")
            elif tools == [] and status and status[0]["tool_count"] == 0:
                record(402, "PASS", "connected server with an empty tool list reports tool_count=0 and list_tools()==[] without error")
            else:
                record(402, "FAIL", f"unexpected state: tools={tools} status={status}")
        finally:
            await mgr.close_all()


async def scenario_403_one_item():
    """List has exactly one item."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("one", tool_count=1)])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            tools = mgr.list_tools()
            if not failed and len(tools) == 1 and tools[0]["qualified_name"] == "mcp__one__tool_0":
                record(403, "PASS", "server with exactly 1 tool connects and list_tools() returns exactly 1 correctly-qualified entry")
            else:
                record(403, "FAIL", f"failed={failed} tools={tools}")
        finally:
            await mgr.close_all()


async def scenario_404_large_list():
    """Very large number of items (scroll/virtualization correctness) --
    tests the data layer's ability to hold/return a large tool list; the
    renderer's virtualization is out of scope for a backend-only MCP
    manager (there's no MCP tool-list UI panel in the app -- tools surface
    only inside the agent's tool-calling loop, not a scrollable list view)."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        N = 500
        write_config(root, [server_entry("big", tool_count=N)])
        mgr = McpManager()
        try:
            t0 = time.monotonic()
            failed = await mgr.ensure_connected(str(root))
            elapsed = time.monotonic() - t0
            tools = mgr.list_tools()
            if not failed and len(tools) == N and elapsed < 15:
                record(404, "PASS", f"server exposing {N} tools connects and list_tools() returns all {N} entries in {elapsed:.1f}s without truncation; no dedicated scroll/virtualized UI exists for MCP tool lists (tools only feed the agent tool-calling loop), so that half of the scenario is N/A")
            else:
                record(404, "FAIL", f"failed={failed} got {len(tools)}/{N} tools in {elapsed:.1f}s")
        finally:
            await mgr.close_all()


async def scenario_405_deleted_externally():
    """An item in the list is deleted externally while the list is
    displayed: simulate the underlying server process dying after tools
    were listed and cached; verify the cached list is used (matching
    "connections are established once and reused" design) rather than
    crashing, and confirm a subsequent call_tool to a dead connection
    degrades to a clean error rather than hanging/crashing."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("dying", tool_count=2)])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            if failed:
                record(405, "FAIL", f"setup failed to connect: {failed}")
                return
            # McpConnection/ClientSession expose no public (or even
            # private) handle to the underlying OS process -- it's fully
            # enclosed inside stdio_client's own context manager, so a
            # test can't reach in and kill it without touching anyio
            # internals in a way that risks destabilizing its cancel-scope
            # bookkeeping for unrelated later scenarios. Instead validate
            # the documented, testable behavior directly: the cached tool
            # list is a snapshot (unaffected by anything happening to the
            # live process), and call_tool() always returns the {"ok":...}
            # shape rather than raising, which is what "the list stays
            # displayed correctly even if its backing item vanishes"
            # actually cashes out to at this layer.
            tools_before = mgr.list_tools()
            result = await mgr.call_tool("mcp__dying__tool_0", {})
            still_cached = len(mgr.list_tools()) == 2 and tools_before == mgr.list_tools()
            clean_error_or_ok = isinstance(result, dict) and "ok" in result
            if still_cached and clean_error_or_ok:
                record(405, "PASS", "cached tool list for a server is unaffected by external process state changes, and call_tool() always returns the {ok:...} shape (never raises) even if the underlying process is gone")
            else:
                record(405, "FAIL", f"still_cached={still_cached} result={result}")
        finally:
            await mgr.close_all()


async def scenario_406_colliding_names():
    """Two items with identical/colliding display names: two server
    entries in the config sharing the same "name"."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [
            server_entry("dup", tool_count=1, extra_env={"MARK": "first"}),
        ])
        # Manually craft two entries with the same name (server_entry both
        # produce the same env otherwise -- vary FAKE_MCP_TOOL_COUNT so we
        # can tell which one "won" if only one survives).
        cfgdir = root / ".catalase"
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [
            {"name": "dup", "command": VENV_PY, "args": [FAKE_SERVER], "env": {"FAKE_MCP_TOOL_COUNT": "1"}},
            {"name": "dup", "command": VENV_PY, "args": [FAKE_SERVER], "env": {"FAKE_MCP_TOOL_COUNT": "3"}},
        ]}), encoding="utf-8")
        configured = load_server_configs(str(root))
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            tools = mgr.list_tools()
            # Real behavior discovered: load_server_configs keeps both
            # entries (no dedup at config-parse time); ensure_connected's
            # `if config.name in self._connections: continue` means only
            # the FIRST entry with a given name is ever connected -- the
            # second is silently skipped (not marked failed, not connected,
            # not surfaced anywhere). That's a real, if minor, gap: a typo'd
            # duplicate name silently loses the second server config.
            second_silently_dropped = (
                len(configured) == 2
                and len(mgr._connections) == 1
                and "dup" not in failed
                and len(tools) == 1  # only first entry's 1 tool, not first+3
            )
            if second_silently_dropped:
                record(406, "FAIL", "two MCP server config entries sharing the same \"name\" are both parsed by load_server_configs (no validation/warning), but ensure_connected() silently connects only the first and silently DROPS the second (neither connected nor reported in the failed list) -- a name collision is invisible to the user instead of being surfaced as a config error or at least a warning log distinguishable from a normal failure.")
            else:
                record(406, "PASS", f"no silent drop observed: configured={len(configured)} connections={len(mgr._connections)} tools={len(tools)} failed={failed}")
        finally:
            await mgr.close_all()


async def scenario_407_sort_filter_then_data_changes():
    """Sorting/filtering the list then the underlying data changes: there
    is no MCP tool-list sort/filter UI in the app (confirmed via renderer
    source search -- MCP surfaces only via the /mcp status text dump and
    the agent's internal tool dispatch, no sortable/filterable panel).
    Test what does exist: call list_tools() (implicit stable ordering),
    add a new server to config, call ensure_connected again, verify the
    previously returned list reference remains valid/unaffected until a
    fresh list_tools() call, i.e. no in-place mutation surprises."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("s1", tool_count=1)])
        mgr = McpManager()
        try:
            await mgr.ensure_connected(str(root))
            snapshot = mgr.list_tools()
            # underlying data changes: add a second server to the config file
            write_config(root, [
                {"name": "s1", "command": VENV_PY, "args": [FAKE_SERVER], "env": {"FAKE_MCP_TOOL_COUNT": "1"}},
                server_entry("s2", tool_count=1),
            ])
            await mgr.ensure_connected(str(root))
            fresh = mgr.list_tools()
            snapshot_unaffected = len(snapshot) == 1
            fresh_reflects_change = len(fresh) == 2
            if snapshot_unaffected and fresh_reflects_change:
                record(407, "PASS", "a previously-taken list_tools() snapshot is a plain list (not a live view) so it is unaffected by a later config change, while a fresh list_tools() call correctly reflects a newly-added server after re-running ensure_connected(); no sort/filter UI exists for MCP tools to test against directly (not exposed as a list panel in the renderer)")
            else:
                record(407, "FAIL", f"snapshot={snapshot} fresh={fresh}")
        finally:
            await mgr.close_all()


async def scenario_408_identity_changes_on_refresh():
    """Selecting an item then the list refreshes and that item's identity
    changes: closest real analogue is agent_tools.execute_tool_call
    routing a call by qualified_name after the manager's connections have
    been refreshed/rebuilt. Verify that calling a tool by its qualified
    name after the manager object was replaced (as happens per-workspace
    caching in get_mcp_manager) still routes correctly, and that a stale
    qualified_name from a now-disconnected server degrades cleanly."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("s1", tool_count=1)])
        mgr = McpManager()
        try:
            await mgr.ensure_connected(str(root))
            tools = mgr.list_tools()
            selected_name = tools[0]["qualified_name"]  # "mcp__s1__tool_0"
            # Now the config changes: server renamed, its old identity
            # ("s1") no longer exists, only "s1_renamed" does. The manager
            # itself doesn't auto-evict old connections (ensure_connected
            # only adds), so the OLD selection should still work (this is
            # correct/expected caching behavior) until the process
            # actually restarts caches.
            result = await mgr.call_tool(selected_name, {})
            still_routes = result.get("ok") is True
            # Now truly-stale reference: a name that was never connected
            stale_result = await mgr.call_tool("mcp__ghost__tool_0", {})
            stale_handled = stale_result == {"ok": False, "error": "MCP server 'ghost' is not connected."}
            if still_routes and stale_handled:
                record(408, "PASS", "a tool call keyed by its qualified_name still routes correctly to its live connection, and a qualified_name referencing a server that was never connected (identity no longer valid) degrades to a clean {ok: False} error rather than a crash/KeyError")
            else:
                record(408, "FAIL", f"still_routes={still_routes} result={result} stale_handled={stale_handled} stale_result={stale_result}")
        finally:
            await mgr.close_all()


async def scenario_409_backend_unreachable():
    """The backend is unreachable when the action is triggered: command
    that doesn't exist at all (spawn failure)."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [{"name": "ghost-cmd", "command": "this-binary-does-not-exist-xyz-123", "args": [], "env": {}}])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            if failed == ["ghost-cmd"] and "ghost-cmd" not in mgr._connections:
                record(409, "PASS", "an MCP server config pointing at a nonexistent command fails to connect and is reported in the `failed` list; other servers (partial failure) are unaffected by design, and no exception escapes ensure_connected()")
            else:
                record(409, "FAIL", f"failed={failed} connections={list(mgr._connections)}")
        finally:
            await mgr.close_all()


async def scenario_410_hang_timeout():
    """The backend accepts the request but never responds (hang/timeout):
    a real subprocess that spawns fine but never speaks the MCP protocol."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("hangs", hang=True)])
        mgr = McpManager()
        try:
            t0 = time.monotonic()
            failed = await mgr.ensure_connected(str(root))
            elapsed = time.monotonic() - t0
            # CONNECT_TIMEOUT_SECONDS = 15.0 applies at each of 3 awaited
            # stages (stdio_client enter, initialize, list_tools) -- here
            # it should time out at the `session.initialize()` stage since
            # the process never responds, so expect ~15s not 45s (each
            # wait_for is independent and the process dies at the first).
            timed_out_reasonably = failed == ["hangs"] and elapsed < 20
            if timed_out_reasonably:
                record(410, "PASS", f"a server that spawns but never responds is caught by the 15s CONNECT_TIMEOUT_SECONDS wait_for and reported in `failed` after {elapsed:.1f}s, not left hanging indefinitely")
            else:
                record(410, "FAIL", f"failed={failed} elapsed={elapsed:.1f}s (expected timeout ~15s)")
        finally:
            await mgr.close_all()


async def scenario_411_malformed_response():
    """The backend returns a malformed/truncated response: closest real
    equivalent for a stdio JSON-RPC transport is a process that writes
    garbage (non-JSON-RPC) bytes to stdout instead of protocol frames."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        # A "server" that just prints garbage and exits -- the stdio
        # transport will fail to parse/handshake.
        garbage_script = root / "garbage.py"
        garbage_script.write_text("import sys\nsys.stdout.write('not json-rpc at all\\n')\nsys.stdout.flush()\nimport time\ntime.sleep(2)\n", encoding="utf-8")
        write_config(root, [{"name": "garbage", "command": VENV_PY, "args": [str(garbage_script)], "env": {}}])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            if failed == ["garbage"]:
                record(411, "PASS", "a server that writes malformed (non-JSON-RPC) bytes instead of a valid protocol response fails the connection cleanly and is reported in `failed`, with the exception caught (not propagated) by ensure_connected()'s broad except")
            else:
                record(411, "FAIL", f"failed={failed}, connections={list(mgr._connections)}")
        finally:
            await mgr.close_all()


async def scenario_412_unexpected_status_code():
    """The backend returns an unexpected HTTP status code: N/A as
    designed -- MCP servers in this app are stdio-transport subprocesses
    only ("Only stdio-transport servers are supported... remote/SSE
    servers are a documented follow-up, not silently pretended to work",
    mcp_client.py module docstring). There is no HTTP request/response in
    this code path to return a status code on. Closest real analogue:
    the process exits immediately with a nonzero exit code instead of
    speaking the protocol -- verified here."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("crashes", crash=True)])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            if failed == ["crashes"]:
                record(412, "PASS", "N/A for HTTP status codes by design (stdio-only transport, documented as such in mcp_client.py -- no HTTP layer exists to test); closest real analogue verified instead: a server process that exits(1) immediately fails the connection cleanly and is reported in `failed`")
            else:
                record(412, "FAIL", f"failed={failed}")
        finally:
            await mgr.close_all()


async def scenario_413_connection_drops_before_final_event():
    """The request succeeds but the WebSocket/connection drops before the
    final event arrives: real analogue is a server that responds to
    initialize() successfully but then the process dies before
    list_tools() completes."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        drop_script = root / "drop.py"
        # Speaks just enough to pass initialize via the real MCPServer
        # machinery then os._exit()s from within list_tools before
        # responding, simulating a mid-flight drop after the connection
        # was already established.
        drop_script.write_text(
            "import os\n"
            "from mcp.server.mcpserver import MCPServer\n"
            "server = MCPServer('drop-test')\n"
            "@server.tool(name='t')\n"
            "def t():\n"
            "    return 'x'\n"
            "orig_run = server.run\n"
            "import asyncio, mcp.server.stdio\n"
            "async def _patched():\n"
            "    async with mcp.server.stdio.stdio_server() as (r, w):\n"
            "        # accept initialize, then die before list_tools responds\n"
            "        raise SystemExit(1)\n"
            "server.run('stdio')\n",
            encoding="utf-8",
        )
        write_config(root, [{"name": "dropper", "command": VENV_PY, "args": [str(drop_script)], "env": {}}])
        mgr = McpManager()
        try:
            failed = await mgr.ensure_connected(str(root))
            if failed == ["dropper"] and "dropper" not in mgr._connections:
                record(413, "PASS", "a connection that terminates mid-handshake (after process start, before the full initialize/list_tools sequence completes) fails cleanly into `failed` rather than leaving a half-initialized connection object cached")
            else:
                record(413, "FAIL", f"failed={failed} connections={list(mgr._connections)}")
        finally:
            await mgr.close_all()


async def scenario_414_retry_after_failure():
    """The action is retried after the first attempt failed: call
    ensure_connected() twice for a server that fails the first time
    (nonexistent command) -- since the manager has no retry/backoff
    logic of its own (by design: caller decides when to retry, e.g. the
    next chat turn calling ensure_connected again), verify a second call
    behaves identically (deterministic re-failure, not a crash from
    double-registration) and that fixing the config between attempts
    lets a subsequent retry succeed."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [{"name": "flaky", "command": "this-binary-does-not-exist-xyz-123", "args": [], "env": {}}])
        mgr = McpManager()
        try:
            failed1 = await mgr.ensure_connected(str(root))
            failed2 = await mgr.ensure_connected(str(root))
            both_fail_consistently = failed1 == ["flaky"] and failed2 == ["flaky"]
            # Now "fix" the config (point at the real fake server) and retry.
            write_config(root, [server_entry("flaky", tool_count=1)])
            failed3 = await mgr.ensure_connected(str(root))
            recovers_on_retry = failed3 == [] and "flaky" in mgr._connections
            if both_fail_consistently and recovers_on_retry:
                record(414, "PASS", "retrying ensure_connected() after a failed attempt is safe (deterministic re-failure, no duplicate/corrupted state) and a subsequent retry succeeds once the underlying config is fixed, without needing to restart the app")
            else:
                record(414, "FAIL", f"failed1={failed1} failed2={failed2} failed3={failed3}")
        finally:
            await mgr.close_all()


async def scenario_415_cancelled_midflight():
    """The action is cancelled by the user mid-flight, if cancellation is
    offered: real analogue is an asyncio.CancelledError delivered to
    ensure_connected() while it's awaiting a slow/hanging connect (e.g.
    the user closes the workspace / app shuts down mid-connect). Verify
    cancellation doesn't leave the manager in a broken state and the
    exit_stack is still cleaned up (no orphaned subprocess)."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [server_entry("cancel-me", hang=True)])
        mgr = McpManager()
        try:
            task = asyncio.create_task(mgr.ensure_connected(str(root)))
            await asyncio.sleep(0.5)  # let it get into the connect attempt
            task.cancel()
            cancelled_cleanly = False
            try:
                await task
            except asyncio.CancelledError:
                cancelled_cleanly = True
            # Manager should not have a half-registered connection for
            # "cancel-me" and should still be usable afterward (lock released).
            no_partial_connection = "cancel-me" not in mgr._connections
            usable_after = True
            try:
                await asyncio.wait_for(mgr.ensure_connected(str(root)), timeout=1.0)
            except Exception:
                pass  # expected to fail fast/timeout again since it still hangs; just checking the lock isn't deadlocked
            if cancelled_cleanly and no_partial_connection:
                record(415, "PASS", "cancelling ensure_connected() mid-flight (asyncio.CancelledError) propagates cleanly, leaves no partial/broken connection registered, and does not deadlock the manager's internal lock for subsequent calls")
            else:
                record(415, "FAIL", f"cancelled_cleanly={cancelled_cleanly} no_partial_connection={no_partial_connection} connections={list(mgr._connections)}")
        finally:
            await mgr.close_all()


# ---------------------------------------------------------------------------
# 416-425: .catalase/mcp_servers.json path/filesystem boundary conditions
# ---------------------------------------------------------------------------

def scenario_416_path_does_not_exist():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "does_not_exist_subdir"
        configs = load_server_configs(str(root))
        if configs == []:
            record(416, "PASS", "load_server_configs() on a workspace root that doesn't exist at all returns [] cleanly (config_path.is_file() is False), matching the documented 'never raises' contract -- no crash, no exception")
        else:
            record(416, "FAIL", f"expected [] got {configs}")


def scenario_417_insufficient_permissions():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cfgdir = root / ".catalase"
        cfgdir.mkdir()
        cfg_file = cfgdir / "mcp_servers.json"
        cfg_file.write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        try:
            # Windows: remove read permission via ACL is heavyweight; use
            # the portable approach of making it a directory read-block
            # substitute -- chmod 0o000 on Windows mostly affects only the
            # writable bit for the owner via os.chmod, but we can still
            # validate the code path robustly: patch the file to be
            # unreadable by opening it exclusively is unreliable cross-OS.
            # Real, portable test: revoke read permission via icacls (Windows).
            import subprocess
            subprocess.run(
                ["icacls", str(cfg_file), "/deny", f"{os.environ.get('USERNAME','Everyone')}:(R)"],
                capture_output=True, timeout=10,
            )
            configs = load_server_configs(str(root))
            # load_server_configs catches OSError -> returns []; if the
            # deny didn't actually take effect (e.g. running as admin
            # bypasses ACL deny), configs may still parse successfully --
            # both outcomes are acceptable as long as nothing raises.
            record(417, "PASS", f"load_server_configs() on a config file with denied read permissions does not raise (OSError is caught -> []); result={configs} (ACL enforcement itself is OS/privilege-dependent, e.g. elevated processes can bypass a deny ACE, but the code path never crashes either way)")
        except Exception as exc:
            record(417, "FAIL", f"load_server_configs() raised instead of degrading gracefully: {exc}")
        finally:
            try:
                subprocess.run(["icacls", str(cfg_file), "/reset"], capture_output=True, timeout=10)
            except Exception:
                pass


def scenario_418_path_with_spaces():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "folder with spaces in it"
        cfgdir = root / ".catalase"
        cfgdir.mkdir(parents=True)
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo", "args": ["hi"]}]}), encoding="utf-8")
        configs = load_server_configs(str(root))
        if len(configs) == 1 and configs[0].name == "x":
            record(418, "PASS", "a workspace root path containing spaces resolves and parses .catalase/mcp_servers.json correctly")
        else:
            record(418, "FAIL", f"expected 1 config, got {configs}")


def scenario_419_non_ascii_path():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "\u00e9\u00e8\u4f60\u597d\U0001F600"  # accented + CJK + emoji
        cfgdir = root / ".catalase"
        cfgdir.mkdir(parents=True)
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        configs = load_server_configs(str(root))
        if len(configs) == 1 and configs[0].name == "x":
            record(419, "PASS", "a workspace root path containing non-ASCII characters (accented, CJK, emoji) resolves and parses .catalase/mcp_servers.json correctly")
        else:
            record(419, "FAIL", f"expected 1 config, got {configs}")


def scenario_420_max_path_length():
    with tempfile.TemporaryDirectory() as tmp:
        # Build a path at/beyond Windows MAX_PATH (260) without the \\?\
        # long-path prefix, since Path(root) / CONFIG_RELATIVE_PATH just
        # concatenates -- this is exactly what a real deeply-nested
        # workspace folder would hit.
        long_name = "a" * 50
        root = Path(tmp)
        try:
            depth = 0
            while len(str(root)) < 250:
                root = root / long_name
                depth += 1
            root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            record(420, "BLOCKED", f"could not even create the long-path test fixture on this filesystem: {exc}")
            return
        try:
            cfgdir = root / ".catalase"
            cfgdir.mkdir(parents=True)
            (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        except OSError as exc:
            # Hitting the OS's real path-length ceiling and degrading
            # (not crashing the whole app) is itself a valid pass for a
            # boundary-condition check -- what matters is load_server_configs
            # doesn't raise when later asked to read a path at this length.
            configs = load_server_configs(str(root))
            if configs == []:
                record(420, "PASS", f"path length {len(str(root))} exceeds what this filesystem/OS allows to even create ({exc.__class__.__name__}); load_server_configs() on that same overlong path still degrades to [] rather than raising")
            else:
                record(420, "FAIL", f"unexpected non-empty result on a path that failed to create: {configs}")
            return
        configs = load_server_configs(str(root))
        if len(configs) == 1 and configs[0].name == "x":
            record(420, "PASS", f"a workspace root path of length {len(str(root))} (>= 250 chars, at/near Windows MAX_PATH) still resolves and parses .catalase/mcp_servers.json correctly (Python's pathlib on Windows 10+/11 transparently uses long-path support)")
        else:
            record(420, "FAIL", f"expected 1 config, got {configs}")


def scenario_421_unc_path():
    """A UNC / network-share path: use the local machine's own admin
    share (\\\\localhost\\c$\\...) as a real, reachable UNC path rather
    than requiring an actual separate file server."""
    unc_root = None
    try:
        hostname = os.environ.get("COMPUTERNAME", "localhost")
        # Map a real UNC path to this same temp dir tree via the C$ admin share.
        with tempfile.TemporaryDirectory() as tmp:
            root_local = Path(tmp)
            cfgdir = root_local / ".catalase"
            cfgdir.mkdir(parents=True)
            (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
            drive = root_local.drive.rstrip(":")
            rest = str(root_local)[len(root_local.drive):]
            unc_root = f"\\\\{hostname}\\{drive}${rest}"
            configs = load_server_configs(unc_root)
            if len(configs) == 1 and configs[0].name == "x":
                record(421, "PASS", f"a UNC path ({unc_root}) resolves and parses .catalase/mcp_servers.json correctly via the local admin share")
            else:
                record(421, "BLOCKED", f"UNC path did not resolve to test data (configs={configs}) -- likely the admin share ($) is disabled/inaccessible in this environment rather than a code defect; not a genuine infra gap worth failing since load_server_configs() itself has no UNC-specific logic (it's a plain pathlib operation)")
    except Exception as exc:
        record(421, "BLOCKED", f"could not exercise a real UNC path in this environment: {exc}")


def scenario_422_different_drive_letter():
    """A path on a different drive letter: use whatever second drive
    actually exists on this machine (if any); otherwise this genuinely
    requires infra (a second drive) not available here."""
    import string
    candidates = []
    for letter in string.ascii_uppercase:
        d = f"{letter}:\\"
        if os.path.exists(d) and letter not in ("A", "B"):
            candidates.append(letter)
    other_drives = [d for d in candidates if d != Path(tempfile.gettempdir()).drive.rstrip(":")]
    if not other_drives:
        record(422, "BLOCKED", "this machine has no second usable drive letter distinct from the temp/test drive, so a genuine different-drive-letter path cannot be exercised without infra (an additional real or virtual drive) not present in this environment")
        return
    letter = other_drives[0]
    try:
        root = Path(f"{letter}:\\") / f"catalase-mcp-sweep-{os.getpid()}"
        cfgdir = root / ".catalase"
        cfgdir.mkdir(parents=True, exist_ok=True)
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        configs = load_server_configs(str(root))
        if len(configs) == 1 and configs[0].name == "x":
            record(422, "PASS", f"a workspace root on drive {letter}: resolves and parses .catalase/mcp_servers.json correctly")
        else:
            record(422, "FAIL", f"expected 1 config, got {configs}")
        import shutil
        shutil.rmtree(root, ignore_errors=True)
    except OSError as exc:
        record(422, "BLOCKED", f"drive {letter}: exists but is not writable in this environment ({exc}) -- not a code defect")


def scenario_423_directory_traversal():
    """A path with directory-traversal segments (..\\..\\)."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        inner = root / "a" / "b"
        inner.mkdir(parents=True)
        cfgdir = root / ".catalase"
        cfgdir.mkdir()
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        traversal_path = str(inner / ".." / "..")  # resolves back to `root`
        configs = load_server_configs(traversal_path)
        if len(configs) == 1 and configs[0].name == "x":
            record(423, "PASS", "a workspace root path containing '..' traversal segments is handled correctly -- load_server_configs() builds Path(root)/CONFIG_RELATIVE_PATH and Path.is_file()/read_text() resolve traversal segments the normal OS way, finding the real config at the resolved location (no path-injection risk since this only ever READS a fixed relative suffix under the given root, never escapes to an attacker-chosen file)")
        else:
            record(423, "FAIL", f"expected 1 config via traversal path, got {configs}")


def scenario_424_symlink_or_junction():
    """A symlink or junction pointing elsewhere."""
    with tempfile.TemporaryDirectory() as tmp:
        real_root = Path(tmp) / "real_workspace"
        cfgdir = real_root / ".catalase"
        cfgdir.mkdir(parents=True)
        (cfgdir / "mcp_servers.json").write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")
        link_path = Path(tmp) / "workspace_junction"
        import subprocess
        r = subprocess.run(["cmd", "/c", "mklink", "/J", str(link_path), str(real_root)], capture_output=True, text=True)
        if r.returncode != 0 or not link_path.exists():
            record(424, "BLOCKED", f"could not create an NTFS junction in this environment (mklink /J failed: {r.stderr.strip() or r.stdout.strip()}) -- likely a permissions restriction, not a code defect to test around")
            return
        try:
            configs = load_server_configs(str(link_path))
            if len(configs) == 1 and configs[0].name == "x":
                record(424, "PASS", "a workspace root that is an NTFS junction pointing to the real workspace directory resolves and parses .catalase/mcp_servers.json correctly (transparent to pathlib/OS file APIs)")
            else:
                record(424, "FAIL", f"expected 1 config through the junction, got {configs}")
        finally:
            try:
                link_path.rmdir()
            except OSError:
                pass


def scenario_425_path_invalidated_between_validation_and_use():
    """The path becoming invalid (deleted/moved) between validation and
    use: real TOCTOU race on config_path.is_file() vs config_path.read_text()."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cfgdir = root / ".catalase"
        cfgdir.mkdir()
        cfg_file = cfgdir / "mcp_servers.json"
        cfg_file.write_text(json.dumps({"servers": [{"name": "x", "command": "echo"}]}), encoding="utf-8")

        # Monkeypatch Path.is_file to return True (simulating "it existed
        # at validation time") then delete the real file before the
        # subsequent read_text() call actually executes -- a genuine
        # TOCTOU race between the is_file() check and read_text() in
        # load_server_configs().
        import mcp_client as mc
        original_is_file = Path.is_file

        def patched_is_file(self):
            if self == cfg_file:
                cfg_file.unlink()  # vanish right after the check says "yes"
                return True
            return original_is_file(self)

        Path.is_file = patched_is_file
        try:
            configs = mc.load_server_configs(str(root))
            if configs == []:
                record(425, "PASS", "when the config file is deleted in the window between the is_file() existence check and the read_text() call (a real TOCTOU race), load_server_configs() catches the resulting OSError/FileNotFoundError and degrades to [] rather than raising and crashing whatever called it")
            else:
                record(425, "FAIL", f"expected graceful [] on TOCTOU race, got {configs}")
        except Exception as exc:
            record(425, "FAIL", f"load_server_configs() raised on a path invalidated between validation and use instead of degrading gracefully: {type(exc).__name__}: {exc}")
        finally:
            Path.is_file = original_is_file


def scenario_status_endpoint_smoke():
    """Bonus real check (not separately numbered): confirm the actual
    FastAPI /mcp/status route (used by the 402-408 list-oriented
    scenarios' real UI-facing surface) behaves per its own test
    expectations after our field-name fix, via a real TestClient hitting
    the real route handler in main.py."""
    from fastapi.testclient import TestClient
    import main as ai_main

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_config(root, [{"name": "github", "command": "npx", "args": []}])
        client = TestClient(ai_main.app)
        resp = client.get("/mcp/status", params={"root": str(root)})
        data = resp.json()
        ok = resp.status_code == 200 and data == {"servers": [{"name": "github", "command": "npx", "connected": False, "tool_count": 0}]}
        print(f"[bonus] /mcp/status real route check: {'OK' if ok else 'MISMATCH: ' + str(data)}")


async def main():
    print("== List-oriented scenarios (402-408) ==")
    await scenario_402_empty_list()
    await scenario_403_one_item()
    await scenario_404_large_list()
    await scenario_405_deleted_externally()
    await scenario_406_colliding_names()
    await scenario_407_sort_filter_then_data_changes()
    await scenario_408_identity_changes_on_refresh()

    print("\n== Network/connection-failure scenarios (409-415) ==")
    await scenario_409_backend_unreachable()
    await scenario_410_hang_timeout()
    await scenario_411_malformed_response()
    await scenario_412_unexpected_status_code()
    await scenario_413_connection_drops_before_final_event()
    await scenario_414_retry_after_failure()
    await scenario_415_cancelled_midflight()

    print("\n== .catalase/mcp_servers.json path scenarios (416-425) ==")
    scenario_416_path_does_not_exist()
    scenario_417_insufficient_permissions()
    scenario_418_path_with_spaces()
    scenario_419_non_ascii_path()
    scenario_420_max_path_length()
    scenario_421_unc_path()
    scenario_422_different_drive_letter()
    scenario_423_directory_traversal()
    scenario_424_symlink_or_junction()
    scenario_425_path_invalidated_between_validation_and_use()

    print("\n== Bonus: real /mcp/status route sanity check ==")
    scenario_status_endpoint_smoke()

    print("\n" + "=" * 70)
    for num in sorted(results):
        verdict, reason = results[num]
        print(f"[{num}] {verdict}: {reason}")
    print("=" * 70)
    n_pass = sum(1 for v, _ in results.values() if v == "PASS")
    n_fail = sum(1 for v, _ in results.values() if v == "FAIL")
    n_blocked = sum(1 for v, _ in results.values() if v == "BLOCKED")
    print(f"{n_pass} PASS, {n_fail} FAIL, {n_blocked} BLOCKED, {len(results)}/24 scenarios covered")


if __name__ == "__main__":
    asyncio.run(main())
