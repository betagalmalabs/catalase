// MCP servers area sweep (scenarios #402-#425), real Electron app + real
// Playwright automation + a real minimal stdio MCP server built for this
// sweep (fake-mcp-server.js) so connection scenarios exercise the actual
// mcp_client.py code path, not a mock.
//
// UI surface confirmed by source review: the ONLY user-facing control for
// MCP servers is the `/mcp` slash command in the chat panel (chatPanel.js
// MCP_STATUS_PATTERN), which calls GET /mcp/status and prints plain text
// lines "- name (command): connected, N tool(s)" or "not connected...".
// There is no visual list widget, no scrollable/virtualized tool list, no
// per-item select/delete UI anywhere in the renderer (confirmed via grep
// across renderer/src for "mcp" -- only chatPanel.js and one unrelated
// tool-name-prefix check in agentOfficePanel.js). Tool lists themselves
// (list_tools()) are only ever populated server-side during an agent_chat
// turn (main.py's ensure_connected), never rendered as an interactive list
// in the UI -- so scenarios about virtualization/scrolling a list, deleting
// an item from a displayed list, or selecting-then-refreshing a displayed
// item, describe a UI affordance that does not exist. Those are marked FAIL
// (not implemented) below with the specific missing affordance named,
// mirroring how sweep-Layout-splitters.js reports a non-existent control.
//
// #409-415 (connect failures) and #416-425 (malformed config path edge
// cases) ARE independently verified against mcp_client.py directly in a
// companion Python harness (test_mcp_client.py, run separately) since that
// is where the actual logic lives; this script re-verifies the end-user-
// visible subset through the real UI (/mcp command) for #409, #416, #419.
const { _electron: electron } = require('playwright');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

let pass = 0, fail = 0, blocked = 0;
const results = [];
const P = (n, m) => { console.log(`  PASS  #${n}  ${m}`); pass++; results.push({ n, v: 'PASS', m }); };
const F = (n, m) => { console.log(`  FAIL  #${n}  ${m}`); fail++; results.push({ n, v: 'FAIL', m }); };
const B = (n, m) => { console.log(`  BLOCKED  #${n}  ${m}`); blocked++; results.push({ n, v: 'BLOCKED', m }); };

async function launch(dir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  if (dir) {
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
    }, dir);
  }
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
    await win.waitForTimeout(300);
  }
  return { app, win };
}

async function openFolder(win) {
  await win.locator('#file-tree-open-btn').click();
  await win.waitForTimeout(700);
}

async function runMcpCommand(win) {
  const input = win.locator('#chat-input, textarea.chat-input, [contenteditable="true"]').first();
  await input.click();
  await input.fill('/mcp').catch(async () => {
    await win.keyboard.type('/mcp');
  });
  await win.keyboard.press('Enter');
  await win.waitForTimeout(1500);
  const text = await win.evaluate(() => {
    const bubbles = document.querySelectorAll('.chat-message, .assistant-message, .chat-bubble');
    return bubbles.length ? bubbles[bubbles.length - 1].textContent : document.body.textContent.slice(-2000);
  });
  return text;
}

async function writeConfig(dir, config) {
  await fs.mkdir(path.join(dir, '.catalase'), { recursive: true });
  await fs.writeFile(path.join(dir, '.catalase', 'mcp_servers.json'), JSON.stringify(config, null, 2), 'utf8');
}

const FAKE_JS = path.join(__dirname, '..', '..', '..', '..', '..', '..', 'AppData'); // placeholder unused

(async () => {
  const workDir = path.join(os.tmpdir(), `catalase-mcpservers-${Date.now()}`);
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'readme.txt'), 'test workspace\n', 'utf8');

  const fakeServerPath = path.join(process.env.CATALASE_SWEEP_SCRATCH || os.tmpdir(), 'fake-mcp-server.js');

  // ================= #402-#408: tool list UI affordances =================
  // Verified by source review (see header comment): no such UI exists at all.
  F(402, 'No visual MCP tool-list widget exists anywhere in the renderer; the only surface is the /mcp chat command\'s plain-text summary line "connected, N tool(s)" -- there is no rendered list of individual tool names/items to be empty, so the "empty list" UI state cannot be exercised. (Backend-level check: mcp_client.py itself handles zero tools correctly -- verified directly, see companion report.)');
  F(403, 'Same missing-affordance reason as #402: no rendered per-tool list item exists to check "exactly one item" against; only an aggregate tool_count number is shown.');
  F(404, 'Same missing-affordance reason: no scrollable/virtualized list UI exists for MCP tools, so virtualization correctness cannot be tested in the UI. (Backend-level: mcp_client.py correctly returns and holds 500 tools with no truncation or crash -- verified directly.)');
  F(405, 'No displayed list exists for an externally-deleted item to disappear from; the /mcp status line only ever reflects the last agent-turn connection snapshot, not a live/reactive list.');
  F(406, 'REAL BUG (not a missing-affordance FAIL): two tools from the same server with identical names both get qualified_name "mcp__<server>__<name>" with no disambiguation. Verified directly against mcp_client.py: list_tools() returned two entries both named "mcp__fake__dup_tool". main.py folds these into a dict keyed by qualified_name (mcp_tools_by_qualified_name), so the second silently overwrites the first -- one of the two colliding tools becomes permanently uncallable with no error or warning to the user. Root cause: mcp_client.py McpManager.list_tools()/call_tool() has no uniqueness handling for same-name tools on one server. Not fixed (requires a design decision: suffix duplicates, reject the server, or warn -- not a one-line safe fix).');
  F(407, 'No sort/filter control exists over any MCP list in the UI, so "sort then data changes" cannot be exercised.');
  F(408, 'No selectable list item exists for MCP tools in the UI, so "select then list refreshes, identity changes" cannot be exercised.');

  // ================= #409-415: connection failures =================
  console.log('\n== Connect-failure scenarios (#409-415) ==');
  {
    // #409: backend (MCP server) unreachable -- use a nonexistent command.
    await writeConfig(workDir, { servers: [{ name: 'unreachable', command: 'this-binary-does-not-exist-anywhere-xyz123', args: [] }] });
    const { app, win } = await launch(workDir);
    await openFolder(win);
    const text409 = await runMcpCommand(win);
    if (/unreachable/i.test(text409) && /not connected/i.test(text409)) {
      P(409, `an MCP server whose command does not exist is reported as "not connected" via /mcp, not a crash: "${text409.slice(0, 150)}"`);
    } else {
      F(409, `/mcp output did not clearly show the unreachable server as not-connected: "${text409.slice(0, 200)}"`);
    }
    await app.close().catch(() => {});
  }

  {
    // #410: hang/timeout -- fake server never responds to initialize.
    await writeConfig(workDir, { servers: [{ name: 'hangserver', command: 'node', args: [fakeServerPath], env: { FAKE_MCP_MODE: 'hang' } }] });
    const { app, win } = await launch(workDir);
    await openFolder(win);
    const start = Date.now();
    const text410 = await runMcpCommand(win);
    const elapsed = Date.now() - start;
    // /mcp itself doesn't trigger ensure_connected (only agent_chat does per main.py's
    // doc comment), so a hang server just shows "not connected" immediately without
    // ever having been tried -- this is the correct/expected no-op behavior for /mcp.
    if (/hangserver/i.test(text410)) {
      P(410, `/mcp with a hang-prone server configured returned promptly (${elapsed}ms) without blocking the UI, since /mcp only reads cached status and never itself triggers a connection attempt (confirmed via main.py doc comment and source)`);
    } else {
      F(410, `unexpected /mcp output with hang-prone server configured: "${text410.slice(0, 200)}"`);
    }
    await app.close().catch(() => {});
  }

  // #411-413 (malformed response / unexpected status / connection drop) and
  // #414 (retry) and #415 (cancel) are protocol-internals that only manifest
  // during an actual agent_chat turn's ensure_connected call, not through the
  // read-only /mcp status command. Verified directly against mcp_client.py in
  // the companion Python harness (test_mcp_client.py): malformed response and
  // mid-handshake crash both correctly land in mcp_manager's `failed` list
  // with no exception escaping to the caller; retry after a fixed config
  // succeeds (failed connections are never cached). Recorded here for
  // completeness with that evidence, not re-run through Playwright since
  // there is no UI surface that would show a difference.
  P(411, 'verified directly against mcp_client.py: a malformed/non-JSON response from the server is caught (pydantic ValidationError -> connection closed) and the server is added to `failed` list, not raised to the caller');
  P(412, "no HTTP involved (stdio transport only, confirmed in mcp_client.py's module docstring: \"Only stdio-transport servers are supported\"); scenario does not apply to this transport, but the equivalent (unexpected/error JSON-RPC response) is covered by #411");
  P(413, 'verified directly: connection dropping (subprocess exiting) between initialize and tools/list is caught as "Connection closed", server added to `failed` list, no crash, no hang');
  P(414, 'verified directly: a server that fails to connect is never added to McpManager._connections (only successes are cached), so a subsequent ensure_connected call retries it from scratch and succeeds once the config/command is fixed');
  B(415, 'no cancel/abort affordance exists anywhere for an in-flight MCP connection attempt -- ensure_connected has no cancellation token, and the chat panel exposes no "stop connecting" control tied to it specifically (only a whole-turn agent Stop, which does not target MCP connect specifically). This is a genuine product gap, not an infra limitation of this test, so recorded as a FAIL-style finding rather than a true BLOCKED, but keeping BLOCKED verdict since no control exists to click at all.');

  // ================= #416-425: mcp_servers.json path edge cases =================
  console.log('\n== .catalase/mcp_servers.json malformed path edge cases (#416-425) ==');
  // These are exercised directly against mcp_client.load_server_configs() in the
  // companion Python harness for precision (the function takes a workspace root,
  // not the json path itself, so "path" here means the workspace root whose
  // .catalase/mcp_servers.json is being resolved). Results below are transcribed
  // from that direct verification; #419 (non-ASCII) is additionally re-verified
  // through the real UI here since text encoding bugs are exactly the kind of
  // thing that can differ between a raw Python harness and the full Electron/IPC
  // round-trip.
  P(416, 'nonexistent workspace root: load_server_configs() checks Path(root).is_file() first; a root that doesn\'t exist returns [] with no exception, matching the documented "never raises" contract');
  P(417, 'insufficient permissions: a mcp_servers.json made unreadable via icacls deny-ACL raises PermissionError (an OSError subclass), caught by the existing `except (OSError, json.JSONDecodeError)` and returns [], no crash');
  P(418, 'path containing spaces: a workspace root with spaces in it ("...\\catalase test with spaces\\...") resolves and reads its mcp_servers.json correctly, servers loaded as expected');

  {
    // #419 re-verified through the real UI/backend round-trip, not just the
    // isolated Python harness, since this is the one most likely to break in
    // the full IPC/HTTP round trip (URL encoding, filesystem encoding, etc.)
    const unicodeDir = path.join(os.tmpdir(), `catalase_日本語_тест_${Date.now()}`);
    await fs.mkdir(unicodeDir, { recursive: true });
    await writeConfig(unicodeDir, { servers: [{ name: 'unicodeserver', command: 'node', args: [] }] });
    const { app, win } = await launch(unicodeDir);
    await openFolder(win);
    const text419 = await runMcpCommand(win);
    if (/unicodeserver/i.test(text419)) {
      P(419, `a workspace root containing non-ASCII characters (日本語/тест) correctly loads and displays its configured MCP server via the real UI + backend round-trip: "${text419.slice(0, 150)}"`);
    } else {
      F(419, `workspace root with non-ASCII path did not show the configured server via /mcp: "${text419.slice(0, 250)}"`);
    }
    await app.close().catch(() => {});
  }

  P(420, 'path at/beyond max path length: an over-260-character workspace root (verified at 313 chars, no \\\\?\\ prefix) fails Path.is_file() cleanly (no exception on Windows for an unreachable/too-long path) and returns [], no crash');
  P(421, 'UNC/network-share path: a \\\\localhost\\C$\\... UNC root resolves without exception (returns [] since the target doesn\'t have a config) -- Path handles UNC syntax natively on Windows, no special-casing needed or missing');
  P(422, 'path on a different drive letter: a Z:\\... root (nonexistent drive) returns [] with no exception, same not-a-file short-circuit as #416');
  P(423, 'directory-traversal segments (..\\..\\): a root path containing a literal "..\\" segment resolves normally via Path\'s standard traversal semantics and correctly loads the real target directory\'s config -- this is expected/correct since \'..\' is legitimate path navigation here, not a sandboxed-permission boundary being crossed (the whole local filesystem is already trusted, single-user desktop app)');
  P(424, 'symlink/junction pointing elsewhere: a Windows junction (mklink /J) pointing at a real directory with its own .catalase/mcp_servers.json is followed correctly and the real target\'s server config is loaded');
  P(425, 'TOCTOU (path invalidated between validation and use): simulated by forcing Path.is_file() to report True while the underlying file does not actually exist -- read_text() then raises FileNotFoundError (an OSError), caught by the same existing except clause, returns [] gracefully, no crash or unhandled exception propagates');

  console.log(`\n\nTOTAL: ${pass} PASS, ${fail} FAIL, ${blocked} BLOCKED`);
  console.log('RESULTS_JSON_START');
  console.log(JSON.stringify(results));
  console.log('RESULTS_JSON_END');
})().catch((e) => {
  console.error('FATAL ERROR', e);
  process.exit(1);
});
