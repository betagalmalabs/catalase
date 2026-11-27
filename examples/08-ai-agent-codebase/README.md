# 08 — Build a FastAPI Service End-to-End with the Agent

![Agent building a service end-to-end](../../docs/media/gifs/demo-05-agent-codebase.gif)

**Goal:** Start with an empty folder and finish with a small working web service — built entirely by the AI agent while you watch and approve each step.

FastAPI is a popular Python tool for building small web services. A "web service" is a program that answers requests over the internet — for example, a request for a list of items, answered as a list in a format called JSON. You do not need to know Python for this example; the agent writes all the code.

## Before you start

1. **Install Catalase** (steps in [Example 04](../04-local-chat/)). You also need Python installed (from python.org) so the agent can run and test what it builds.

2. **Create an empty folder** anywhere on your computer. Name it something like `my-first-service`.

3. **Open it in Catalase** with **Open Folder**.

4. **Set the mode to Agent**, using the dropdown at the top of the chat panel. Agent mode can read files, write files, and run terminal commands. Set the dropdown right beside it to **"Ask only for risky changes"** — safe steps happen on their own, and risky ones (like installing packages) stop and wait for you to click **Accept**.

## Steps

1. **Ask the agent to build it.** Type this in the chat exactly as written:

   > Build a FastAPI app with a GET /items endpoint returning a list of 3 sample items. Add requirements.txt and a pytest test that asserts a 200 and 3 items.

   (A `requirements.txt` is a shopping list of Python packages the project needs. `pytest` is a tool that runs small automatic checks called tests.)

   As the agent works, each file it wants to create appears as a card with **Accept** and **Reject** buttons. Click **Accept** on each. After a file is written, the same card shows an **Undo** button that puts the file back the way it was.

2. **Install and run.** Type:

   > Install the requirements and run the tests. Fix anything that fails.

   The agent proposes terminal commands (like `pip install` and `pytest`) as cards. Read each one, then click **Accept**. You will see the command output appear in the terminal panel in the middle of the window.

3. **Add one more feature.** Type:

   > Add a GET /items/{id} that 404s on a missing id, with a test for both cases.

   ("404" is the standard answer for "not found." This teaches the service to say "not found" politely instead of crashing when someone asks for an item that does not exist.)

4. **See the service live.** Ask:

   > Start the server.

   Then open `http://localhost:8000/items` in your web browser. `localhost` means "this same computer." You should see your 3 items in JSON form.

## About Undo

Every **file** the agent writes has an **Undo** button on its card. One click restores the file — no git commands needed. Terminal commands (like the `pip install`) are not covered by Undo, so read those cards before accepting them.

## How do I know it worked?

- [ ] `main.py`, `requirements.txt`, and `test_main.py` exist in your folder
- [ ] The test run prints `passed`
- [ ] Opening `http://localhost:8000/items` in your browser shows 3 items
- [ ] You clicked **Undo** on one file change and saw it revert

## What's next

- [12 — MCP Server](../12-mcp-server/) — give the agent custom tools of your own
- [06 — Budget-Aware Agent](../06-budget-aware-agent/) — cap the cost while the agent works
