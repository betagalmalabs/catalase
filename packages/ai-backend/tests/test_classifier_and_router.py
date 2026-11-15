"""Covers spec Test Case IDs: UT-01, UT-02, UT-03, UT-12."""
from classifier import classify_text
from router import HybridRouter


def test_ut01_realtime_classification():
    result = classify_text("fix typo in comment")
    assert result.score < 0.3
    assert result.tier == "REALTIME"


def test_ut02_expert_classification():
    result = classify_text("refactor auth system across 12 files with security review")
    assert result.score > 0.85
    assert result.tier == "EXPERT"


def test_ut03_privacy_mode_forces_local():
    router = HybridRouter()
    # Use a phrase that would otherwise route to a cloud tier, to prove
    # privacy_mode_strict actually overrides the classifier's decision.
    decision = router.classify(
        "refactor auth system across 12 files with security review",
        privacy_mode_strict=True,
        budget_remaining=5.0,
    )
    assert decision.model in {"qwen2.5-coder:7b", "llama3.1:8b"}
    assert decision.forced_local is True


def test_ut12_session_override_honoured():
    router = HybridRouter()
    router.set_override("claude-opus-4")
    for text in ["fix typo", "refactor everything across files", "why is this failing"]:
        decision = router.classify(text, budget_remaining=5.0)
        assert decision.model == "claude-opus-4"
