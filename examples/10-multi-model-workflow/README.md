# 10 — Migrate a Module: Cloud Plans, Local Executes

![Switching models mid-workflow](../../docs/media/gifs/demo-07-multi-model.gif)

**Goal:** Use two different AI models on one job: a smart cloud model designs the plan (costing a few cents), and the free local model does the actual file edits (costing $0.00).

"Migrate" means moving your code from one tool to another. In this example we move a file from `requests` to `httpx` — two Python libraries that do the same job (talking to the internet) in slightly different ways. You can follow along with any similar swap, or just watch how the two-model workflow feels.

## Before you start

1. **Install Catalase** and the local model (steps in [Example 04](../04-local-chat/)).

2. **Pick your cloud model for planning.** Easiest: a Claude subscription (setup in [Example 05](../05-code-explain/)). Or an API key in **Settings → API Keys** (setup in [Example 06](../06-budget-aware-agent/)).

3. **Open the project** that has the file you want to migrate, with **Open Folder**.

## Steps

1. **Plan with the smart model.** In the model picker at the top of the chat panel, pick your cloud model. Then set the mode dropdown to **Plan**. Type:

   > Plan a migration of http_client.py from requests to httpx. List every call that changes, the gotchas, and the order to do it in. Don't change anything yet.

   ("Gotchas" are traps — small differences between the two libraries that break code if you miss them.)

2. **Read the plan.** It opens in a read-only tab, and nothing has changed. If it misses something, sharpen your prompt and ask again — retries at this stage cost almost nothing because no work has happened yet.

3. **Switch to the local model.** Open the model picker at the top of the chat panel again. It groups models into Local (Ollama), Cloud API key, and Subscription. Pick your **Ollama** model — for example, `qwen2.5-coder:1.5b`. This is the switch shown in the GIF above.

4. **Execute locally.** Change the mode dropdown to **Agent**, and set the dropdown beside it to **"Ask only for risky changes"**. Then type:

   > Execute the migration plan above, one step at a time. Run the tests after each step.

   The local model now edits the files. Accept each file card, and approve any test commands it proposes.

## Why split the job this way

- **Planning** rewards a strong model — understanding a whole file and spotting traps is the hard part, and a few cents buys that quality.
- **Execution** is mostly typing — edit this file, run that command. The local model does it fine, for free.

The result: strong-model decisions at a small fraction of strong-model cost.

## Make it cheaper still

Pair this with [06 — Budget-Aware Agent](../06-budget-aware-agent/): set a session cap so the planning step can never run away, and Catalase automatically drops to the local model at 100%.

## How do I know it worked?

- [ ] A cloud-written plan exists in a read-only tab, and you approved it
- [ ] You switched the model picker to your Ollama model before any file was edited
- [ ] The tests pass after the migration
- [ ] Most of the small cost came from the planning step, not the execution

## What's next

- [07 — Plan Then Execute](../07-plan-then-execute/) — the plan/approve mechanics in detail
- [08 — AI Agent on a Codebase](../08-ai-agent-codebase/) — the execution loop up close
