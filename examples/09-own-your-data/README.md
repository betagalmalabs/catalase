# 09 — Audit a Private Codebase with Local-Only Mode On

![Local-only mode: chat requests stay on the machine](../../docs/media/gifs/demo-06-privacy.gif)

**Goal:** Have Catalase review a private codebase for security problems — with a switch turned on that forbids your chat requests from going to any cloud AI, so not one byte of your code ever leaves your computer.

An "audit" is a careful review looking for problems. "Proprietary" means code you are not allowed to share — company code, client code, anything with secrets in it. This is where a local-only AI shines: the review happens on your machine.

## Before you start

1. **Install Catalase** and **Ollama** (steps in [Example 04](../04-local-chat/)), including the default model:

   ```
   ollama pull qwen2.5-coder:1.5b
   ```

   Want a stronger reviewer and have a powerful computer? Open the **Marketplace** in Catalase's toolbar — it shows which models will actually fit your machine — and pull a bigger one from there.

2. **Turn on Local-only mode.** Open **Settings**, go to **Privacy**, and enable **Local-only mode**. This is not just a toggle in the screen — it is enforced by Catalase's backend (the program that does the actual work), so chat requests cannot be sent to any cloud provider while it is on.

   One honest detail: this enforcement covers the **chat** path. With Local-only mode on, use Chat mode for your review, as in the steps below.

## Steps

1. **Open the private project** with **Open Folder**.

2. **Set the mode to Chat** in the dropdown at the top of the chat panel. Chat mode answers questions and never changes files — perfect for a read-only review.

3. **Ask for a security scan.** Type:

   > Review this folder for obvious security issues — injection, unvalidated input, secrets in code — and list them with file and line references.

   ("Injection" means sneaking dangerous text into a program through its inputs. "Unvalidated input" means the program trusts whatever users type. "Secrets in code" means passwords written directly into files.)

4. **Ask about swallowed errors.** Type:

   > Where does this code swallow errors or assume success? List the spots.

   ("Swallowing errors" means the program hits a problem and quietly ignores it instead of telling anyone — a common source of hidden bugs.)

5. **Ask for the summary.** Type:

   > Summarize into an audit: findings grouped by severity, each with a file, line, and a one-line fix suggestion.

6. **Save the report yourself.** Chat mode never writes files. Create a new file called `AUDIT.md` in your project (right-click in the Explorer, choose New File), and paste the answer in. Now the report lives with the code.

Every answer was generated on your machine. The cost meter stays at **$0.00**.

## The honest tradeoff

Local models are smaller than the big cloud models. For the hardest questions, a cloud model may do better — see [10 — Multi-Model Workflow](../10-multi-model-workflow/) if you ever want to mix them. For a first pass over a private codebase, though, the local model works well, and the review runs without touching the internet.

## How do I know it worked?

- [ ] `AUDIT.md` exists in your project with grouped findings
- [ ] Local-only mode was on the whole time (check **Settings → Privacy** to confirm)
- [ ] The cost meter never moved off **$0.00**
- [ ] Your Wi-Fi could have been off. Nothing was uploaded.

## What's next

- [04 — Local Chat](../04-local-chat/) — the free local baseline, without the privacy switch
- [06 — Budget-Aware Agent](../06-budget-aware-agent/) — meter cloud use on days you allow it
