# 05 — Onboard to a Legacy File with Your Claude Subscription

![Code explain with a cloud subscription](../../docs/media/gifs/demo-02-code-explain.gif)

**Goal:** Take one old, confusing code file and walk away with written notes that explain it — using the Claude subscription you may already have, at no extra cost.

"Legacy" code is old code that still works but that nobody fully understands anymore. Every team has at least one file like this. In this example, you ask a strong cloud AI to explain it and write the notes for you.

## How the billing works

Catalase never sees your password or your credit card. You sign in to Claude using Anthropic's own tool (called a CLI — a command-line program you type commands into), and Catalase just talks to that tool. Your subscription pays for the AI, so the cost meter in Catalase shows **$0.00 (subscription)**.

If you do not have a Claude subscription, this still works with GitHub Copilot, ChatGPT Plus, or Google AI subscriptions — see "Other subscriptions" below.

## Before you start

1. **Install Catalase** (see [Example 04](../04-local-chat/) for the installer steps).

2. **Install the Claude CLI and sign in.** Open a terminal (on Windows: press Start, type `PowerShell`, press Enter) and run these two commands, one at a time:

   ```
   npm install -g @anthropic-ai/claude-code
   ```

   ```
   claude login
   ```

   (`npm` is a tool that installs programs made for Node.js. It comes with Node.js, which you can get from nodejs.org if you do not have it. A browser window opens during `claude login` so you can sign in to your Claude account.)

3. **Connect it in Catalase.** Open **Settings**, go to the subscription sign-in section, and confirm Claude is detected. Then open the model picker dropdown at the top of the chat panel and pick **Claude**. The picker groups models into Local (Ollama), Cloud API key, and Subscription — choose the Claude entry under Subscription.

## Steps

1. **Open the project** with **Open Folder**, and click the confusing file in the Explorer on the left.

2. **Select the worst part.** Click and drag to highlight the function you find most confusing.

3. **Right-click it** and choose **Explain Selection**. Catalase sends that exact chunk of code to Claude and explains it in the chat panel.

4. **Ask about hidden assumptions.** Type in the chat:

   > What assumptions does this file rely on that aren't checked in code? What breaks if they're violated?

5. **Ask where a safe change would go.** Type:

   > If I had to add a feature here, where's the safest place to start and what should I not touch?

6. **Ask for the notes.** Type:

   > Summarize everything above into a NOTES.md I can commit for the next person.

7. **Save the notes yourself.** Chat answers never change your files — that is the point of this example. Create a new file called `NOTES.md` in your project (right-click in the Explorer, choose New File), and copy the answer into it. Save.

## Other subscriptions

These work the same way: install the CLI, run its login command, pick it in the model picker.

| Subscription | CLI to install |
|------|----------------|
| Claude Pro/Max | `npm install -g @anthropic-ai/claude-code` |
| GitHub Copilot | `npm install -g @github/copilot` |
| ChatGPT Plus/Pro | `npm install -g @openai/codex` |
| Google AI Pro/Ultra | `npm install -g @google/gemini-cli` |

A note on reliability: Claude Pro/Max is the most tested path in Catalase. The others are wired up from each vendor's own documentation and have had less testing, so they may need more patience.

## How do I know it worked?

- [ ] `NOTES.md` exists in your project and explains what the file does and its traps
- [ ] The cost meter reads **$0.00 (subscription)** — your Claude plan paid, not your wallet

## What's next

- [06 — Budget-Aware Agent](../06-budget-aware-agent/) — set a hard spending cap for pay-per-use API keys
- [10 — Multi-Model Workflow](../10-multi-model-workflow/) — plan with Claude, execute with the free local model
