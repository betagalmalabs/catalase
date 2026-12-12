"""Cost Meter & Budget Cap (spec Section 4 / UT-04, IT-05, E2E-08, PT-09).

Token counting is arithmetic; provider pricing lives in data/pricing.json and
is refreshed by a scheduled job (Risk Register, Section 11) since providers
change prices without notice.
"""
from __future__ import annotations

import json
import math
import sys
from datetime import date
from pathlib import Path

# Prices live in data/pricing.json, not in this file. That file is refreshed
# weekly by .github/workflows/pricing-refresh.yml (scripts/pricing/
# update-pricing.mjs), which opens a pull request for a human to review. The
# unit is USD per 1K OUTPUT tokens: this meter counts output tokens only
# (add_tokens), so the number that matters is the provider's output price per
# million divided by 1000. input_per_1k is recorded in the file for reference
# but not metered, so the real bill is higher than this meter shows. Keys
# match the litellm-qualified model strings the renderer's model selector
# sends (renderer/src/modelSelector.js) plus the bare Ollama tags used for
# local models.
PRICING_PATH = Path(getattr(sys, "_MEIPASS", Path(__file__).parent)) / "data" / "pricing.json"
PRICING_SCHEMA_VERSION = 1
PRICING_UNIT = "usd_per_1k_output_tokens"


class PricingFileError(RuntimeError):
    """data/pricing.json is missing or invalid. Raised instead of returning a
    partial table: a missing price is metered as $0.00, which means the budget
    cap would silently never fire, so starting up broken is the safer failure."""


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def load_pricing(path: Path = PRICING_PATH) -> dict:
    """Read and validate the pricing file. Returns the parsed document."""
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise PricingFileError(f"pricing file not found: {path}") from None
    except (OSError, ValueError) as exc:
        raise PricingFileError(f"pricing file unreadable ({path}): {exc}") from None

    if not isinstance(doc, dict):
        raise PricingFileError(f"{path}: top level must be an object")
    if doc.get("schema_version") != PRICING_SCHEMA_VERSION:
        raise PricingFileError(f"{path}: schema_version must be {PRICING_SCHEMA_VERSION}, got {doc.get('schema_version')!r}")
    if doc.get("unit") != PRICING_UNIT:
        raise PricingFileError(f"{path}: unit must be {PRICING_UNIT!r}, got {doc.get('unit')!r}")
    try:
        date.fromisoformat(doc.get("last_verified", ""))
    except (TypeError, ValueError):
        raise PricingFileError(f"{path}: last_verified must be an ISO date (YYYY-MM-DD)") from None
    max_age = doc.get("max_age_days")
    if not isinstance(max_age, int) or isinstance(max_age, bool) or max_age <= 0:
        raise PricingFileError(f"{path}: max_age_days must be a positive integer")
    models = doc.get("models")
    if not isinstance(models, dict) or not models:
        raise PricingFileError(f"{path}: models must be a non-empty object")
    for name, entry in models.items():
        if not isinstance(entry, dict) or not _is_number(entry.get("output_per_1k")) or entry["output_per_1k"] < 0:
            raise PricingFileError(f"{path}: models[{name!r}].output_per_1k must be a number >= 0")
    return doc


_PRICING = load_pricing()

PRICE_PER_1K_TOKENS: dict[str, float] = {
    name: float(entry["output_per_1k"]) for name, entry in _PRICING["models"].items()
}

# When the file was last checked against published provider pricing. Providers
# change prices without notice (Risk Register, Section 11), and a stale table
# silently mis-reports spend: a budget cap built on wrong numbers is worse
# than no cap, because the user trusts it. The refresh job bumps this only
# when every refreshable model was confirmed; scheduled-checks.yml opens an
# issue once it passes PRICE_TABLE_MAX_AGE_DAYS.
PRICE_TABLE_LAST_VERIFIED: str = _PRICING["last_verified"]
PRICE_TABLE_MAX_AGE_DAYS: int = _PRICING["max_age_days"]


def price_table_age_days(today: str | None = None) -> int:
    """Days since the pricing table was last verified. Exposed rather than
    kept private so the staleness can be surfaced instead of the app
    quietly trusting old numbers."""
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
