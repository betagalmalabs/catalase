# 07 — Add a Feature via Plan → Approve → Execute

![Plan mode: propose, approve, execute](../../docs/media/gifs/demo-04-plan-execute.gif)

**Goal:** Add a small but real feature to a program — without letting the AI touch anything until it has shown you a written plan first and you have approved it.

The feature is a "health endpoint." An "endpoint" is a web address your program answers at, like a question it can respond to. A health endpoint is one that simply answers "I'm OK" so you can check the program is alive.

## Before you start

1. **Install Catalase** (steps in [Example 04](../04-local-chat/)).

2. **Open a folder** in Catalase with **Open Folder**. Any small Python or Node.js project works. An empty-ish folder is fine too.

3. **Pick a model** in the model picker at the top of the chat panel. Your local Ollama model works and costs nothing.

## Steps

1. **Set the mode to Plan.** Use the dropdown at the top of the chat panel and choose **Plan**. Plan mode cannot change anything — it can only write a plan in a special read-only tab.

2. **Ask for the feature.** Type this in the chat:

   > Add a GET /health endpoint that returns {status: 'ok'} and a test that asserts a 200. Give me a short numbered plan first.

3. **Read the plan.** Catalase opens the plan in a read-only tab. Nothing has been created or changed yet. If you do not like the plan, change your prompt and ask again — trying ideas at this stage is free, because nothing has happened yet.

4. **Click "Execute plan".** Only now does the AI start working. As it works, each file change appears as a card in the chat with **Accept** and **Reject** buttons. Click **Accept** on each one (or set the second dropdown to "Ask only for risky changes" so safe steps go through automatically).

5. **Run the test.** After the files are accepted, ask the agent:

   > Run the test and show me the result.

   Approve the command when the card appears. A passing test prints something like `1 passed`.

## The three carefulness levels

The dropdown next to Agent mode controls how much the AI asks before acting:

| Setting | What happens |
|------|-----------|
| **Ask before every change** | Stops and waits for your **Accept** on everything |
| **Ask only for risky changes** | Safe actions run on their own; risky ones wait for you |
| **Don't ask — make changes right away** | Everything happens immediately |

A fourth mode, **Plan**, is what you used above: nothing runs until you click "Execute plan".

## About Undo

Every **file** change the agent makes has an **Undo** button on its card. One click puts the file back exactly as it was — no git knowledge needed. One honest limit: Undo covers file changes only. Terminal commands the agent runs (like installing packages) cannot be undone by that button, so look at those cards before accepting them.

## How do I know it worked?

- [ ] You read a plan in a read-only tab before any file changed
- [ ] The endpoint and test files exist and the test passes
- [ ] You clicked **Undo** on one change and watched the file go back, then re-accepted it

## What's next

- [08 — AI Agent on a Codebase](../08-ai-agent-codebase/) — the full read/write/run loop without Plan mode
- [10 — Multi-Model Workflow](../10-multi-model-workflow/) — plan with a cloud model, execute with the local one
