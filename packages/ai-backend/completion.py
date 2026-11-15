"""Inline (ghost-text) code completion — the Tab-completion path.

Deliberately separate from chat: a completion is a *fill-in-the-middle*
request, not a conversation. It has different prompting (raw code, no chat
framing), a much tighter latency budget, and different failure behaviour —
a completion that is slow or wrong should silently produce nothing rather
than surface an error, because it fires on every keystroke pause and a
visible error would be intolerable noise.

Latency honesty (spec Section 11): the 200ms P95 target only holds on a
machine with a GPU. CPU-only inference is 500ms-3s for these model sizes.
LATENCY_EXPECTATIONS below is served to the UI so the app can tell the user
what to expect on *their* hardware instead of promising a number it cannot
keep.
"""
from __future__ import annotations

import asyncio
import json

import httpx

OLLAMA_BASE_URL = "http://localhost:11434"

# Qwen2.5-Coder's fill-in-the-middle sentinels. FIM is what makes a
# completion aware of the code *after* the cursor, not just before —
# without it the model happily re-generates text that already exists below.
FIM_PREFIX = "<|fim_prefix|>"
FIM_SUFFIX = "<|fim_suffix|>"
FIM_MIDDLE = "<|fim_middle|>"

# Models whose FIM sentinels match the Qwen family's. A model not listed
# here still completes, just without suffix awareness (prefix-only prompt).
FIM_CAPABLE_PREFIXES = ("qwen2.5-coder", "qwen3-coder", "deepseek-coder", "starcoder")

DEFAULT_MODEL = "qwen2.5-coder:1.5b"

# Truncation bounds. A completion request must not carry the whole file:
# latency scales with prompt length, and the tokens that actually matter
# for a single-line suggestion are the ones nearest the cursor.
MAX_PREFIX_CHARS = 2000
MAX_SUFFIX_CHARS = 500

LATENCY_EXPECTATIONS = {
    "gpu_discrete": "50-200ms — suggestions feel instant.",
    "gpu_integrated": "300-800ms — a brief pause after you stop typing.",
    "cpu_only": "500ms-3s — noticeably behind your typing; consider a smaller model.",
}


def is_fim_capable(model: str) -> bool:
    return model.lower().startswith(FIM_CAPABLE_PREFIXES)


def build_prompt(*, prefix: str, suffix: str, model: str) -> str:
    """Fill-in-the-middle prompt when the model supports it, else prefix-only.

    Both halves are truncated from the cursor outward: the prefix keeps its
    *tail* and the suffix keeps its *head*, because the code immediately
    around the cursor is what determines the next token — dropping the far
    ends costs little and keeps the prompt short enough to stay fast.
    """
    prefix = prefix[-MAX_PREFIX_CHARS:]
    suffix = suffix[:MAX_SUFFIX_CHARS]
    if is_fim_capable(model):
        # Always use FIM for a capable model, even with an empty suffix. The
        # sentinels are what tell the base model "continue this code" rather
        # than "respond to this text"; dropping them for the no-suffix case
        # sends a bare prompt that the model answers conversationally.
        return f"{FIM_PREFIX}{prefix}{FIM_SUFFIX}{suffix}{FIM_MIDDLE}"
    return prefix


def clean_completion(text: str, *, suffix: str) -> str:
    """Trims model output down to something safe to insert as ghost text.

    Three real failure modes this guards against:
      1. Leaked FIM sentinels (models emit them when they run out of ideas).
      2. Re-generating the text that already follows the cursor, which would
         duplicate a closing brace or the rest of the line the user already
         typed.
      3. Runaway multi-line output — a ghost-text suggestion that dumps 40
         lines is worse than none, so it is capped.
    """
    for sentinel in (FIM_PREFIX, FIM_SUFFIX, FIM_MIDDLE, "<|endoftext|>", "<|file_sep|>"):
        text = text.replace(sentinel, "")

    # If the model started reproducing what's already after the cursor, cut
    # at that point rather than inserting a duplicate.
    stripped_suffix = suffix.strip()
    if stripped_suffix:
        head = stripped_suffix.splitlines()[0].strip()
        if head and len(head) > 3 and head in text:
            text = text.split(head)[0]

    lines = text.split("\n")
    if len(lines) > 8:
        text = "\n".join(lines[:8])

    # Trailing whitespace would render as an odd gap in ghost text; leading
    # whitespace is meaningful (indentation) so it is preserved.
    return text.rstrip()


async def complete(
    *,
    prefix: str,
    suffix: str = "",
    model: str = DEFAULT_MODEL,
    max_tokens: int = 128,
    timeout: float = 10.0,
    base_url: str = OLLAMA_BASE_URL,
) -> dict:
    """One inline completion from a local Ollama model.

    Never raises. A completion is speculative UI: if the daemon is down, the
    model is missing, or it takes too long, the honest response is an empty
    suggestion plus a reason the UI can log — not an exception that would
    have to be swallowed by every caller anyway.
    """
    prompt = build_prompt(prefix=prefix, suffix=suffix, model=model)
    payload = {
        "model": model,
        "prompt": prompt,
        "stream": False,
        # raw=True bypasses Ollama's chat template. Without it the FIM prompt
        # gets wrapped in the model's instruct framing and the model answers
        # *conversationally* — "It looks like you're trying to define a
        # function..." — instead of emitting code. Measured on
        # qwen2.5-coder:1.5b: chat-templated 3.6-6.0s of unusable prose vs.
        # raw ~1.9s returning `return a + b`. The FIM sentinels only mean
        # anything to the base model, so they require raw mode to work at all.
        "raw": True,
        "options": {
            "num_predict": max_tokens,
            # Low temperature: inline completion should be the predictable
            # continuation, not a creative one. High temperature here reads
            # as the editor guessing wildly.
            "temperature": 0.2,
            "top_p": 0.9,
            # Stop at a blank line: in FIM mode the model happily keeps
            # inventing whole extra functions after completing the one the
            # user is in (observed: "return a + b" followed by unrequested
            # subtract/multiply/divide). A blank line is the practical
            # boundary of "the thing being typed right now", and stopping
            # there also cuts latency, since generation ends sooner.
            "stop": ["\n\n", FIM_PREFIX, FIM_SUFFIX, "<|endoftext|>", "<|file_sep|>"],
        },
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(f"{base_url}/api/generate", json=payload)
            resp.raise_for_status()
            data = resp.json()
    except (httpx.ConnectError, httpx.TimeoutException, asyncio.TimeoutError):
        return {"completion": "", "model": model, "reason": "ollama_unreachable_or_timeout"}
    except httpx.HTTPStatusError as exc:
        return {"completion": "", "model": model, "reason": f"http_{exc.response.status_code}"}
    except (ValueError, json.JSONDecodeError):
        return {"completion": "", "model": model, "reason": "bad_response"}

    if "error" in data:
        # Most often "model not found" — surfaced as a reason so the UI can
        # prompt a pull, but still an empty suggestion rather than an error.
        return {"completion": "", "model": model, "reason": str(data["error"])}

    return {
        "completion": clean_completion(data.get("response", ""), suffix=suffix),
        "model": model,
        "reason": None,
    }
