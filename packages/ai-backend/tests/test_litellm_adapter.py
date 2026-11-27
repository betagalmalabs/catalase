"""Covers the local-vs-cloud routing split (spec Section 1, Pillar 5:
"One-Click Model Switching" — no config file, model string alone decides
the backend) and the fallback chain (spec Section 8/12, UT-05/IT-02:
"Claude 429 -> GLM-4 within 2s")."""
import litellm
import pytest

import litellm_adapter
from litellm_adapter import (
    agent_completion,
    is_local_model,
    provider_for_model,
    stream_completion,
    stream_completion_with_fallback,
    supports_thinking,
)


@pytest.mark.parametrize(
    "model,expected_local",
    [
        ("qwen2.5-coder:7b", True),
        ("qwen2.5-coder:1.5b", True),
        ("llama3.1:8b", True),
        ("hf.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q4_K_M", True),
        ("hf.co/bartowski/Qwen_Qwen3-8B-GGUF:Q4_K_M", True),
        ("claude-sonnet-4", False),
        ("claude-opus-4", False),
        ("gpt-4", False),
        ("glm-4", False),
        ("openrouter/anthropic/claude-3.5-sonnet", False),
    ],
)
def test_is_local_model(model, expected_local):
    assert is_local_model(model) is expected_local


@pytest.mark.parametrize(
    "model,expected_capable",
    [
        ("anthropic/claude-sonnet-5", True),
        ("anthropic/claude-opus-5", True),
        ("anthropic/claude-sonnet-4-6", False),  # only the 5-family supports extended thinking
        ("openai/gpt-4o", False),
        ("qwen2.5-coder:1.5b", False),
        ("ollama/qwen2.5-coder:1.5b", False),
    ],
)
def test_supports_thinking(model, expected_capable):
    assert supports_thinking(model) is expected_capable


@pytest.mark.asyncio
async def test_stream_one_sends_thinking_kwarg_only_for_capable_model_when_enabled(monkeypatch):
    """Confirms the real gating logic end-to-end: thinking=True only ever
    reaches litellm.acompletion's kwargs for a model supports_thinking()
    says yes to, using the real dict shape litellm's installed Anthropic
    adapter expects (confirmed by reading
    litellm/llms/anthropic/chat/transformation.py directly this session --
    a plain {"type": "enabled", "budget_tokens": N} dict is passed through
    verbatim as optional_params["thinking"])."""
    captured_kwargs = []

    async def fake_acompletion(**kwargs):
        captured_kwargs.append(kwargs)
        return _fake_stream(["ok"])

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    async for _ in litellm_adapter._stream_one(model="anthropic/claude-sonnet-5", message="hi", api_key="k", thinking=True):
        pass
    assert captured_kwargs[-1].get("thinking") == {"type": "enabled", "budget_tokens": litellm_adapter.DEFAULT_THINKING_BUDGET_TOKENS}

    async for _ in litellm_adapter._stream_one(model="openai/gpt-4o", message="hi", api_key="k", thinking=True):
        pass
    assert "thinking" not in captured_kwargs[-1]  # incapable model -- flag silently ignored, not forwarded

    async for _ in litellm_adapter._stream_one(model="anthropic/claude-sonnet-5", message="hi", api_key="k", thinking=False):
        pass
    assert "thinking" not in captured_kwargs[-1]  # capable model but flag off -- not sent


class _FakeToolCall:
    def __init__(self, id_, name, arguments):
        self.id = id_

        class _Fn:
            pass

        self.function = _Fn()
        self.function.name = name
        self.function.arguments = arguments


class _FakeMessage:
    def __init__(self, content, tool_calls=None):
        self.content = content
        self.tool_calls = tool_calls


class _FakeChoice:
    def __init__(self, message):
        self.message = message


class _FakeResponse:
    def __init__(self, message):
        self.choices = [_FakeChoice(message)]


@pytest.mark.asyncio
async def test_agent_completion_discards_hallucinated_tool_calls_when_no_tools_offered(monkeypatch):
    """Regression test: qwen2.5-coder:1.5b via Ollama was observed inventing
    a tool call (a tool NAME that was never in the schema) even when the
    request carried no tools/tool_choice at all — Plan mode's 'no action is
    even possible this turn' guarantee depends on agent_completion ignoring
    any tool_calls the model produces when the caller passed tools=[]."""

    async def fake_acompletion(**kwargs):
        assert "tools" not in kwargs
        assert "tool_choice" not in kwargs
        return _FakeResponse(_FakeMessage(None, tool_calls=[_FakeToolCall("call_1", "hallucinated_tool", "{}")]))

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    result = await agent_completion(model="qwen2.5-coder:1.5b", messages=[{"role": "user", "content": "plan this"}], tools=[])
    assert result["tool_calls"] is None


@pytest.mark.asyncio
async def test_agent_completion_keeps_real_tool_calls_when_tools_offered(monkeypatch):
    async def fake_acompletion(**kwargs):
        assert kwargs["tools"]
        assert kwargs["tool_choice"] == "auto"
        return _FakeResponse(_FakeMessage(None, tool_calls=[_FakeToolCall("call_1", "write_file", '{"path": "a.txt"}')]))

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    result = await agent_completion(
        model="qwen2.5-coder:1.5b",
        messages=[{"role": "user", "content": "do it"}],
        tools=[{"type": "function", "function": {"name": "write_file"}}],
    )
    assert result["tool_calls"] == [{"id": "call_1", "name": "write_file", "arguments": '{"path": "a.txt"}'}]


@pytest.mark.asyncio
async def test_agent_completion_routes_glm_to_zhipu_coding_host(monkeypatch):
    """Regression test: agent_completion built its request kwargs without
    ever calling _api_base_for_model, unlike _stream_one (plain chat) and
    test_key. A GLM/Z.ai agent-mode call therefore went to litellm's default
    api.openai.com instead of the coding-plan host, and failed regardless of
    key validity -- this is why Claude Pro/Max and GLM coding-plan models
    could not 'code' in agent mode while plain Ollama chat worked."""
    seen = {}

    async def fake_acompletion(**kwargs):
        seen.update(kwargs)
        return _FakeResponse(_FakeMessage("ok"))

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    await agent_completion(
        model="openai/glm-4.6",
        messages=[{"role": "user", "content": "hi"}],
        tools=[],
        api_key="fake-key",
    )
    assert seen.get("api_base") == litellm_adapter.ZHIPU_CODING_API_BASE


@pytest.mark.asyncio
async def test_cloud_model_without_key_raises_clean_auth_error(monkeypatch):
    """No API key is configured for the cloud provider — verify the stream
    surfaces a catchable exception (which main.py's chat handler turns into
    a WebSocket {type:'error'} message) rather than crashing, and that
    errors.py classifies it into a structured, user-actionable error.

    History of this test, because it drifted twice before being made
    deterministic: it originally called the LIVE Anthropic API and asserted
    on AuthenticationError; the API's anti-enumeration behavior switched to
    NotFoundError, so the assertion was widened. That still left the real
    problem — a unit test depending on the live internet AND local daemon
    state. Observed 2026-10-30 with Ollama down: litellm wrapped the
    failed provider attempt (and the local-fallback attempt's connection
    refusal to localhost:11434) as InternalServerError, failing the
    family assertion again. The property this test protects is
    CATCHABILITY + CLASSIFICATION — errors.py's classifier and main.py's
    handler only need "a raised exception", never one provider's current
    response shape — so the network boundary is now mocked at the seam the
    adapter actually calls (litellm.acompletion) and the provider's real
   -world response shape is irrelevant to the outcome."""
    from litellm.exceptions import AuthenticationError

    async def fake_acompletion(**kwargs):
        raise AuthenticationError(
            "litellm.AuthenticationError: no API key configured",
            llm_provider="anthropic",
            model=kwargs.get("model", "claude-sonnet-4"),
        )

    # Patch through litellm_adapter's OWN reference, not sys.modules['litellm'].
    # litellm_adapter.litellm is a _LazyLitellm proxy, not the real module —
    # and once ANY earlier test has patched an attribute through this same
    # proxy (test_agent_completion_routes_glm_to_zhipu_coding_host, directly
    # above, does), monkeypatch's teardown pins the real function into the
    # PROXY's instance dict, after which __getattr__ forwarding to the real
    # module is never consulted again — so a patch aimed at the real module
    # is silently shadowed and the test silently makes a REAL network call
    # (found by bisecting: this test passed alone, failed after its
    # neighbor). Same object, same attribute name the adapter's call sites
    # actually read; correct in both orders and in isolation.
    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    with pytest.raises(Exception) as exc_info:
        async for _ in stream_completion(model="claude-sonnet-4", message="hi"):
            pass

    # Catchable (the raises above proves it) and classified: main.py turns
    # the raw exception into a WebSocket error via classify_exception, and
    # an AuthenticationError specifically maps to MISSING_API_KEY — the
    # exact, user-actionable message a keyless cloud-model attempt should
    # produce (asserting the specific code, not just != the generic
    # UNKNOWN_ERROR fallback, so a classifier regression that silently
    # downgrades every auth error to "something went wrong" fails here).
    from errors import classify_exception

    classified = classify_exception(exc_info.value, model="claude-sonnet-4")
    assert classified.code == "MISSING_API_KEY", (
        f"expected MISSING_API_KEY, got code={classified.code!r}: {classified.message}"
    )


@pytest.mark.parametrize(
    "model,expected_provider",
    [
        ("claude-3-5-sonnet-20241022", "anthropic"),
        ("anthropic/claude-3-5-sonnet-20241022", "anthropic"),
        ("gpt-4o", "openai"),
        ("gemini-1.5-flash", "google"),
        ("glm-4-plus", "zhipu"),
        ("openai/glm-4-plus", "zhipu"),
        ("openai/gpt-4o", "openai"),
        ("openrouter/anthropic/claude-3.5-sonnet", "openrouter"),
        ("qwen2.5-coder:7b", None),
    ],
)
def test_provider_for_model(model, expected_provider):
    assert provider_for_model(model) == expected_provider


def _catalog_cloud_models():
    import json
    from pathlib import Path

    data = json.loads((Path(__file__).resolve().parents[1] / "data" / "model_catalog_baseline.json").read_text())
    models = data["models"] if isinstance(data, dict) else data
    return [m for m in models if "Cloud" in m.get("group", "")]


@pytest.mark.parametrize("entry", _catalog_cloud_models(), ids=lambda e: e["id"])
def test_every_catalog_cloud_id_resolves_to_its_declared_provider(entry):
    """The prefix table and the shipped catalog are edited independently, and
    nothing previously tied them together: the parametrized cases above are
    hand-written strings, so when the GLM-5 family shipped under a "zhipu/"
    prefix that PROVIDER_PREFIXES did not list, every GLM-5 request silently
    resolved to no provider. That meant no API key was attached and no
    api_base override was applied, so the call fell through to the global
    litellm.api_base -- Ollama on localhost:11434 -- and a cloud model failed
    looking like a local-server outage. Assert the two lists agree."""
    assert provider_for_model(entry["id"]) == entry["provider"]


@pytest.mark.parametrize("entry", _catalog_cloud_models(), ids=lambda e: e["id"])
def test_catalog_cloud_ids_dispatch_with_a_litellm_provider_prefix(entry):
    """A resolved provider is not enough: the string handed to litellm must
    also carry a prefix litellm itself understands. Z.ai is OpenAI-compatible,
    so "zhipu/..." has to go out as "openai/..." or litellm raises
    BadRequestError: LLM Provider NOT provided."""
    dispatched = litellm_adapter._litellm_model_string(entry["id"])
    assert not dispatched.startswith("zhipu/")
    assert dispatched.startswith(("anthropic/", "openai/", "gemini/", "openrouter/"))


class _FakeChunk:
    def __init__(self, text):
        self.choices = [type("Choice", (), {"delta": type("Delta", (), {"content": text})()})]


async def _fake_stream(chunks):
    for text in chunks:
        yield _FakeChunk(text)


def _make_acompletion_mock(*, fail_models=(), fail_exception_name="RateLimitError"):
    """Builds a fake litellm.acompletion that raises for any model in
    fail_models (using a real litellm exception class if one exists under
    that name, matching what a real 429/outage would actually raise) and
    otherwise returns a 2-chunk fake stream naming which model answered."""
    call_log = []

    # **kwargs absorbs per-call extras the adapter attaches for specific
    # providers (e.g. api_base for Zhipu's coding-plan host) without this
    # mock needing to enumerate each one.
    async def fake_acompletion(*, model, messages, stream, api_key=None, **kwargs):
        call_log.append(model)
        if model in fail_models:
            exc_cls = getattr(litellm, fail_exception_name, Exception)
            try:
                raise exc_cls(message="simulated failure", llm_provider="test", model=model)
            except TypeError:
                raise exc_cls("simulated failure")
        return _fake_stream([f"hello from {model} ", "(part 2)"])

    return fake_acompletion, call_log


@pytest.mark.asyncio
async def test_fallback_skips_providers_without_a_configured_key_then_raises_actionable_error(monkeypatch):
    fake_acompletion, call_log = _make_acompletion_mock()
    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    # With zero keys configured, every candidate (primary + both fallbacks)
    # is skipped without an attempt — and the function must not silently
    # yield nothing; it raises an actionable error instead (main.py's
    # classify_exception turns this into a real MISSING_API_KEY-shaped
    # message for the user, not a mysteriously empty response).
    with pytest.raises(RuntimeError, match="No provider with a configured API key"):
        async for _ in stream_completion_with_fallback(model="anthropic/claude-sonnet-5", message="hi", api_keys={}):
            pass

    assert call_log == []  # nothing was ever attempted — all three candidates skipped on the key check alone


@pytest.mark.asyncio
async def test_fallback_switches_to_next_provider_on_rate_limit(monkeypatch):
    fake_acompletion, call_log = _make_acompletion_mock(fail_models={"anthropic/claude-sonnet-5"})
    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    results = []
    async for used_model, delta in stream_completion_with_fallback(
        model="anthropic/claude-sonnet-5",
        message="hi",
        api_keys={"anthropic": "sk-primary", "zhipu": "sk-fallback"},
    ):
        results.append((used_model, delta))

    assert call_log == ["anthropic/claude-sonnet-5", "openai/glm-4.6"]
    assert all(used_model == "openai/glm-4.6" for used_model, _ in results)
    assert "".join(d for _, d in results) == "hello from openai/glm-4.6 (part 2)"


@pytest.mark.asyncio
async def test_fallback_does_not_retry_on_non_retryable_error(monkeypatch):
    """A bad-request-shaped error (the caller's own mistake, not a
    transient provider issue) must surface immediately, not silently try
    a different provider with the same malformed input."""
    fake_acompletion, call_log = _make_acompletion_mock(
        fail_models={"anthropic/claude-sonnet-5"}, fail_exception_name="BadRequestError"
    )
    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    with pytest.raises(Exception) as exc_info:
        async for _ in stream_completion_with_fallback(
            model="anthropic/claude-sonnet-5",
            message="hi",
            api_keys={"anthropic": "sk-primary", "zhipu": "sk-fallback"},
        ):
            pass

    assert "BadRequestError" in type(exc_info.value).__name__
    assert call_log == ["anthropic/claude-sonnet-5"]  # never tried the fallback


@pytest.mark.asyncio
async def test_fallback_exhausts_all_candidates_and_raises_last_error(monkeypatch):
    fake_acompletion, call_log = _make_acompletion_mock(
        fail_models={"anthropic/claude-sonnet-5", "openai/glm-4.6", "openai/gpt-4o"}
    )
    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)

    with pytest.raises(Exception) as exc_info:
        async for _ in stream_completion_with_fallback(
            model="anthropic/claude-sonnet-5",
            message="hi",
            api_keys={"anthropic": "k1", "zhipu": "k2", "openai": "k3"},
        ):
            pass

    assert "RateLimitError" in type(exc_info.value).__name__
    assert call_log == ["anthropic/claude-sonnet-5", "openai/glm-4.6", "openai/gpt-4o"]


# --- Zhipu / Z.ai coding-plan routing -------------------------------------
# A coding-plan key (docs.z.ai/devpack) is NOT billed on the pay-as-you-go
# host, which answers error 1113 "Insufficient balance" — indistinguishable
# from a dead account unless you know to switch hosts. That misdiagnosis
# marked a working key invalid across two sessions, so pin the behaviour.

def test_zhipu_models_route_to_the_coding_plan_host_by_default():
    assert litellm_adapter._api_base_for_model("openai/glm-4.6") == litellm_adapter.ZHIPU_CODING_API_BASE


def test_zhipu_api_base_is_overridable_for_pay_as_you_go_keys(monkeypatch):
    monkeypatch.setenv("ZHIPU_API_BASE", litellm_adapter.ZHIPU_PAYG_API_BASE)
    assert litellm_adapter._api_base_for_model("glm-4.6") == litellm_adapter.ZHIPU_PAYG_API_BASE


def test_non_zhipu_models_get_no_api_base_override():
    # They must fall through to litellm's own provider routing rather than
    # inheriting the module-level Ollama api_base.
    assert litellm_adapter._api_base_for_model("anthropic/claude-sonnet-5") is None
    assert litellm_adapter._api_base_for_model("openai/gpt-4o") is None


@pytest.mark.asyncio
async def test_zhipu_stream_attaches_the_coding_host(monkeypatch):
    seen = {}

    async def fake_acompletion(**kwargs):
        seen.update(kwargs)
        return _fake_stream(["ok"])

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)
    async for _ in litellm_adapter.stream_completion(model="openai/glm-4.6", message="hi", api_key="k"):
        pass
    assert seen["api_base"] == litellm_adapter.ZHIPU_CODING_API_BASE


@pytest.mark.asyncio
async def test_no_credit_is_reported_as_its_own_condition_not_a_bad_key(monkeypatch):
    """A key that authenticates but has no quota must not be reported as
    invalid — that sends the user to re-enter a perfectly good key."""

    async def fake_acompletion(**kwargs):
        raise Exception("Error code: 429 - {'error': {'code': '1113', 'message': 'Insufficient balance or no resource package. Please recharge.'}}")

    monkeypatch.setattr(litellm_adapter.litellm, "acompletion", fake_acompletion)
    with pytest.raises(RuntimeError, match="no credit"):
        await litellm_adapter.test_key(provider="zhipu", api_key="valid-but-broke")
