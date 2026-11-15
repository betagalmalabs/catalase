"""Hybrid LLM Router v1 (spec Section 8.3 / Section 12 Phase 1).

Classifies a request, then maps the tier to a concrete model, honoring
privacy mode, budget-exceeded downgrade, and forced-EXPERT security tasks.
"""
from __future__ import annotations

from dataclasses import dataclass

from classifier import ClassificationResult, classify_text

TIER_MODELS = {
    "REALTIME": "qwen2.5-coder:7b",
    "STANDARD": "llama3.1:8b",
    "ADVANCED": "claude-sonnet-4",
    "EXPERT": "claude-opus-4",
}

TIER_ORDER = ["REALTIME", "STANDARD", "ADVANCED", "EXPERT"]

LOCAL_TIERS = {"REALTIME", "STANDARD"}
LOCAL_FALLBACK_MODEL = TIER_MODELS["REALTIME"]

BUDGET_LOW_THRESHOLD_FRACTION = 0.2
DEFAULT_BUDGET = 5.0

TASK_TYPES = ["chat", "commit_message", "pr_description", "explain_diff", "code_review"]


@dataclass
class RoutingDecision:
    tier: str
    model: str
    score: float
    downgraded: bool = False
    forced_local: bool = False


class HybridRouter:
    def __init__(self) -> None:
        self._session_override: str | None = None
        self._task_overrides: dict[str, str] = {}

    def set_override(self, model: str | None) -> None:
        self._session_override = model

    def set_task_override(self, task: str, model: str | None) -> None:
        if task not in TASK_TYPES:
            raise ValueError(f"unknown task type: {task!r}")
        if model is None:
            self._task_overrides.pop(task, None)
        else:
            self._task_overrides[task] = model

    def get_task_override(self, task: str) -> str | None:
        return self._task_overrides.get(task)

    def get_task_overrides(self) -> dict[str, str]:
        return dict(self._task_overrides)

    def classify(
        self,
        text: str,
        *,
        task: str | None = None,
        budget_remaining: float = DEFAULT_BUDGET,
        privacy_mode_strict: bool = False,
        cross_file_refs: int = 0,
        security_task: bool = False,
    ) -> RoutingDecision:
        # A per-task override (e.g. "always use claude-opus-4 for code_review")
        # wins over both the session-global override and tier classification —
        # it's the most specific signal the user configured.
        if task is not None and task in self._task_overrides:
            result = classify_text(text, cross_file_refs=cross_file_refs)
            return RoutingDecision(
                tier=result.tier, model=self._task_overrides[task], score=result.score
            )

        if self._session_override:
            result = classify_text(text, cross_file_refs=cross_file_refs)
            return RoutingDecision(
                tier=result.tier, model=self._session_override, score=result.score
            )

        result: ClassificationResult = classify_text(text, cross_file_refs=cross_file_refs)
        tier = result.tier

        if security_task:
            tier = "EXPERT"

        forced_local = False
        if privacy_mode_strict and tier not in LOCAL_TIERS:
            tier = "STANDARD"
            forced_local = True

        downgraded = False
        if budget_remaining is not None and budget_remaining < (
            DEFAULT_BUDGET * BUDGET_LOW_THRESHOLD_FRACTION
        ):
            idx = TIER_ORDER.index(tier)
            if idx > 0:
                tier = TIER_ORDER[idx - 1]
                downgraded = True

        model = TIER_MODELS[tier]
        return RoutingDecision(
            tier=tier,
            model=model,
            score=result.score,
            downgraded=downgraded,
            forced_local=forced_local,
        )
