# Example 02: MCP setup

Connect a local MCP (Model Context Protocol) server to Catalase and check that the agent can see its tools.
The server here is a short Python script with two harmless tools. Nothing leaves your machine.

- **Offline.** Standard library only, Python 3.8+. No packages to install, no accounts.
- **Any model.** Connecting the server does not involve a model at all. Calling its tools from the agent
  needs a model that supports tool calling; see "Try it" below.
- **4 files.** `server.py`, `smoke_test.py`, `.catalase/mcp_servers.json`, this README.

## 1. Check the server on its own

```
cd examples/02-mcp-setup
python smoke_test.py
```

Expected: `ok: tools ['add_numbers', 'reverse_text'] | 2+3 = 5 | reverse('abc') = cba`.
Use `python3` or `py` if `python` is not your command.

## 2. Point Catalase at it

Catalase reads MCP servers from `.catalase/mcp_servers.json` in the folder you have open.

1. Open `examples/02-mcp-setup` as your project folder.
2. Edit `.catalase/mcp_servers.json` and replace `/ABSOLUTE/PATH/TO` with the real full path to this folder
   (for example `C:\\Users\\you\\code\\catalase\\examples\\02-mcp-setup\\server.py` on Windows, with doubled
   backslashes in JSON, or forward slashes).
3. If `python` is not on your PATH under that name, change `"command"` to what works on your machine
   (`python3`, `py`, or a full path to the interpreter).
4. Restart the Catalase window or reopen the folder so the file is read again.

Use an absolute path in `args`. A relative path is resolved from wherever the backend was started, which
is not reliable.

## 3. Check the connection

In chat, run `/mcp`. It lists configured servers and whether each connected. You should see `demo-tools`
connected with two tools. This step needs no model.

If it did not connect, check, in order: the path in `args`, that `command` runs in a terminal, that the JSON
is valid (a malformed file is treated as "no servers configured"), and that you reopened the folder.

## 4. Try it (needs a tool-calling model)

Switch to Agent mode and ask something like: "Use the `add_numbers` tool to add 17 and 25."
Models differ a lot here. A capable cloud or large local model will usually call the tool. A small local
model may answer from its own head instead, or format the call wrongly. That is a model limit, not a setup
problem: if `/mcp` shows the server connected, the setup is right.

## Things to know

- Only stdio servers are supported: Catalase starts the command itself. Remote (HTTP/SSE) servers are not.
- Each tool call has a time limit of about 30 seconds.
- If one server offers two tools with the same name, one becomes uncallable.
- There is no screen for managing MCP tools yet; the file is the configuration.
- Secrets: the `"env"` block is passed to the server process. Do not commit real tokens to a repository.
- The server runs with your user's permissions. Only add servers you trust.

## Adapting it

Copy the entry in `mcp_servers.json` to add more servers; each needs a unique `"name"`. A typical
third-party entry uses `"command": "npx"` with `"args": ["-y", "<package>"]`, which does need network
access and Node.js the first time it runs.
