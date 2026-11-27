# 12 — Give the Agent a Custom DB-Query Tool via MCP

![Agent calling a custom MCP tool](../../docs/media/gifs/demo-09-mcp.gif)

**Goal:** Teach Catalase's agent a brand-new skill — looking up tasks in a real to-do database — and then ask it "What's overdue?" and get a true answer, based on real data instead of a guess.

Normally an AI can only guess what is in your files. MCP (Model Context Protocol) is a standard way to hand the AI real tools — small programs it can actually run. This example registers a tiny "tasks database" tool, and the agent uses it like a built-in feature.

## Before you start

1. **Install Catalase** (steps in [Example 04](../04-local-chat/)) and **Python** (from python.org).

2. **Install the MCP library.** Open a terminal (on Windows: press Start, type `PowerShell`, press Enter) and run:

   ```
   pip install mcp
   ```

3. **Look at the example tool.** Open [`example-server.py`](example-server.py) in this folder. It is a small program that keeps a to-do list in a real database file (SQLite — a database stored in a single file, `tasks.db`). It offers the agent three tools:

   - `list_tasks(status)` — list tasks that are `open`, `done`, or `all`
   - `add_task(title, due)` — add a task with a title and a due date
   - `overdue_tasks()` — list open tasks past their due date

## Steps

1. **Test the server once.** In the terminal, from this example's folder, run:

   ```
   python example-server.py
   ```

   It will start and then appear to hang — that is correct. It waits for instructions (this is how MCP servers work). Press Ctrl+C to stop it. Catalase will start it on its own from now on.

2. **Register it in Catalase.** Open **Settings**, go to **MCP Servers**, and add a new entry with this config (replace `<absolute-path>` with the full path to this folder on your computer — for example `D:\Project\...\examples\09-mcp-server`):

   ```json
   {
     "command": "python",
     "args": ["<absolute-path>/examples/09-mcp-server/example-server.py"]
   }
   ```

3. **Confirm it connected.** The server should show as connected in Settings. Its three tools now appear in the agent's toolset.

4. **Seed some data.** In Catalase, set the mode dropdown at the top of the chat panel to **Agent**. Then type:

   > Add three tasks: 'ship alpha' due 2026-01-01, 'write docs' due 2027-06-01, 'fix bug' due 2026-02-01.

   Each `add_task` appears as a card with **Accept** and **Reject** buttons, exactly like the agent's file edits. Click **Accept** on each.

5. **Ask the question that needed a tool.** Type:

   > What's overdue?

   The agent calls the `overdue_tasks` tool, you accept it, and the answer comes from a real query against `tasks.db` — not from the model's imagination.

## Build your own

The registration above is just a local JSON config — a plain settings file, always open and editable by you. To make your own tool, copy `example-server.py`, change or add functions marked with `@mcp.tool()`, and point Catalase at your copy. Any Python function becomes something the agent can call, with the same Accept/Reject approval flow.

## How do I know it worked?

- [ ] The server shows as connected in **Settings → MCP Servers**
- [ ] The agent proposed real `add_task` tool calls (with Accept cards), not just text
- [ ] "What's overdue?" returned real results from your seeded tasks
- [ ] A file called `tasks.db` now exists with your rows in it

## What's next

- [08 — AI Agent on a Codebase](../08-ai-agent-codebase/) — the agent's approval flow, up close
- [13 — VS Code Extension](../13-vscode-extension/) — the same backend, inside VS Code
