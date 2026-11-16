# Catalase Roadmap

Last updated 2026-11-15.

Catalase is a local-first AI code editor: models run on the user's machine by default, and a cloud model is used only when the user chooses one. This roadmap says what has shipped, what is being built now, what comes next, and what is still being evaluated. Open work is written as checkboxes so it can be picked up directly.

The harness design, research and step ledger are in `docs/harness-build-plan.md` on branch `harness`. Test ids such as UT-01, IT-05, E2E-03, PT-01 and UX-06 come from the original product specification. The current version is 0.0.6-alpha.2.

## At a glance

| Stage | Status |
|---|---|
| Editor, chat, agent mode, local and cloud models, memory, cost control | Shipped (section 1) |
| Harness | First slice built and tested at the backend on branch `harness`, not merged to `master` (section 2) |
| MVP launch | Shipped unsigned on Windows and Linux. Open: signing, macOS, complete test suites, public launch (section 3) |
| MVP+ | Partly shipped. The rest is section 4 |
| Rust backend and an embedded router | Under evaluation, no code (section 5) |

## 1. Shipped

Catalase is a lightweight Electron + Monaco shell built from scratch (`apps/desktop/`) with a Python AI backend (`packages/ai-backend/`). It is not a fork of `microsoft/vscode`: a fork was tried and abandoned because the upstream bundles proprietary, subscription-gated agent code as core platform code. `CONTRIBUTING.md` has the rationale.

### Editor

| Area | What is built | Known limits |
|---|---|---|
| Code editor | Monaco with multi-tab buffers, open/save, diff viewer, LSP diagnostics and hover | LSP covers Python (pyright) only; other language servers follow the same pattern and are not yet added |
| Terminal | Integrated terminal (`node-pty` + xterm.js) with interactive-prompt detection | |
| Files and git | Lazy file tree with git status markers; stage, commit, diff and branch panel; native menu bar; unsaved-changes guard | |
| Repo map | Tree-sitter index of files, symbols and imports in SQLite, built on folder open and refreshed on save; ranked symbol search | Python, JS and TS only, of a 25-language target. Search is substring over symbols, not semantic. Stops at 10,000 files |
| Settings | Accounts and keys, editor, privacy, budget, history, model routing, local models, coding plans | Keybindings are view-only |

### AI features

| Area | What is built | Known limits |
|---|---|---|
| Chat | Streaming chat with clickable `file.ext:NNN` references, task modes, image attachment, side questions (`/btw`), `@` file mentions, `Alt+K` code references | Image attachment does not reach agent mode |
| Inline suggestions | Ghost-text completion against a local model (default `qwen2.5-coder:1.5b`) | Local-only by construction. The 200 ms target is not met on CPU-only hardware (see 3.1) |
| Agent mode | Tool calling (read, write, list, shell) confined to the workspace, with a Chat / Agent / Plan mode selector and three permission levels (Ask before every change, Ask only for risky changes, Don't ask). Per-action undo for file writes | Plan text cannot be edited before execution. Undo covers single writes, not a whole turn |
| Models | Model selector grouped by cloud, subscription and local; per-task model overrides; fallback across providers on rate limits and outages | |
| Routing | Rules-based classifier (REALTIME / STANDARD / ADVANCED / EXPERT) used when the model is set to Auto | Rules only, no ML. An explicit model pick always wins |
| Providers | API keys for Anthropic, OpenAI, Google, Zhipu and OpenRouter, stored in the OS keychain. Subscription CLIs (Claude Code, Copilot, Codex, Gemini, Qwen, Amazon Q, opencode) driven as subprocesses | Catalase never reads or stores subscription credentials |
| Local models | Ollama detection, in-app model pull, and a Marketplace catalog with per-machine hardware-fit labels | A llama.cpp layer-by-layer backend exists but has not been run end to end |
| Memory | Per-workspace conversation history with a resume banner; typed `/remember` records injected by keyword relevance; export in a `CLAUDE.md`-compatible format | Relevance is keyword overlap, not embeddings |
| Visual Context Memory | Workspace snapshots (PNG, JSON, TXT) with a dismissible restore banner | Experimental |
| Cost control | Always-visible cost meter, server-enforced session cap that switches to a local model, one warning at 80% | Agent mode is not metered (see H11) |
| Privacy | Local-only mode enforced on the server and verified for zero network calls | |
| Git assistance | AI commit messages, PR descriptions and diff explanations | |
| Activity dashboard | Live panel of what the AI backend is doing | View-only, not persisted |

### Distribution

- Unsigned installers for Windows (`.exe`) and Linux (`.AppImage`, `.deb`), with the backend bundled so no Python is needed.
- A VS Code extension (`apps/vscode-extension`) that connects to the same backend, packaged for sideloading.
- CI on every push (lint, backend tests, extension build, renderer build with a smoke test, secret scan) and a release workflow that builds installers on tag.
- Headless Electron and Playwright test harnesses for the desktop app.

## 2. Now: the harness

Until this work, Catalase sent the model the user's message with no system prompt, and the same text whatever the model. The harness is the layer between what the user types and what the model receives.

**Status:** steps H01 to H07 are built and tested at the backend, committed on branch `harness` (9e2bd2d, 2026-11-13) and not merged to `master`. No real model has run through it, and its Settings section has never been opened in the running app. The design, research and evidence are in `docs/harness-build-plan.md` on that branch.

### 2.1 What it does

1. **A system prompt written for the model's family.** The same guidance laid out for Claude, GPT, Gemini, GLM or local models, and cut to about 170 tokens for small local ones (about 670 for Claude in Agent mode).
2. **A turn brief.** The harness works out what kind of task a message is and puts a few lines of guidance ahead of it. The user's message is sent and stored exactly as typed.
3. **Sub-agents on a cheaper model.** In Agent mode the model the user picked stays in charge and gets a `delegate_task` tool. Reading and searching the codebase goes to a read-only sub-agent on the cheaper model configured for that provider.

The harness never swaps the user's selected model. Routing decides which guidance a turn gets, not which model answers.

### 2.2 How the routing works

- **Tier 1, in-process rules:** about 0.01 ms, always on, always produces an answer.
- **Tier 2, optional local decision model:** asked through the Jev wire format (`/v1/systemone`), which Ollama 0.35+ serves for open decision models. The default is `tev1:0.8b`. It is capped at 200 ms and paused for five minutes after three misses in a row. Its answer can sharpen the rules' answer and can raise complexity, never lower it.
- **Hosted Jev:** supported by the client, off by default, never used in local-only mode, and needs a key slot in Settings (H18). Jev itself cannot be embedded: its weights are not published.

### 2.3 Sub-agent defaults (Settings > Harness)

| Provider | Sub-agent model |
|---|---|
| Anthropic | `anthropic/claude-haiku-5-5`, medium effort |
| OpenAI | `openai/gpt-6-luna`, medium |
| Google | `gemini/gemini-3.8-flash`, medium |
| Zhipu | `openai/glm-4.6`, medium |
| OpenRouter | same as the main model |
| Ollama | same as the main model |

A local main model never delegates to a cloud model. A sub-agent on another provider is used only when that provider has a key. Small local models (8B and under) are not offered `delegate_task`. The configured effort is stored but sent only to models the adapter knows accept it; the catalog marks Haiku 5.5 as not effort-capable (H19).

### 2.4 Safety properties

- **Fail-open:** any error inside the harness gives the turn the prompt it had before the harness existed.
- **Off switch:** Settings > Harness, or `CATALASE_HARNESS_DISABLED=1`.
- **Local-first:** the default router talks only to `localhost`.
- **Sub-agents are read-only.** Under "Ask before every change", a delegation asks first and allows file reads only. Under "Ask only for risky changes" and "Don't ask" it may also run the shell commands the existing classifier calls low risk.
- **Left alone:** subscription CLIs, side questions, inline completion, commit-message and PR generation.

### 2.5 Verified, and not

Verified on 2026-11-13: the gate passes with 754 tests passing, 109 of them new; the same 10 tests fail as before the change (their fakes lack a `cli_profile_home` argument, unrelated to the harness).

Not verified: any real model through the harness; the Settings section in the running app; the decision tier against a real Ollama decision model. The tests that predate the harness run with it switched off, because they assert the exact prompts sent. The 48-case routing set was written alongside the rules, so it shows consistency, not accuracy on real prompts.

### 2.6 Steps

Done: **H01** package and config, **H02** rule-based intent router and eval set, **H03** decision-model client, **H04** profiles, system prompt and turn brief, **H05** `delegate_task` and the read-only sub-agent loop, **H06** wiring into the chat and agent handlers, **H07** `GET`/`POST /settings/harness`.

Open, in ledger order. `[needs-user]` steps need the running app, real hardware or a decision.

- [ ] **H08** `[needs-user]` Open Settings > Harness in the running app; check the three switches and six provider rows save and survive a restart; add a sweep script in the style of the others.
- [ ] **H09** `[needs-user]` Time the decision tier on real hardware (`tev1:0.8b` and `tev1`): p50/p95 latency and agreement with the eval labels, warm and cold, on CPU and GPU. Set `budget_ms` and the default model from the numbers, or turn the tier off by default if it does not earn its place.
- [ ] **H10** Grow the routing set to at least 200 prompts from real sessions (with consent), including non-English ones, held out from rule-writing.
- [ ] **H11** Meter Agent mode: count orchestrator and sub-agent tokens and apply the session cap. Agent mode is not cost-metered today.
- [ ] **H12** Show sub-agent activity in the chat log and Agent Office. Needs H11.
- [ ] **H13** Make the pre-harness tests pass with the harness on, then remove the switch from `tests/conftest.py`.
- [ ] **H14** Give requests a real structure: project instructions and memory records in their own blocks, history as real turns, provider prompt caching on the stable prefix.
- [ ] **H15** Plan mode: harness prompt for the planning round.
- [ ] **H16** Parallel read sub-agents, then write-capable workers whose edits go through the same approval gate. Needs H11 and H12.
- [ ] **H17** Utility role: route titles, commit messages, PR text, checkpoint and VCM summaries to the provider's cheap model.
- [ ] **H18** Hosted decision backend in Settings: a `typesafe` key slot and a router backend selector.
- [ ] **H19** `[needs-user]` Confirm against the live APIs which cheap models accept an effort level and update the allowlist and catalog.
- [ ] **H20** `[needs-user]` Measure the prompts: a fixed task suite per model family, harness on against off. Remove every profile line that did not help.
- [ ] **H21** `[needs-user]` Embedded classifier: fine-tune a small encoder on the H10 data, export to ONNX, load it in process. Needs H10 and a decision on adding `onnxruntime` and the download size.
- [ ] **H22** Pass harness settings through to the Claude Code CLI where it has its own switches.
- [ ] **H23** Warm the decision model at startup and start classification while the handler is assembling context. Needs H09.
- [ ] **H24** User docs: a "Harness" section in `docs/README.md` and release notes. Needs H08.

Each step is done only when `python -m harness.gate` passes: lint clean on the harness, harness tests passing, and no new test failures.

### 2.7 Decisions still open

1. **On or off by default.** It is on. Nothing real has been run through it, so shipping it off until H20 is an option.
2. **Sub-agent defaults.** The table above is a starting point taken from the catalog's prices.
3. **How embedded the router should be.** Rules plus an optional Ollama model (now), or a fine-tuned encoder inside the installer (H21).
4. **Whether to offer hosted Jev at all,** given the local-first positioning (H18).

## 3. Next: closing out the MVP launch

### 3.1 Performance tests that need a GPU machine

- [ ] **PT-01** (P95 < 200 ms on a GPU machine): cannot be verified on the dev machine and is not currently met. Measured there (CPU-only, RAM-constrained): about 1.07 s mean over 8 consecutive runs, range 1020–1114 ms. That is inside the documented CPU-only band (500 ms–3 s) but about 5x the GPU target. Needs a GPU machine plus the k6 100-concurrent load test to close out honestly.
- [ ] **IT-01** (first token < 200 ms, no API call made): the "no API call" half is structural and verified; the < 200 ms half carries the same GPU dependency as PT-01.
- [ ] **E2E-01** (autocomplete visible within 300 ms on a clean local-only setup): same GPU dependency. On CPU-only hardware 300 ms is not achievable with this model.
- [ ] Performance tuning pass to bring every P95 target within range.

### 3.2 Complete spec-id test suites

- [ ] Unit tests: UT-01 through UT-12 tracked to completion (pytest for the backend, vitest for renderer-only logic).
- [ ] Integration tests: IT-01 through IT-08.
- [ ] E2E tests (Playwright): E2E-01 through E2E-08 as a complete, id-tracked suite, all passing. The tooling exists.
- [ ] Performance tests (k6, Playwright timing, pytest timers): PT-01 through PT-10 all passing. Gates the launch.
- [ ] UX/acceptance tests: UX-01 through UX-10 all passing. Gates the launch.

### 3.3 Checks that are manual by nature

- [ ] **UX-03:** model selector discoverable without docs, a 5-person usability test.
- [ ] Manual install on a clean VM confirming the Settings UI covers 100% of settings. Installers exist (Windows .exe, Linux AppImage/.deb), so this is unblocked.
- [ ] Manual install on a clean Win10/macOS VM with no "untrusted app" warnings (spec Section 15 Quality Bar). Blocked on code signing.

### 3.4 Signing and macOS

- [ ] Real code-signing certificates (Windows about $200–400/yr) and Apple notarization ($99/yr Apple Developer account). Explicitly out of scope so far: no budget or account. Unsigned installers show an "unknown publisher" (Windows SmartScreen) or unverified-source (Linux) warning; this is expected and disclosed, not a bug.
- [ ] macOS `.dmg`: needs a macOS machine or a macOS CI runner. Deferred by explicit decision until the desktop MVP is otherwise feature-complete and tested.
- [ ] Signing in `release.yml`: absent (no certificate or account). Add the signing steps there once certificates exist, rather than working around the warning.

### 3.5 Packaging and CI

- [ ] `release.yml`: sign and publish on tag, once signing exists (3.4).
- [ ] Remove or repurpose `upstream-sync.yml`, which was scaffolded for the abandoned vscode fork.
- [ ] Electron app size check: baseline the from-scratch shell's size (it should be far smaller than a vscode-fork baseline; track this as a concrete advantage of the pivot), use electron-builder compression, ship Ollama separately, not bundled. A Risk Register item.

### 3.6 Documentation

- [ ] `CONTRIBUTING.md`: finish the repo layout and isolation rule.
- [ ] `docs.catalase.dev`: setup guide, model-routing explainer, privacy-mode guide, humanizer ethics/ToS page.
- [ ] Inline attribution note wherever `voideditor/void` reference code directly informed an implementation, with a licence and attribution check before any verbatim reuse.

### 3.7 Launch

- [ ] Public launch prep: GitHub release, Product Hunt, Hacker News post.

## 4. Later: MVP+

### 4.1 Agent Activity Dashboard

- [ ] No way yet to cancel or expedite a running or scheduled activity from the dashboard (view-only), and no activity history persisted across app restarts.

### 4.2 Agent Client Protocol (ACP) adoption

ACP is the open, Apache-2.0, JSON-RPC-2.0-over-stdio protocol shipped with Cognition's Devin Desktop ("LSP, but for agents"), with SDKs in TS, Python, Rust, Java and Kotlin. Catalase is not adopting Devin's many-unattended-agents philosophy. This is about reusing ACP as the wire protocol underneath Catalase's own single-agent, permission-gated UX, so a bespoke WebSocket schema does not calcify.

- [ ] Evaluate replacing the current `ws://localhost:7432` message shapes with ACP's `session/new` → `session/prompt` → `session/update` (streamed) → stop-reason lifecycle; decide between a hard cutover and running ACP as a second, parallel endpoint.
- [ ] Adopt `session/request_permission` as the wire-level primitive for permission modes, in place of a bespoke request/response shape.
- [ ] Prototype: point the chat panel at a real third-party ACP agent (for example Claude Agent or OpenCode) to validate that ACP buys agent-agnosticism and not just protocol busywork.
- [ ] Scope decision: adopt an existing ACP SDK (Python for `packages/ai-backend`, TS for `apps/desktop`) rather than hand-rolling JSON-RPC; confirm the licence (Apache 2.0) and dependency weight first.
- [ ] Document in `CONTRIBUTING.md` why ACP was or was not adopted, so the decision is not silently reversed later.

BYOK stays as designed: each third-party ACP agent brings its own auth and billing, which matches Catalase's per-provider-key model.

### 4.3 Spaces: session and context grouping

Borrowed from Devin Desktop's "Spaces": related chat sessions, PRs and project context grouped together. It generalises with the `CATALASE.md` project-context file and `/btw` side questions.

- [ ] Design a Space as a lightweight container: a project-relative id, a list of chat session ids and threads (including pinned `/btw` threads), associated open files, and shared context.
- [ ] UI: a Space switcher in the chat panel toolbar next to the model selector, defaulting to one implicit "main" Space per workspace root so it is additive, not a required extra step.
- [ ] Test: two Spaces in the same workspace do not leak context between each other.

### 4.4 Agent interaction model

Provider-agnostic by construction: UI and orchestration logic, not tied to any one model.

- [ ] **Plan editing:** comment inline on plan text and edit before execute. The plan tab is read-only today; Execute re-runs the proposed plan verbatim.
- [ ] **Permission-mode persistence:** keep the selected mode across app restarts, and test that it is visibly indicated at all times.
- [ ] **Extended/visible reasoning:** show the model's reasoning in the chat. A thinking toggle and effort level already exist for the Claude Sonnet/Opus 5 family; confirm what remains.
- [ ] **Inline diff review:** side-by-side or inline diff for every agent-proposed file change, with per-hunk Accept/Reject, not just whole-file.
- [ ] **Panel docking/layout:** let the chat sidebar dock right (the current default), left, or be promoted to a full editor tab. A real layout-persistence feature, not just CSS.
- [ ] **Project context file** (`CATALASE.md`, project root): freeform Markdown for tech stack, build/test commands and conventions, injected into every prompt's system context, and one more source the Memory Protocol reads from. The backend already loads `CATALASE.md` or `CLAUDE.md` and prepends it to each turn; confirm what remains (see H14).
- [ ] Test that every item above works identically across at least 2 different backends (for example a local Ollama model and a cloud Claude/GPT/GLM model): the acceptance bar for "provider-agnostic".
- [ ] **Skills / slash-command menu in chat input:** deferred. There is no skills or slash-command registry to hook a menu into yet; building one is a separate, larger task.
- [ ] **Extend image attachment to agent mode:** the tool-calling loop's `messages` construction needs to carry structured content, not a plain string, for the first user turn.

### 4.5 Smart Diff and Patch Review

- [ ] Rich diff UI: affected lines highlighted, impact summary, test-coverage delta, one-click Accept/Reject/Edit.
- [ ] UX-06 full scope: group every write from one agent turn or plan execution into a single undo action, and `run_shell_command` reversibility (for example a compensating command where one exists).

Competitive research (2026-08-27) found the same "diff review before merge" gate as a core primitive in Devin Desktop: no scope change, only confidence that this is worth building as planned.

### 4.6 AirLLM local 70B inference

Caveat: 20–30 seconds per token. Background and batch tasks only. Requires an NVMe SSD, not an HDD; CPU-only means minutes per token. Never market as "fast". The 70B, asyncio-queue scope below is unstarted.

- [ ] `airllm_queue.py`: asyncio background task queue, layer-by-layer 70B inference (4 GB VRAM peak).
- [ ] Task eligibility filter. Suitable: batch codegen, large refactors, overnight scans, doc generation, code translation. Not suitable: autocomplete, interactive chat, debugging, inline suggestions.
- [ ] Progress streaming to the IDE status bar ("AirLLM: Task 1/3 (34%)"), with the editor staying responsive.
- [ ] Test UT-09: 3 tasks execute FIFO with at least 3 progress events per task.
- [ ] Test IT-03: the editor stays under 16 ms frame time while the queue runs.
- [ ] Test PT-06: an AirLLM background task causes no foreground lag.

### 4.7 Advanced Hybrid Router

- [ ] Replace the rules-based classifier with a fine-tuned 1B model (Qwen2.5 1.5B) predicting REALTIME / STANDARD / ADVANCED / EXPERT.
- [ ] Feature inputs: context_length, cross_file_refs, language_complexity, task_type, budget_remaining, privacy_mode.
- [ ] Override conditions: privacy_mode=strict → always local; budget_exceeded → downgrade one tier; security_task=true → force EXPERT; user_override=manual → honour the pick.
- [ ] Test UT-03 revisited with the ML classifier; add regression tests comparing v1 rules against the v2 model on the same task set.

### 4.8 Parallel Agent Execution

- [ ] Git worktree creation and teardown for multi-agent tasks (`git worktree add/remove`).
- [ ] Task decomposition, for example Agent A (API implementation, cloud ADVANCED), Agent B (tests, AirLLM background), Agent C (docs, local STANDARD).
- [ ] Conflict detector: halt and require human resolution if agents touch the same file. Auto-merge is deferred to v2, per the spec.
- [ ] 3-panel diff review UI before merge; cherry-pick into a single commit with an AI-generated message; offer PR creation.
- [ ] Test IT-06: 3 worktrees created, no shared writes, clean merge diff.
- [ ] Confirmation dialog showing the estimated cost before spawning agents.

### 4.9 MCP server support

- [ ] Built-in MCP manager UI: add, remove and configure from Settings.
- [ ] Ship pre-configured servers: filesystem, git, web-fetch, shell.
- [ ] Risk Register item: the MCP ecosystem is fragmented. Scope to these 5 bundled servers; the community adds more.

### 4.10 CI/CD Pipeline Agent

- [ ] Headless mode: a `catalase-agent --task '...'` CLI entry point.
- [ ] GitHub Actions integration.
- [ ] Human-in-the-loop approval gates for any destructive action (addresses the spec's finding that 75.8% won't use AI for deployment).
- [ ] Audit log: every agent decision written to an audit file in the per-project data folder.

### 4.11 Catalase Memory Protocol v2

- [ ] Semantic search over memory records, built on a Qdrant local-mode vector store (spec Section 9).
- [ ] Persist the vector store in the per-project data folder.

### 4.12 Editor integrations

The AI backend's WebSocket API is editor-agnostic by design, so these are thin client plugins.

- [ ] `catalase.nvim`: a Neovim plugin connecting to the same ai-backend WebSocket API.

### 4.13 GLM-4 and OpenRouter

- [ ] First-class GLM-4 support in the LiteLLM adapter config and model-selector grouping.
- [ ] OpenRouter integration for 200+ models through one key. Model discovery and GLM routing are already in place; confirm what remains.

### 4.14 AI Humanizer / Pattern Breaker

Ethical scope lock: a writing-quality tool only, not an academic-dishonesty tool. Never market as "defeat AI detection".

- [ ] `humanizer.py`: a local-only rewrite engine (Llama 3.1 8B / Mistral 7B via Ollama).
- [ ] Techniques: perplexity injection, burstiness variation (spaCy sentence segmentation), transition-word filtering, active-voice conversion (spaCy dependency parse), list-to-prose conversion, structural randomisation (rules-based, no LLM).
- [ ] Context-detection guardrail: activates only on `.md`, `.txt`, commit messages, PR body fields and code comments; never on `.py`, `.ts` or `.go` source code.
- [ ] Right-click "Humanize" / Cmd+Shift+H → a panel with tone options (Natural / Technical / Casual) and an intensity slider.
- [ ] Side-by-side diff view with Accept/Regenerate.
- [ ] Terms of Service: an explicit prohibition on academic-dishonesty use.
- [ ] 100% local processing: verify zero network calls during humanization, with the same network-monitor test pattern as privacy mode.

### 4.15 Marketplace: Community Agents

Deferred from the MVP, which shipped the Model Catalog only. Free and community-only; paid agents are deferred further to Catalase Cloud.

- [ ] Backend: extend `marketplace.py` with `GET /marketplace/agents`, `GET /marketplace/agents/{id}` and `POST /marketplace/agents/{id}/install`; a new `agents` table (id, name, author, description, tags, yaml_blob, downloads_count, submitted_at, status = pending / approved / rejected).
- [ ] An agent is declarative config only (system_prompt, preferred_model tier, tools_allowed as a subset of `agent_tools.py`'s existing tools, canned templates): no arbitrary code execution, no sandboxing needed.
- [ ] A small new service, `services/registry/` (FastAPI + SQLite/Postgres), deployed separately from the per-user local sidecar; `POST /agents/submit` (GitHub OAuth for author identity) → `pending` → automated schema, size and secret checks → human approval → `approved`.
- [ ] Local instances read the central registry read-only and cache it; install writes the agent's config into the per-project data folder. The registry never executes anything.
- [ ] UI: an Agents tab in the Marketplace panel, with cards showing author, tags and downloads and an expandable YAML preview before install. Installed agents appear as chat-panel modes, and in the model selector if a tier is specified. Declared tool permissions go through the existing agent-mode permission prompt, never silently granted.
- [ ] Test: a seeded test agent installs, appears as a chat mode, applies its system prompt, and requests its declared permissions through the standard prompt.
- [ ] Test: malformed agent YAML is rejected by automated validation before reaching `pending`.
- [ ] Test: `GET /marketplace/agents` returns only `status=approved` entries.

### 4.16 Catalase Cloud (optional, business-model validation)

- [ ] Team model configs, shared context store, spend dashboard, audit logs, SSO: a separate, optional managed service, not required for the free core.
- [ ] Paid Marketplace agents and publisher payments (revenue split, publisher accounts, moderation at scale): deferred here, out of scope even for Community Agents.

## 5. Under evaluation: a Rust backend and an embedded router

No code has been written for any of this. It is here so the evidence gathered so far is not lost.

### 5.1 Laya as the in-process router

Laya (Convai Innovations, Apache 2.0, `he-jev/laya`) is an open decision model that answers the same choice / score / noul questions the harness already sends, and runs in-process through `pip install laya`.

Why it is not the default yet:

- Zero-shot accuracy is near chance: 0.362 on its own typed-decisions benchmark, against 0.318 for random guessing and 0.461 for always picking the majority class.
- Its confidence ships over-confident; the README advises refitting the temperature on your own data.
- CPU speed is unproven for this use. The published 32.8–39.5 ms was measured on a Tesla T4 GPU. Community measurements on CPU run from about 0.1 s at 100 tokens to 0.5 s at 512, at or over the harness's 200 ms budget.
- It is heavy to bundle: `transformers` and, in practice, PyTorch, plus weights for a 421M-parameter model.
- A cold load takes several seconds.

Adding it as an opt-in router backend would make decisions in-process and offline, but it would not be embedded in the sense of shipping in the installer: the packaged app has no pip. The only truly embedded router today is the rule-based one. Making Laya, or a smaller model, truly embedded needs the runtime and weights in the installer, fine-tuning on Catalase's own prompts, and a CPU latency measurement on a typical laptop. That is H21.

### 5.2 Does moving the ai-backend to Rust reduce latency?

Measured on a copy of the backend with the model call faked (2-core Linux VM; absolute numbers will differ on Windows):

| Measurement | Result |
|---|---|
| One chat turn through the WebSocket handler | 35 ms median |
| One agent turn | 44 ms median |
| One SQLite write to the conversation store | about 11 ms each, three per chat turn |
| Everything else in a chat turn | about 3–4 ms |
| Backend import | 0.45 s, plus 2.7 s for `litellm`, loaded in the background |

Findings:

- About 31 of the 35 ms is the database waiting on disk commits, which costs the same in any language.
- Laya would run on the same ONNX Runtime engine from Rust as from Python, so its forward pass takes the same time. Prompt length matters more than language.
- Rust would give faster startup, lower memory, a smaller installer and a single binary with no PyInstaller. Those are real gains, but they are not per-turn latency.
- The cost is a rewrite of about 11,800 lines of Python and 10,800 lines of tests.
- LiteLLM's Rust migration is an announced plan in early beta. It names no installable crate. Its first piece is a data-transform core that Python calls through PyO3, and the full Rust gateway is targeted for late 2026.

So the latency assumption is not supported. Rust remains a reasonable direction for a local-first tool on the other grounds.

### 5.3 Improvements that need no rewrite

- [ ] Batch the three SQLite commits per turn, or relax the sync mode. The largest latency win measured.
- [ ] Run the router model through ONNX Runtime inside the existing Python backend, with no PyTorch. Use a weight-only quantised export: ordinary dynamic int8 was reported to drop agreement with the original model to 69%.
- [ ] Shorten the router questions so a request stays near 100 tokens.

### 5.4 If Rust goes ahead: an incremental path

Move one piece at a time, each only after it passes parity tests, as LiteLLM is doing.

- [ ] Rust core crate called from Python through PyO3, starting with the harness router (tokeniser, input builder, ONNX inference). New code with no legacy to match.
- [ ] Train a small router model on Catalase prompts rather than adopting Laya whole, using Laya's training method and input format as the starting design.
- [ ] Move the parts that do not depend on `litellm`: conversation store, repo map, agent tools, cost tracking.
- [ ] Move the server shell (WebSocket and HTTP), with Python reduced to a provider adapter.
- [ ] Drop Python last, once LiteLLM's Rust core is released or native adapters exist for the supported providers. This step depends on LiteLLM's schedule, which is published only as targets.

### 5.5 Benchmarks to run before deciding

- [ ] The per-turn overhead benchmark on the Windows development machine.
- [ ] Laya ONNX through Python `onnxruntime`: cold load, then p50 and p95 at the harness's real prompt length.
- [ ] The same ONNX file through a small Rust `ort` program. If this is not at least 20% better than the Python figure, the latency case for Rust is rejected for the router.

## 6. Where the harness and the roadmap overlap

These pairs cover related ground and should be planned together.

| Roadmap item | Harness step | How they differ |
|---|---|---|
| 4.7 Advanced Hybrid Router: a fine-tuned Qwen2.5 1.5B model picks the model tier | H02, H03, H21 | The harness classifies the task to choose guidance and never changes the user's model. The Advanced Router chooses the model. A shared classifier could serve both |
| 4.8 Parallel Agent Execution: worktrees, three agents, merge review | H05, H16 | Harness sub-agents are read-only helpers inside one turn. Parallel execution is separate write-capable agents in separate worktrees |
| 4.4 Project context file (`CATALASE.md`) injected into system context | H14 | H14 moves project instructions out of the user message into their own block |
| 4.4 Extended/visible reasoning | H19 | H19 is about which models accept an effort level |
| 4.15 Community Agents: declarative system prompt, model tier, allowed tools | H04 | Both define a system prompt per agent; the harness composes one per model family |
| Cost meter and session cap (shipped, section 1) | H11 | Agent mode is not metered today, so sub-agent savings cannot yet be shown |
| 4.1 Dashboard cannot cancel or persist | H12 | H12 adds sub-agent activity to the same surfaces |

## 7. Success metrics

- [ ] Month 4 (launch): 1,000 GitHub stars, 500 WAU, all MVP E2E tests passing, < 3 min setup confirmed by 10 testers.
- [ ] Month 6: 5,000 stars, 2,000 WAU, AirLLM released, 1+ community plugin, first enterprise inquiry.
- [ ] Month 9: 15,000 stars, 8,000 WAU, Neovim plugin released, VS Code extension published, VCM reduction confirmed 10x+ in user reports (or claims revised down per actual measurement).
- [ ] Month 12: 30,000 stars, 20,000 WAU, Catalase Cloud beta, first Cloud-tier revenue.
