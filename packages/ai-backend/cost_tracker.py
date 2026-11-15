"""Cost Meter & Budget Cap (spec Section 4 / UT-04, IT-05, E2E-08, PT-09).

Token counting is arithmetic; provider pricing needs periodic manual sync
(Risk Register, Section 11) since providers change prices without notice.
"""
from __future__ import annotations

# USD per 1K tokens, output-weighted estimate. Sync this table periodically
# (Risk Register: "prices change without notice"). Keys match the litellm-
# qualified model strings the renderer's model selector actually sends
# (renderer/src/modelSelector.js) plus the bare Ollama tags used for local
# models — kept in sync manually since there's no shared source of truth
# between the JS selector and this Python pricing table yet.
PRICE_PER_1K_TOKENS = {
    "qwen2.5-coder:1.5b": 0.0,
    "qwen2.5-coder:7b": 0.0,
    "llama3.1:8b": 0.0,
    "anthropic/claude-sonnet-5": 0.003,
    "openai/gpt-4o": 0.0025,
    "gemini/gemini-2.0-flash": 0.0004,
    "openrouter/auto": 0.003,
    # Subscription / coding-plan providers. Billing happens entirely on the
    # vendor's side against a flat monthly fee, so Catalase has no basis to
    # meter them. $0.00 here is not a claim that the usage is free — it
    # means this tool cannot price it, and the UI says "subscription"
    # instead of showing a running total. Inventing a per-token number
    # would be actively misleading.
    "claude-code-cli": 0.0,
    "github-copilot-cli": 0.0,
    "openai-codex-cli": 0.0,
    "gemini-cli": 0.0,
    "qwen-code-cli": 0.0,
    "amazon-q-cli": 0.0,
    "opencode-cli": 0.0,
    "openai/glm-5.3": 0.0,
    "openai/glm-5.3-flash": 0.0,
    "openai/glm-4.6": 0.0,
    "openai/glm-4.5-air": 0.0,
}

# When the table above was last checked against published provider pricing.
# Providers change prices without notice (Risk Register, Section 11), and a
# stale table silently mis-reports spend — a budget cap built on wrong
# numbers is worse than no cap, because the user trusts it. The CI
# price-sync job opens an issue once this passes PRICE_TABLE_MAX_AGE_DAYS.
PRICE_TABLE_LAST_VERIFIED = "2026-09-01"
PRICE_TABLE_MAX_AGE_DAYS = 90


def price_table_age_days(today: str | None = None) -> int:
    """Days since the pricing table was last verified. Exposed rather than
    kept private so the staleness can be surfaced instead of the app
    quietly trusting old numbers."""
    from datetime import date

    verified = date.fromisoformat(PRICE_TABLE_LAST_VERIFIED)
    now = date.fromisoformat(today) if today else date.today()
    return (now - verified).days


def price_table_is_stale(today: str | None = None) -> bool:
    return price_table_age_days(today) > PRICE_TABLE_MAX_AGE_DAYS


# Context-window ceilings, tokens. Claude Code's VS Code extension shows a
# "how full is the context window" indicator so a user knows when a
# conversation is approaching the point where /compact (or here, the
# sliding-window truncation main.py's CHAT_HISTORY_TURNS already does)
# kicks in -- Catalase had no equivalent at all, since CostTracker tracked
# only output tokens (for $ pricing) and never set _last_input_tokens,
# which sat dead in last_totals() forever. Real, published context limits
# as of PRICE_TABLE_LAST_VERIFIED -- same staleness-tracking discipline as
# the price table above, since providers do raise these over time.
CONTEXT_WINDOW_TOKENS = {
    "qwen2.5-coder:1.5b": 32_768,
    "qwen2.5-coder:7b": 32_768,
    "llama3.1:8b": 131_072,
    "anthropic/claude-opus-5": 200_000,
    "anthropic/claude-sonnet-5": 200_000,
    "anthropic/claude-sonnet-4-6": 200_000,
    "anthropic/claude-haiku-4-5-20251001": 200_000,
    "openai/gpt-4o": 128_000,
    "gemini/gemini-2.0-flash": 1_048_576,
    "openrouter/auto": 128_000,  # varies by routed model; a conservative floor
    "claude-code-cli": 200_000,
    "github-copilot-cli": 128_000,
    "openai-codex-cli": 128_000,
    "gemini-cli": 1_048_576,
    "qwen-code-cli": 32_768,
    "amazon-q-cli": 128_000,
    "opencode-cli": 128_000,
    "openai/glm-5.3": 128_000,
    "openai/glm-5.3-flash": 128_000,
    "openai/glm-4.6": 128_000,
    "openai/glm-4.5-air": 128_000,
}
DEFAULT_CONTEXT_WINDOW_TOKENS = 32_768  # conservative floor for an unlisted model


def context_window_for(model: str) -> int:
    return CONTEXT_WINDOW_TOKENS.get(model, DEFAULT_CONTEXT_WINDOW_TOKENS)


def estimate_tokens(text: str) -> int:
    # Same ~4 chars/token approximation used throughout this module and the
    # spec's own stated estimates -- one estimator, not a second one that
    # could silently drift from CostTracker.add_tokens' math.
    return max(1, len(text) // 4)


class CostTracker:
    def __init__(self, default_budget: float = 5.0) -> None:
        self.default_budget = default_budget
        self._cumulative_cost = 0.0
        self._last_input_tokens = 0
        self._last_output_tokens = 0
        # /usage dashboard (Claude Code VS Code extension parity gap): a
        # per-model breakdown, not just one running total -- previously
        # only _cumulative_cost existed, so there was no way to answer
        # "which model is actually costing me money this session."
        self._per_model_cost: dict[str, float] = {}
        self._per_model_turns: dict[str, int] = {}

    def add_tokens(self, *, model: str, text: str) -> float:
        # Rough approximation: ~4 chars/token, matches spec's stated estimates.
        approx_tokens = estimate_tokens(text)
        self._last_output_tokens += approx_tokens
        price = PRICE_PER_1K_TOKENS.get(model)
        if price is None:
            # Found live (2026-09-30): once the model picker started surfacing
            # OpenRouter's individual models (modelSelector.js's
            # refreshOpenRouterModels, "openrouter/<vendor>/<model>" ids —
            # hundreds of them, one per real OpenRouter catalog entry), every
            # one of those exact ids was absent from this table, which only
            # ever had the single bare "openrouter/auto" key. .get(model, 0.0)
            # silently priced every real paid OpenRouter request at $0.00
            # forever -- the budget cap and cost meter were both lying for
            # anyone who picked a named OpenRouter model instead of "auto".
            # Hardcoding per-model OpenRouter prices isn't viable (the
            # catalog is 100+ entries and changes), so an unlisted
            # "openrouter/*" id falls back to the same table's "auto" rate as
            # a conservative, honest estimate instead of a silent $0 — this
            # matches "auto" itself being an estimate, not a claim of exact
            # per-model pricing. A genuinely unknown non-OpenRouter model
            # (should not happen given FALLBACK_CHAIN's closed candidate set,
            # but kept as a safety net) still falls back to 0.0, same as before.
            price = PRICE_PER_1K_TOKENS.get("openrouter/auto", 0.0) if model.startswith("openrouter/") else 0.0
        cost_delta = (approx_tokens / 1000) * price
        self._cumulative_cost += cost_delta
        self._per_model_cost[model] = self._per_model_cost.get(model, 0.0) + cost_delta
        return round(self._cumulative_cost, 6)

    def record_turn(self, *, model: str) -> None:
        # Called once per completed turn (not per token) so usage() can
        # report "N requests" per model, not just a cost figure.
        self._per_model_turns[model] = self._per_model_turns.get(model, 0) + 1

    def usage_breakdown(self) -> list[dict]:
        return [
            {"model": model, "cost": round(cost, 6), "turns": self._per_model_turns.get(model, 0)}
            for model, cost in sorted(self._per_model_cost.items(), key=lambda kv: kv[1], reverse=True)
        ]

    def record_input_tokens(self, *, prompt_text: str) -> None:
        # Called once per turn with the full outgoing prompt (the
        # history-augmented model_input string main.py builds, not just the
        # user's typed message) -- this is what actually occupies context
        # window space alongside the output tokens add_tokens() already
        # tracks. Previously never called anywhere, so last_totals()['input']
        # was permanently 0 and no context-usage indicator was possible.
        self._last_input_tokens = estimate_tokens(prompt_text)

    def context_usage(self, *, model: str) -> dict:
        window = context_window_for(model)
        used = self._last_input_tokens + self._last_output_tokens
        return {
            "used_tokens": used,
            "window_tokens": window,
            "fraction": round(min(1.0, used / window), 4) if window else 0.0,
        }

    def last_totals(self) -> dict:
        return {
            "input": self._last_input_tokens,
            "output": self._last_output_tokens,
        }

    def remaining(self, budget: float) -> float:
        return round(budget - self._cumulative_cost, 6)

    @property
    def cumulative_cost(self) -> float:
        return round(self._cumulative_cost, 6)

    def reset_session(self) -> None:
        self._cumulative_cost = 0.0
        self._last_input_tokens = 0
        self._last_output_tokens = 0
