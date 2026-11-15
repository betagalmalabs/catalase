"""Registry of LLM providers that sell a flat-rate *coding plan* rather than
metered per-token API access.

Two distinct auth shapes, both covered here:

1. **CLI-session providers** — the vendor ships a CLI that owns its own
   OAuth session (Claude Code, GitHub Copilot CLI, OpenAI Codex CLI, Gemini
   CLI). Catalase shells out to the user's already-signed-in binary and
   pipes tokens back. No credential ever passes through Catalase. This is
   the same ToS-compliant approach documented in claude_code_cli.py, and it
   is the *only* approach taken for OAuth-based plans — impersonating a
   vendor's first-party OAuth client was evaluated and rejected outright
   (see SESSION_HANDOFF.md), and that decision extends to every provider
   listed here, not just Anthropic.

2. **Coding-plan API keys** — a normal API key, but billed against a flat
   subscription and (critically) served from a *different host* than the
   vendor's pay-as-you-go API. Z.ai's coding plan is the live example: the
   pay-as-you-go host answers error 1113 "insufficient balance" for a
   perfectly valid coding-plan key, which is indistinguishable from a dead
   account unless you know to switch hosts. See litellm_adapter's
   ZHIPU_CODING_API_BASE.

Cost accounting: every provider here is already paid for by a flat monthly
fee, so cost_tracker prices them at $0.00 and the meter renders
"subscription" rather than a running total. That is not a claim the usage is
free — it is a statement that Catalase cannot meter it, because billing
happens entirely on the vendor's side.
"""
from __future__ import annotations

import asyncio
import contextlib
import shutil
from collections.abc import Iterable
from dataclasses import dataclass, field


@dataclass(frozen=True)
class CodingPlanProvider:
    """One subscription/coding-plan provider.

    auth_kind:
      "cli"     — shell out to `executable`; the CLI owns its own session.
      "api_key" — a normal key, but pointed at `api_base` (a coding-plan
                  host distinct from the vendor's metered API host).
    """

    id: str
    label: str
    auth_kind: str
    plan_name: str
    # CLI providers
    executable: str | None = None
    install_command: str | None = None
    login_hint: str | None = None
    version_args: tuple[str, ...] = ("--version",)
    # API-key providers
    api_base: str | None = None
    settings_provider: str | None = None  # key id in settingsStore.js
    models: tuple[str, ...] = field(default_factory=tuple)
    # CLI arg name to inject a specific model choice (e.g. "--model" or "-m"),
    # so a per-model CLI provider can be added later just by setting this
    # field + populating `models`, with zero new branching code in
    # stream_cli_chat. None means "the provider id IS the model id" (today's
    # behavior for every CLI provider that doesn't set this).
    model_flag: str | None = None
    # Argv builder for a one-shot, non-interactive prompt. Each vendor spells
    # this differently, so it lives with the provider rather than in the
    # streaming function.
    prompt_args: tuple[str, ...] = ()
    # True once an adapter actually exists in this repo. A provider listed
    # with implemented=False is advertised in the UI as "not yet wired" —
    # deliberately visible so the roadmap is honest, never silently missing.
    implemented: bool = False


CODING_PLAN_PROVIDERS: tuple[CodingPlanProvider, ...] = (
    CodingPlanProvider(
        id="claude-code-cli",
        label="Claude Code (Pro/Max)",
        auth_kind="cli",
        plan_name="Claude Pro / Max",
        executable="claude",
        install_command="npm install -g @anthropic-ai/claude-code",
        login_hint="Run `claude` in a terminal and complete the browser sign-in.",
        implemented=True,
    ),
    CodingPlanProvider(
        id="zhipu-coding-plan",
        label="GLM Coding Plan (Z.ai)",
        auth_kind="api_key",
        plan_name="Z.ai Coding Plan",
        api_base="https://api.z.ai/api/coding/paas/v4",
        # Deliberately a DIFFERENT settings slot than the plain "zhipu" BYOK
        # key (see settingsStore.js's PROVIDERS comment) — this key is only
        # valid against the coding-plan host above, not Zhipu's normal
        # pay-as-you-go API, and vice versa. Sharing one slot meant saving a
        # key for either use silently broke the other.
        settings_provider="zhipu_coding_plan",
        # Verified live (HTTP 200) against an active coding-plan key.
        models=("glm-5.3", "glm-5.3-flash", "glm-4.6", "glm-4.5", "glm-4.5-air"),
        implemented=True,
    ),
    # The three below use each vendor's documented non-interactive prompt
    # flag. Unlike the two above, they have NOT been exercised against a real
    # installed CLI in this repo (none were present on the dev machine), so
    # their argv is documentation-derived. They are marked implemented=True
    # because the adapter path is real and will stream if the flags are
    # right — but the first person with one of these CLIs installed should
    # confirm the invocation before trusting it. `catalase-verify-cli` in the
    # test suite is the intended check.
    CodingPlanProvider(
        id="github-copilot-cli",
        label="GitHub Copilot",
        auth_kind="cli",
        plan_name="Copilot Individual / Business",
        executable="copilot",
        install_command="npm install -g @github/copilot",
        login_hint="Run `copilot` and sign in with your GitHub account.",
        prompt_args=("-p",),
        implemented=True,
    ),
    CodingPlanProvider(
        id="openai-codex-cli",
        label="OpenAI Codex CLI (ChatGPT Plus/Pro)",
        auth_kind="cli",
        plan_name="ChatGPT Plus / Pro",
        executable="codex",
        install_command="npm install -g @openai/codex",
        login_hint="Run `codex` and choose 'Sign in with ChatGPT'.",
        prompt_args=("exec",),
        implemented=True,
    ),
    CodingPlanProvider(
        id="gemini-cli",
        label="Gemini CLI (Google AI Pro/Ultra)",
        auth_kind="cli",
        plan_name="Google AI Pro / Ultra",
        executable="gemini",
        install_command="npm install -g @google/gemini-cli",
        login_hint="Run `gemini` and complete the Google sign-in.",
        prompt_args=("-p",),
        implemented=True,
    ),
    CodingPlanProvider(
        id="qwen-code-cli",
        label="Qwen Code (Alibaba Coding Plan)",
        auth_kind="cli",
        plan_name="Alibaba ModelStudio / Coding Plan",
        executable="qwen",
        install_command="npm install -g @qwen-code/qwen-code@latest",
        # The Qwen OAuth free tier ended 2026-04-15; a plan, API key, or a
        # local model is now required. `/auth` inside the CLI configures it.
        login_hint="Run `qwen`, then `/auth` to connect a Coding Plan or API key.",
        prompt_args=("-p",),
        implemented=True,
    ),
    CodingPlanProvider(
        id="amazon-q-cli",
        label="Amazon Q Developer (Kiro CLI)",
        auth_kind="cli",
        plan_name="AWS Free Tier / Q Developer Pro",
        # Rebranded to Kiro CLI at v1.20; `q` remains the shipped binary name,
        # so detection keys off `q` and the label mentions both.
        executable="q",
        install_command="See https://aws.amazon.com/q/developer/ (OS-specific installer)",
        login_hint="Run `q login`, then `q doctor` to confirm the daemon is healthy.",
        prompt_args=("chat", "--no-interactive"),
        implemented=True,
    ),
    CodingPlanProvider(
        id="opencode-cli",
        label="opencode (BYO plan)",
        auth_kind="cli",
        plan_name="Bring your own subscription",
        executable="opencode",
        install_command="npm install -g opencode-ai",
        login_hint="Run `opencode auth login` and pick your existing provider/plan.",
        prompt_args=("run",),
        # Confirmed directly against the real opencode CLI (`opencode run
        # --help`, 2026-09-26): `-m, --model  model to use in the format of
        # provider/model`. `models` below is deliberately left empty and
        # populated at runtime instead (see _opencode_models() /
        # detect_all()) -- opencode's own available models depend entirely
        # on which provider(s) the user has actually signed into via
        # `opencode auth login`, so there is no fixed list this repo could
        # hardcode without it being wrong for most users.
        model_flag="--model",
        implemented=True,
    ),
    CodingPlanProvider(
        id="antigravity-cli",
        label="Antigravity CLI (Google AI Pro/Ultra)",
        auth_kind="cli",
        plan_name="Google AI Pro / Ultra",
        executable="antigravity",
        install_command="npm install -g @google/antigravity-cli",
        # Antigravity is Gemini CLI's successor (June 2026). The binary name and
        # install package have changed but the flag contract is the same.
        login_hint="Run `antigravity` and complete the Google sign-in.",
        prompt_args=("-p",),
        implemented=True,
    ),
    CodingPlanProvider(
        id="kilo-cli",
        label="Kilo Code (Kilo Plan)",
        auth_kind="cli",
        plan_name="Kilo Plan",
        executable="kilo",
        install_command="npm install -g kilo-code",
        login_hint="Run `kilo auth login` and sign in with your Kilo account.",
        prompt_args=("run",),
        implemented=True,
    ),
    # Deliberately absent, and why:
    #
    #   Cursor Pro / Windsurf — the subscription is bound to the vendor's own
    #   editor. No public CLI or API a third-party tool can drive on the
    #   plan's behalf, and the standing "no OAuth impersonation" decision
    #   rules out the only other route. (Cursor does ship `cursor-agent`, but
    #   it is scoped to their own product surface.)
    #
    #   Aider / Goose — model-agnostic; they consume a BYOK key rather than
    #   a subscription plan, so they belong in the BYOK API provider list,
    #   not here. Revisit if either offers a driveable subscription tier.
    #
    # Listing a provider that cannot actually work would be worse than
    # omitting it: the Settings row would promise access the tool can't
    # deliver. Revisit if either vendor publishes a driveable CLI.
)


def by_id(provider_id: str) -> CodingPlanProvider | None:
    return next((p for p in CODING_PLAN_PROVIDERS if p.id == provider_id), None)


def implemented_providers() -> Iterable[CodingPlanProvider]:
    return (p for p in CODING_PLAN_PROVIDERS if p.implemented)


async def _cli_version(executable: str, version_args: tuple[str, ...], timeout: float) -> str | None:
    """Returns the CLI's version string, or None if it isn't installed or
    doesn't respond. Never raises — a missing/hung vendor CLI must degrade to
    'not installed' rather than break the status endpoint."""
    exe = shutil.which(executable)
    if not exe:
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            exe, *version_args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (OSError, asyncio.TimeoutError, ValueError):
        return None
    if proc.returncode != 0:
        return None
    return stdout.decode(errors="replace").strip() or None


async def _opencode_models(*, timeout: float = 5.0) -> tuple[str, ...]:
    """Real model list from `opencode models` -- confirmed live (2026-09-26)
    to print one `provider/model` string per line, matching exactly the
    format `opencode run --model` expects, so no reshaping is needed between
    the two. Never raises: an unavailable/unauthenticated/timed-out CLI
    degrades to an empty tuple (the renderer's existing fallback -- provider
    id IS the model id -- already handles that case correctly)."""
    exe = shutil.which("opencode")
    if not exe:
        return ()
    try:
        proc = await asyncio.create_subprocess_exec(
            exe, "models",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (OSError, asyncio.TimeoutError, ValueError):
        return ()
    if proc.returncode != 0:
        return ()
    lines = [line.strip() for line in stdout.decode(errors="replace").splitlines()]
    return tuple(line for line in lines if line and "/" in line)


async def detect_all(*, timeout: float = 5.0) -> list[dict]:
    """Status of every coding-plan provider, for the Settings UI.

    Detection is best-effort and never raises: an unavailable vendor CLI is a
    normal state (most users will have at most one or two installed), not an
    error worth failing the whole panel over.
    """
    results = []
    for provider in CODING_PLAN_PROVIDERS:
        entry = {
            "id": provider.id,
            "label": provider.label,
            "auth_kind": provider.auth_kind,
            "plan_name": provider.plan_name,
            "implemented": provider.implemented,
            "install_command": provider.install_command,
            "login_hint": provider.login_hint,
            "settings_provider": provider.settings_provider,
            "models": list(provider.models),
            "model_flag": provider.model_flag,
        }
        if provider.auth_kind == "cli" and provider.executable:
            version = await _cli_version(provider.executable, provider.version_args, timeout)
            entry["installed"] = version is not None
            entry["version"] = version
            # opencode's real available models depend on which provider(s)
            # the user is actually signed into -- there is no static list to
            # ship, so fetch it live only once the CLI is confirmed present
            # (skip the extra subprocess call entirely when it isn't).
            if provider.id == "opencode-cli" and entry["installed"]:
                entry["models"] = list(await _opencode_models(timeout=timeout))
        else:
            # An api_key provider's readiness depends on whether a key is
            # stored, which lives in the renderer's keychain — the frontend
            # fills this in; the backend does not see stored keys here.
            entry["installed"] = None
            entry["version"] = None
        results.append(entry)
    return results


CLI_NOT_FOUND_TEMPLATE = (
    "[catalase] {label} CLI not found on PATH — install it with "
    "`{install}` and sign in, or use an API key via Settings -> API Keys."
)


async def stream_cli_chat(
    *, provider_id: str, message: str, model: str | None = None, timeout: float = 120.0
):
    """Stream a one-shot completion from a vendor's coding-plan CLI.

    Yields plain text deltas, matching ollama_client.stream_chat and
    litellm_adapter.stream_completion, so main.py's dispatch needs no
    per-provider special-casing.

    Anthropic's `claude` has a documented stream-json event format and gets a
    dedicated richer adapter (claude_code_cli.py). The rest emit plain text
    on stdout, so this reads lines as they arrive. Auth is entirely the CLI's
    own; no credential passes through here.

    `model` is a specific model choice distinct from `provider_id` (e.g.
    opencode-cli's `provider/model` ids) — only spliced into argv when the
    provider declares a `model_flag` (see CodingPlanProvider.model_flag);
    providers without one keep today's behavior of provider id == model id.
    """
    provider = by_id(provider_id)
    if provider is None or provider.auth_kind != "cli" or not provider.executable:
        yield f"[catalase] Unknown CLI provider '{provider_id}'."
        return

    exe = shutil.which(provider.executable)
    if not exe:
        yield CLI_NOT_FOUND_TEMPLATE.format(
            label=provider.label, install=provider.install_command or "see vendor docs"
        )
        return

    model_args = [provider.model_flag, model] if provider.model_flag and model else []
    argv = [exe, *provider.prompt_args, *model_args, message]
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError:
        yield CLI_NOT_FOUND_TEMPLATE.format(
            label=provider.label, install=provider.install_command or "see vendor docs"
        )
        return

    assert proc.stdout is not None
    saw_output = False
    try:
        while True:
            line = await asyncio.wait_for(proc.stdout.readline(), timeout=timeout)
            if not line:
                break
            text = line.decode("utf-8", errors="replace")
            if text.strip():
                saw_output = True
                yield text
    except (asyncio.TimeoutError, TimeoutError):
        proc.kill()
        await proc.wait()
        yield f"[catalase] {provider.label} CLI timed out after {timeout:.0f}s."
        return

    await proc.wait()
    if not saw_output:
        # Exit code alone doesn't distinguish "not signed in" from other
        # failures, so surface the CLI's own stderr rather than inventing a
        # diagnosis — the vendor's message is more accurate than a guess.
        stderr = b""
        if proc.stderr is not None:
            with contextlib.suppress(asyncio.TimeoutError, TimeoutError):
                stderr = await asyncio.wait_for(proc.stderr.read(), timeout=5.0)
        detail = stderr.decode("utf-8", errors="replace").strip()
        if detail:
            yield f"[catalase] {provider.label} CLI produced no output: {detail}"
        else:
            yield (
                f"[catalase] {provider.label} CLI produced no output — "
                f"it may not be signed in. {provider.login_hint or ''}".strip()
            )
