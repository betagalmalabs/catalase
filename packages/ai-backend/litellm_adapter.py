"""Multi-provider LLM adapter (spec Section 4/9: "One-Click Model Switching").

The whole point of this module: switching models is passing a different
`model` string to `stream_completion()`. No config file, no YAML, no
per-provider SDK wiring in application code — that's what litellm's unified
`completion()` API is for. API keys come from environment variables /
OS keychain (wired in main.py's BYOK settings, Phase 1 item), never from a
checked-in config file.

Model string convention (litellm's own, so nothing Catalase-specific to
document): 'ollama/<model>' for local Ollama, 'claude-*' / 'anthropic/*' for
Claude, 'gpt-*' for OpenAI, 'openrouter/*' for OpenRouter, 'glm-*' via a
custom base URL (Zhipu AI is OpenAI-API-compatible).
"""
from __future__ import annotations

import importlib
import threading
from collections.abc import AsyncIterator


class _LazyLitellm:
    """Stands in for the `litellm` module and imports the real one on first
    attribute access. `import litellm` costs several seconds (measured ~5.6 s
    of a ~6.9 s backend import), and nothing needs it until the first cloud
    completion -- so paying it at import time delayed /health, the Settings
    panel and Ollama status for no reason. startup_tiers warms it in the
    background; whichever of that or a real request touches it first does the
    import, and the lock makes the other wait rather than import twice.
    Tests may monkeypatch attributes on this object: an instance attribute
    shadows __getattr__, so the real module is then never imported."""

    def __init__(self) -> None:
        object.__setattr__(self, "_module", None)
        object.__setattr__(self, "_lock", threading.Lock())

    def _load(self):
        module = object.__getattribute__(self, "_module")
        if module is None:
            with object.__getattribute__(self, "_lock"):
                module = object.__getattribute__(self, "_module")
                if module is None:
                    module = importlib.import_module("litellm")
                    # Ollama's OpenAI-compatible endpoint — litellm talks to
                    # Ollama through this, same HTTP surface ollama_client.py
                    # uses directly, so both stay consistent.
                    module.api_base = "http://localhost:11434"
                    object.__setattr__(self, "_module", module)
        return module

    def __getattr__(self, name: str):
        return getattr(self._load(), name)


litellm = _LazyLitellm()


def preload_litellm() -> None:
    """Import litellm now (background warm-up); idempotent."""
    litellm._load()


def is_local_model(model: str) -> bool:
    """REALTIME/STANDARD tier models route through plain Ollama (see
    ollama_client.py) for the tightest latency path — this adapter handles
    everything else (ADVANCED/EXPERT cloud tiers, and any explicit
    user-picked model via the model selector)."""
    # "hf.co/<org>/<repo>:<quant>" is the local name for a GGUF from Hugging Face
    # (Ollama's own naming, and what llama.cpp's cache scan lists). It contains
    # slashes but is never a cloud model.
    return model.startswith(("ollama/", "hf.co/")) or (":" in model and "/" not in model)


# Maps a BYOK provider id (as used by the Settings UI / settingsStore.js) to
# the litellm model-string prefix it's responsible for, so a per-request key
# can be attached to the right provider's call without a config file.
PROVIDER_PREFIXES = {
    # "zhipu/" is the catalog's own prefix for the GLM-5 family. It has to be
    # recognised here or those ids resolve to no provider at all: the user's
    # key is never attached and no api_base override is applied, so the call
    # falls through to the global litellm.api_base (Ollama on localhost:11434)
    # and a cloud model fails looking like a local-server outage.
    # `_litellm_model_string` rewrites it to "openai/" before dispatch.
    "zhipu": ("glm-", "openai/glm-", "zhipu/"),
    "anthropic": ("claude-", "anthropic/"),
    "openai": ("gpt-", "openai/"),
    "google": ("gemini-", "gemini/", "google/"),
    "openrouter": ("openrouter/",),
    # litellm routes these natively (groq/<model>, xai/<model>), so adding
    # the prefix here is the entire wiring a new BYOK provider needs for its
    # key to attach — no api_base override, no model-string rewrite.
    "groq": ("groq/",),
    "xai": ("xai/",),
}

# Zhipu / Z.ai ships two different billing surfaces on two different hosts,
# and picking the wrong one makes a working key look broken:
#
#   - open.bigmodel.cn/api/paas/v4  — pay-as-you-go, billed per token.
#   - api.z.ai/api/coding/paas/v4   — the Z.ai *coding plan* subscription
#     (docs.z.ai/devpack). Keys on this plan are NOT billed on the
#     pay-as-you-go host, so calling that host returns error 1113
#     ("Insufficient balance or no resource package"), which reads exactly
#     like a dead account even though the key is perfectly valid.
#
# Verified live against both hosts: an active coding-plan key returns 1113
# on the pay-as-you-go endpoint and HTTP 200 on the coding endpoint. This
# misdiagnosis cost two separate sessions, so the coding endpoint is the
# default; override with ZHIPU_API_BASE for a pay-as-you-go key.
ZHIPU_CODING_API_BASE = "https://api.z.ai/api/coding/paas/v4"
ZHIPU_PAYG_API_BASE = "https://open.bigmodel.cn/api/paas/v4"


def _zhipu_api_base() -> str:
    import os

    return os.environ.get("ZHIPU_API_BASE", ZHIPU_CODING_API_BASE)


def provider_for_model(model: str) -> str | None:
    # zhipu is checked first since its litellm model strings are routed
    # through the 'openai/' prefix (OpenAI-API-compatible) and would
    # otherwise be misattributed to the openai provider.
    for provider, prefixes in PROVIDER_PREFIXES.items():
        if model.startswith(prefixes):
            return provider
    return None


def _litellm_model_string(model: str) -> str:
    """The model string litellm is actually called with. Z.ai is reached over
    an OpenAI-compatible endpoint, so the catalog's "zhipu/glm-..." ids have
    to go out as "openai/glm-...". Provider lookup still runs against the
    original id, so the key and api_base are chosen before this rewrite."""
    if model.startswith("zhipu/"):
        return "openai/" + model[len("zhipu/") :]
    return model


def _api_base_for_model(model: str) -> str | None:
    """Per-call api_base. Necessary because litellm.api_base is set globally
    to Ollama above; without an explicit override every 'openai/'-prefixed
    cloud model would be sent to localhost:11434."""
    if provider_for_model(model) == "zhipu":
        return _zhipu_api_base()
    return None


def resolve_zhipu_key_and_base(api_keys: dict[str, str]) -> tuple[str | None, str]:
    """Zhipu/Z.ai key + host resolution, now that the plain BYOK key
    ("zhipu", pay-as-you-go host) and the Coding Plan key
    ("zhipu_coding_plan", api.z.ai/api/coding/paas/v4) are stored in
    separate settingsStore.js slots (previously shared one "zhipu" slot,
    which meant saving either key silently broke the other — real bug found
    2026-09-13). The coding-plan key wins when both are configured, matching
    this module's existing coding-endpoint-by-default posture; its host is
    always the coding endpoint (not env-overridable, since that override
    exists specifically for a pay-as-you-go key). Falls back to the plain
    key + payg-or-env-overridden host when only that one is set."""
    coding_plan_key = api_keys.get("zhipu_coding_plan")
    if coding_plan_key:
        return coding_plan_key, ZHIPU_CODING_API_BASE
    return api_keys.get("zhipu"), _zhipu_api_base()


def _build_user_content(message: str, images: list[str] | None):
    """litellm's OpenAI-style vision format: a list of content parts instead
    of a plain string, each image as a data: URL. Only built when images are
    actually attached -- a plain string is kept for the common case so this
    doesn't change the request shape sent to a model that never sees an
    image, and doesn't risk providers that reject a content-array with a
    single text part where they'd accept a bare string."""
    if not images:
        return message
    content = [{"type": "text", "text": message}]
    for data_url in images:
        content.append({"type": "image_url", "image_url": {"url": data_url}})
    return content


# Effort-level picker (Claude Code VS Code extension parity gap): only
# meaningful for models that actually support a reasoning-effort knob.
# Passing reasoning_effort to a model that doesn't understand it risks a
# hard BadRequestError on some providers rather than a silent no-op, so
# this is an explicit allowlist rather than "pass it everywhere and hope."
EFFORT_CAPABLE_MODEL_PREFIXES = ("anthropic/claude-opus-5", "anthropic/claude-sonnet-5", "openai/gpt-4o", "openai/o")
VALID_EFFORT_LEVELS = ("low", "medium", "high")


def supports_effort_level(model: str) -> bool:
    return any(model.startswith(prefix) for prefix in EFFORT_CAPABLE_MODEL_PREFIXES)


# Claude extended thinking: only meaningful for the Claude Sonnet/Opus 5
# family (confirmed against the installed litellm version's own Anthropic
# adapter — packages/ai-backend/.venv/Lib/site-packages/litellm/llms/anthropic/chat/transformation.py
# passes a plain {"type": "enabled", "budget_tokens": N} dict straight through
# as optional_params["thinking"] when given that exact shape, which is what's
# used below). Same allowlist-not-pass-everywhere reasoning as effort above —
# a model that doesn't support this parameter shape could otherwise hard-fail
# a request instead of silently ignoring an unsupported flag.
THINKING_CAPABLE_MODEL_PREFIXES = ("anthropic/claude-opus-5", "anthropic/claude-sonnet-5")
DEFAULT_THINKING_BUDGET_TOKENS = 4096  # fixed for this pass; not a user-tunable slider (see settings scope note)


def supports_thinking(model: str) -> bool:
    return any(model.startswith(prefix) for prefix in THINKING_CAPABLE_MODEL_PREFIXES)


async def _stream_one(
    *,
    model: str,
    message: str,
    api_key: str | None,
    images: list[str] | None = None,
    effort: str | None = None,
    thinking: bool = False,
    api_base: str | None = None,
) -> AsyncIterator[str]:
    kwargs = {
        "model": _litellm_model_string(model),
        "messages": [{"role": "user", "content": _build_user_content(message, images)}],
        "stream": True,
    }
    if api_key:
        kwargs["api_key"] = api_key
    # api_base is resolved by the caller when it depends on which of two
    # keys backs a zhipu-routed model (see resolve_zhipu_key_and_base) —
    # falls back to the model-string-only default for every other provider.
    api_base = api_base if api_base is not None else _api_base_for_model(model)
    if api_base:
        kwargs["api_base"] = api_base
    if effort in VALID_EFFORT_LEVELS and supports_effort_level(model):
        kwargs["reasoning_effort"] = effort
    if thinking and supports_thinking(model):
        kwargs["thinking"] = {"type": "enabled", "budget_tokens": DEFAULT_THINKING_BUDGET_TOKENS}
    response = await litellm.acompletion(**kwargs)
    async for chunk in response:
        delta = chunk.choices[0].delta.content
        if delta:
            yield delta


# Fallback chain for cloud requests (spec Section 8/12: "Claude 429 -> GLM-4
# within 2s"). Ordered by capability-then-cost; only providers with a
# configured key (see stream_completion_with_fallback's api_keys arg) are
# actually tried — a provider with no key is skipped instantly rather than
# making a doomed request first.
FALLBACK_CHAIN = [
    "anthropic/claude-sonnet-5",
    "openai/glm-4.6",  # Zhipu/Z.ai, OpenAI-API-compatible; routed via _api_base_for_model
    "openai/gpt-4o",
]

# Exceptions worth falling back on — transient/provider-side failures, not
# the caller's own mistakes (a malformed request should surface immediately,
# not silently retry against a different provider with the same bad input).
RETRYABLE_EXCEPTION_NAMES = ("RateLimitError", "APIConnectionError", "Timeout", "ServiceUnavailableError", "InternalServerError")


def _is_retryable(exc: Exception) -> bool:
    return any(name in type(exc).__name__ for name in RETRYABLE_EXCEPTION_NAMES)


async def stream_completion(
    *, model: str, message: str, api_key: str | None = None, images: list[str] | None = None, effort: str | None = None, thinking: bool = False
) -> AsyncIterator[str]:
    """Stream a completion from any litellm-supported provider. Raises
    litellm's own exceptions on auth/rate-limit/model errors — callers
    (main.py) are responsible for catching and surfacing them to the
    WebSocket client, same as ollama_client.stream_chat's error handling.

    api_key comes from the renderer's BYOK Settings panel (OS-keychain-backed
    via Electron's safeStorage, see apps/desktop/main/settingsStore.js) and is
    passed per-request rather than set as a process-wide env var, so multiple
    providers' keys can coexist without clobbering each other.

    images: optional list of data: URLs (renderer-side chat-attach feature).
    Only meaningful for cloud/litellm models — vision support varies wildly
    for local Ollama models and the CLI adapters don't accept structured
    content at all, so this path is intentionally the only one that honors
    them (see main.py's _handle_chat)."""
    async for delta in _stream_one(model=model, message=message, api_key=api_key, images=images, effort=effort, thinking=thinking):
        yield delta


async def stream_completion_with_fallback(
    *, model: str, message: str, api_keys: dict[str, str], images: list[str] | None = None, effort: str | None = None, thinking: bool = False
) -> AsyncIterator[tuple[str, str]]:
    """Like stream_completion, but on a retryable failure (rate limit,
    provider outage, timeout) tries the next model in FALLBACK_CHAIN that
    has a configured key, instead of failing the whole request. Yields
    (model_used, delta) pairs so the caller can tell the client which model
    actually answered (spec: 'user notified' on fallback) — the model can
    change mid-generator if the first attempt fails before yielding
    anything, which is the only point a fallback can safely happen (once
    real tokens have streamed to the user, switching providers mid-response
    would produce a garbled mixed-model answer, so no fallback after that
    point — same reasoning UT-05/IT-02 test against: fallback happens
    before any content is shown, not spliced into an in-progress answer).
    """
    candidates = [model] + [m for m in FALLBACK_CHAIN if m != model]
    last_exc: Exception | None = None
    for candidate in candidates:
        provider = provider_for_model(candidate)
        candidate_api_base: str | None = None
        if provider == "zhipu":
            # Two possible keys, two possible hosts (BYOK vs coding-plan) —
            # resolve them together rather than looking up api_keys["zhipu"]
            # alone, which would miss a coding-plan-only key entirely.
            candidate_key, candidate_api_base = resolve_zhipu_key_and_base(api_keys)
        else:
            candidate_key = api_keys.get(provider) if provider else None
        if provider and not candidate_key:
            continue  # no key for this provider — skip without attempting
        try:
            first_delta = True
            async for delta in _stream_one(model=candidate, message=message, api_key=candidate_key, images=images, effort=effort, thinking=thinking, api_base=candidate_api_base):
                if first_delta:
                    first_delta = False
                yield (candidate, delta)
            return  # completed successfully, no need to try further candidates
        except Exception as exc:
            last_exc = exc
            if not _is_retryable(exc):
                raise  # a non-retryable error (bad request, auth) shouldn't silently try another provider
            continue  # retryable — fall through to the next candidate
    # Exhausted every candidate with a configured key — surface the last
    # real error rather than a generic "nothing worked" message, so
    # errors.py's classification still applies.
    if last_exc:
        raise last_exc
    raise RuntimeError(f"No provider with a configured API key was available for '{model}' or its fallbacks.")


def agent_model_string(model: str) -> str:
    """Tool-calling always goes through litellm's unified API — even for
    local models — because litellm's 'ollama/' prefix routes through
    Ollama's OpenAI-compatible /api/chat endpoint, which supports `tools`;
    the hand-rolled ollama_client.py (used by plain, tool-less chat for
    lowest latency) talks to /api/generate instead, which doesn't. A bare
    local model string like 'qwen2.5-coder:1.5b' (no provider prefix, as
    used by is_local_model's fast path) needs the 'ollama/' prefix added
    here or litellm raises BadRequestError: LLM Provider NOT provided."""
    if is_local_model(model) and not model.startswith("ollama/"):
        return f"ollama/{model}"
    return _litellm_model_string(model)


async def agent_completion(
    *, model: str, messages: list[dict], tools: list[dict], api_key: str | None = None, api_base: str | None = None, thinking: bool = False
) -> dict:
    """Single non-streaming tool-calling turn (Manual mode needs the full
    set of proposed tool calls before showing the Accept/Reject prompt, so
    streaming partial tool-call JSON to the UI would just be complexity
    with no user-visible benefit here — unlike plain chat, where token
    streaming is the point).

    Returns a dict: {"content": str | None, "tool_calls": [{"id","name","arguments"}] | None}
    """
    kwargs = {
        "model": agent_model_string(model),
        "messages": messages,
    }
    # An empty tools list (Plan mode's first round: describe a plan, don't
    # act) must omit tools/tool_choice entirely rather than pass tools=[] —
    # some models (confirmed: qwen2.5-coder:1.5b via Ollama) respond with a
    # bare '{}' instead of real prose when tool_choice:"auto" is set
    # alongside an empty tools array, since the schema implies a tool call
    # is expected even though none exist to call.
    if tools:
        kwargs["tools"] = tools
        kwargs["tool_choice"] = "auto"
    if api_key:
        kwargs["api_key"] = api_key
    # Missing from here (unlike _stream_one and test_key above): without
    # this, a GLM/Z.ai agent-mode request went to litellm's default
    # api.openai.com instead of the Zhipu coding-plan host, and failed
    # regardless of how valid the key was — this is why Claude Pro/Max and
    # GLM coding-plan models could not "code" in agent mode while plain
    # Ollama chat worked fine. Caller-supplied api_base wins when given (see
    # resolve_zhipu_key_and_base at the call site in main.py), since which
    # zhipu host is correct depends on which of two keys is in use, not just
    # the model string.
    api_base = api_base if api_base is not None else _api_base_for_model(kwargs["model"])
    if api_base:
        kwargs["api_base"] = api_base
    # Same thinking gating as _stream_one above: only meaningful for (and
    # only sent to) the Claude Sonnet/Opus 5 family. Item 5(b) originally
    # threaded thinking through plain chat only — agent mode kept reading
    # effort but silently dropped thinking, so the + menu's Thinking toggle
    # was a visible no-op whenever Agent mode was on (found in the
    # pre-1.0.11 item audit, 2026-09-28).
    if thinking and supports_thinking(kwargs["model"]):
        kwargs["thinking"] = {"type": "enabled", "budget_tokens": DEFAULT_THINKING_BUDGET_TOKENS}
    response = await litellm.acompletion(**kwargs)
    choice = response.choices[0].message
    tool_calls = None
    # Belt-and-suspenders: when no tools were offered, ignore any tool_calls
    # the model produces anyway. Confirmed live with qwen2.5-coder:1.5b via
    # Ollama — a small model can hallucinate a tool call (even inventing a
    # tool name that was never in the schema) purely from its own
    # tool-calling training bias, with no tools/tool_choice in the request
    # at all. Plan mode's "no action is even possible this turn" guarantee
    # depends on this, not just on omitting tools/tool_choice from the
    # request.
    if choice.tool_calls and tools:
        tool_calls = [
            {"id": tc.id, "name": tc.function.name, "arguments": tc.function.arguments}
            for tc in choice.tool_calls
        ]
    return {"content": choice.content, "tool_calls": tool_calls}


async def test_key(*, provider: str, api_key: str) -> str:
    """Fire a minimal, cheap call to confirm a key is valid and reachable
    (spec Section 15: 'test call' on key entry). Returns the model name used
    for the test. Raises on failure — the caller (main.py /settings/test-key)
    classifies the exception the same way chat does.

    Providers listed in provider_discovery's endpoint map verify via GET
    /models instead of a probe completion: it costs zero tokens, and — the
    reason the GLM probes below keep drifting — it can never fail because
    the hardcoded probe model name was retired."""
    if provider in ("groq", "xai"):
        from provider_discovery import discover_provider_models

        models = await discover_provider_models(provider_id=provider, api_key=api_key)
        if not models:
            raise PermissionError(
                f"The {provider} endpoint accepted the request but returned no models — "
                f"check that the key's account/plan actually has model access."
            )
        return models[0]
    probe_model = {
        "anthropic": "anthropic/claude-haiku-4-5-20251001",
        "openai": "openai/gpt-4o-mini",
        # gemini-1.5-flash is retired and is not in the catalog; it raised
        # NotFoundError, which the branch below reports as an invalid key, so
        # a perfectly good Google key failed its Settings test. Same failure
        # mode as the GLM note below. Probe a model the catalog actually ships.
        "google": "gemini/gemini-2.5-flash",
        # glm-4-flash / glm-4 / glm-4-air all return Zhipu error 1211 ("model
        # does not exist") on the current v4 endpoint. Combined with the
        # NotFoundError branch below, that made a valid key report as invalid.
        # glm-4.6 is live on the coding-plan host (see ZHIPU_CODING_API_BASE).
        # Two separate provider ids now that the BYOK key and the Coding
        # Plan key live in separate settingsStore.js slots (previously
        # shared one "zhipu" slot/host, so testing a plain pay-as-you-go key
        # against the coding-plan host misreported a valid key as invalid).
        "zhipu": "openai/glm-4.6",
        "zhipu_coding_plan": "openai/glm-4.6",
        "openrouter": "openrouter/auto",
    }.get(provider)
    if not probe_model:
        raise ValueError(f"Unknown provider: {provider}")
    probe_kwargs = {
        "model": probe_model,
        "messages": [{"role": "user", "content": "hi"}],
        "max_tokens": 1,
        "api_key": api_key,
    }
    if provider == "zhipu_coding_plan":
        probe_kwargs["api_base"] = ZHIPU_CODING_API_BASE
    elif provider == "zhipu":
        probe_kwargs["api_base"] = ZHIPU_PAYG_API_BASE
    else:
        api_base = _api_base_for_model(probe_model)
        if api_base:
            probe_kwargs["api_base"] = api_base
    try:
        await litellm.acompletion(**probe_kwargs)
    except Exception as exc:
        # Some providers (Anthropic included) return a generic "not found"
        # for an invalid key instead of a distinct auth error, to avoid
        # leaking which models exist to unauthenticated callers. Re-raise as
        # an explicit auth failure here so classify_exception (errors.py)
        # doesn't tell the user to `ollama pull` a cloud provider name.
        exc_name = type(exc).__name__
        message = str(exc)

        # A key that authenticates but has no credit is NOT an invalid key,
        # and telling the user to re-enter it sends them chasing the wrong
        # problem. Zhipu signals this as error 1113, OpenAI/Anthropic as
        # insufficient_quota / credit balance text. Surface it as its own
        # condition so the UI can say "top up" instead of "bad key".
        if (
            "1113" in message
            or "insufficient_quota" in message
            or "insufficient balance" in message.lower()
            or "credit balance" in message.lower()
            or "余额不足" in message
        ):
            raise RuntimeError(
                f"The {provider} key is valid, but the account has no credit or available quota. "
                f"Top up the account to use this provider."
            ) from exc

        # AuthenticationError is unambiguous. NotFoundError is not: it can
        # mean a bad key (some providers hide model existence from
        # unauthenticated callers) OR simply a probe model that no longer
        # exists on that provider. Report the ambiguity instead of asserting
        # the key is bad — the previous version asserted, and mislabelled a
        # working key as invalid when only the probe model name was stale.
        if "AuthenticationError" in exc_name:
            raise PermissionError(f"Invalid API key for {provider} (not authorized).") from exc
        if "NotFoundError" in exc_name:
            raise PermissionError(
                f"Could not verify the {provider} key: the provider returned "
                f"'not found' for probe model {probe_model}. This usually means the key is "
                f"invalid, but it can also mean that model was retired — check both."
            ) from exc
        raise
    return probe_model
