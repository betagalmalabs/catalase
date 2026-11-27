# 13 — Understand Confusing Code Without Leaving VS Code

![Catalase chat inside VS Code](../../docs/media/gifs/demo-10-vscode.gif)

**Goal:** Keep using VS Code exactly as you do now, but add Catalase's AI chat to it — highlight any piece of code, right-click, and get an explanation right in your editor's sidebar.

VS Code is the most popular code editor. Catalase ships an extension (a plug-in) that adds its chat panel to VS Code. One thing to know up front: this extension is for **chatting and explaining only**. It can answer questions about your code and explain anything you select — it does not edit files, run commands, or act as an agent. You stay in control of every edit; the extension just helps you understand.

## Before you start

1. **Have VS Code installed** (from code.visualstudio.com).

2. **Install Catalase's backend and run it.** The extension is a thin client — a small front end that needs the main Catalase engine running separately. In a terminal (on Windows: press Start, type `PowerShell`, press Enter), from the Catalase project folder, run:

   ```bash
   cd packages/ai-backend
   python -m uvicorn main:app --host 127.0.0.1 --port 7432
   ```

   (`uvicorn` is a small program that serves the backend so other apps can talk to it. `127.0.0.1` means "this computer only," and `7432` is the door number it listens on.) Full backend setup — Python 3.12, `pip install -r requirements.txt`, and optionally Ollama running locally — is in the [root README](../../README.md).

   Leave this terminal window open while you use the extension.

## Install the extension

1. **Get the extension file.** Build or grab `apps/vscode-extension/catalase-vscode-0.0.1.vsix` (a `.vsix` file is a packaged VS Code extension).

2. **Install it.** In VS Code, open the Extensions panel (the four-squares icon on the left), click the **⋯** menu at the top, choose **Install from VSIX…**, and pick that file.

3. **Open Catalase.** Click the **Catalase** icon in VS Code's left-hand Activity Bar. It connects to the backend running on `ws://localhost:7432` — the little status should show connected.

## Steps

1. **Open a project** in VS Code, the normal way.

2. **Select the confusing part.** Click and drag to highlight a function you do not understand.

3. **Right-click the selection** and choose **Catalase: Explain Selection**. The extension sends that exact chunk of code — with its file name and line numbers — to the AI, and the explanation appears in the Catalase panel.

4. **Keep asking.** Type follow-up questions in the panel, like:

   > This throws on empty input. Why, and what's the minimal fix?

   The AI explains the problem and suggests a fix. You make the edit yourself — the extension never touches your files.

5. **Verify your own edit.** Run your tests from VS Code's own terminal, as you normally would.

## Settings

| Setting | Default | Purpose |
|---------|---------|---------|
| `catalase.backendUrl` | `ws://127.0.0.1:7432` | WebSocket endpoint |
| `catalase.backendHttpUrl` | `http://127.0.0.1:7432` | HTTP endpoint |
| `catalase.defaultModel` | (local) | Model to select on connect |

## Why share the backend

The desktop app and the VS Code extension talk to the same engine. Model routing, the session budget, and privacy settings live in that backend — so the AI behaves the same no matter which editor you opened it from.

## How do I know it worked?

- [ ] The Catalase panel in VS Code shows connected (with the backend terminal still running)
- [ ] Explain Selection produced a real explanation of your highlighted code
- [ ] Your follow-up questions got answers in the same panel
- [ ] Every change to your code was made by you, by hand — the extension only talked

## What's next

- [04 — Local Chat](../04-local-chat/) — the local-model basics the extension reuses
- [12 — MCP Server](../12-mcp-server/) — custom tools on the same shared backend
