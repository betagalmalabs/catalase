"""AI Humanizer / pattern breaker (spec Section 14, Phase 4 / MVP+).

Ethical scope lock (must not be relaxed without a product decision):
  - Writing-quality tool only, never marketed as "defeat AI detection."
  - Only activates on: .md, .txt, git commit messages, PR body fields, code
    comments. NEVER on .py/.ts/.go source code itself.
  - 100% local processing — never send text to a cloud model.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

ALLOWED_EXTENSIONS = {".md", ".txt"}
ALLOWED_CONTEXTS = {"commit_message", "pr_body", "code_comment"}

BANNED_TRANSITIONS = [
    "furthermore",
    "in addition",
    "it is important to note",
    "delving into",
    "leveraging",
    "it should be noted that",
    "it is worth mentioning",
]


@dataclass
class HumanizeRequest:
    text: str
    file_extension: str | None = None
    context: str | None = None
    tone: str = "natural"  # natural | technical | casual


def is_allowed(file_extension: str | None, context: str | None) -> bool:
    return (file_extension is not None and file_extension.lower() in ALLOWED_EXTENSIONS) or (
        context is not None and context in ALLOWED_CONTEXTS
    )


def strip_banned_transitions(text: str) -> str:
    result = text
    for phrase in BANNED_TRANSITIONS:
        result = re.sub(re.escape(phrase), "", result, flags=re.IGNORECASE)
    # Collapse doubled whitespace left behind by removals.
    return re.sub(r"[ \t]{2,}", " ", result).strip()


def sentence_length_coefficient_of_variation(text: str) -> float:
    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", text) if s.strip()]
    if len(sentences) < 2:
        return 0.0
    lengths = [len(s.split()) for s in sentences]
    mean = sum(lengths) / len(lengths)
    if mean == 0:
        return 0.0
    variance = sum((length - mean) ** 2 for length in lengths) / len(lengths)
    return (variance ** 0.5) / mean


def humanize(request: HumanizeRequest) -> str:
    """Rules-based pre-processing pass (transition filtering) that runs
    without an LLM. The full perplexity-injection / active-voice-conversion
    pipeline requires a local Ollama model call and is wired in main.py's
    /humanize endpoint once that route is added (Phase 4 build-out)."""
    if not is_allowed(request.file_extension, request.context):
        raise ValueError(
            "Humanizer only activates on .md/.txt files, commit messages, "
            "PR bodies, and code comments — refusing to process this input"
        )
    return strip_banned_transitions(request.text)
