"""Task Complexity Classifier — rules-based v1 (spec Section 12, Phase 1).

Deliberately simple: keyword + heuristic scoring, no ML model yet (that's the
Advanced Hybrid Router, Phase 4 / MVP+). Must run in well under 50ms.
"""
from __future__ import annotations

from dataclasses import dataclass

REALTIME_MAX = 0.3
STANDARD_MAX = 0.6
ADVANCED_MAX = 0.85

EXPERT_KEYWORDS = (
    "security review",
    "security audit",
    "refactor auth",
    "cross-file",
    "architecture",
)
ADVANCED_KEYWORDS = (
    "why is",
    "failing",
    "stack trace",
    "traceback",
    "bug",
    "error",
)
REALTIME_MAX_TOKENS = 12


@dataclass
class ClassificationResult:
    score: float
    tier: str  # REALTIME | STANDARD | ADVANCED | EXPERT


def classify_text(text: str, *, cross_file_refs: int = 0) -> ClassificationResult:
    lowered = text.lower()
    token_count = len(text.split())

    if any(kw in lowered for kw in EXPERT_KEYWORDS) or cross_file_refs >= 5:
        return ClassificationResult(score=0.9, tier="EXPERT")

    if any(kw in lowered for kw in ADVANCED_KEYWORDS) or cross_file_refs >= 2:
        return ClassificationResult(score=0.7, tier="ADVANCED")

    if token_count <= REALTIME_MAX_TOKENS:
        return ClassificationResult(score=0.15, tier="REALTIME")

    return ClassificationResult(score=0.45, tier="STANDARD")
