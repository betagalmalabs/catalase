"""Structured error reporting for the ai-backend (spec UX-09: every error
must state what went wrong, why, and what to do next — never a bare
'Something went wrong').

Converts raw exceptions (litellm auth/rate-limit errors, httpx connection
errors, our own ValueErrors) into a typed {code, message, hint} shape the
renderer can react to distinctly (e.g. show an "Add API key" button for
MISSING_API_KEY, vs. a "check Ollama" hint for OLLAMA_UNREACHABLE).
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass
class CatalaseError:
    code: str
    message: str
    hint: str

    def to_dict(self) -> dict:
        return {"type": "error", "code": self.code, "message": self.message, "hint": self.hint}


class LocalBackendError(Exception):
    """A local-model failure whose cause and fix are already known (llama.cpp
    not set up, a tool-calling request llama.cpp cannot serve...), so it
    reaches the user as-is instead of as UNKNOWN_ERROR."""

    def __init__(self, code: str, message: str, hint: str):
        super().__init__(message)
        self.code, self.message, self.hint = code, message, hint


def classify_exception(exc: Exception, *, model: str) -> CatalaseError:
    """Map a raw exception to a structured, user-actionable error. Falls
    back to a generic-but-still-typed error for anything unrecognized,
    rather than ever leaking a bare Python traceback string to the UI."""
    exc_name = type(exc).__name__
    if isinstance(exc, LocalBackendError):
        return CatalaseError(code=exc.code, message=exc.message, hint=exc.hint)

    exc_text = str(exc)

    # Matched case-insensitively against several real provider phrasings
    # rather than one exact string. litellm wraps a missing key from an
    # OpenAI-compatible endpoint as InternalServerError carrying "Missing
    # credentials. Please pass an `api_key`..." — the previous check
    # required the literal "API Key", so that fell through to a bare
    # UNKNOWN_ERROR ("Something went wrong talking to 'openai/glm-4.6'"),
    # which told the user nothing about the actual fix. Observed live with
    # the Z.ai coding-plan models when no key was configured.
    lowered = exc_text.lower()
    missing_credential_phrases = (
        "missing credentials",
        "no api key",
        "api key not found",
        "openai_api_key",
        "incorrect api key",
        "invalid api key",
    )
    # Kept as a two-part check rather than the literal "missing api key":
    # providers name themselves in between, e.g. "Missing Anthropic API
    # Key". Collapsing it to one contiguous phrase silently stopped
    # matching that real Anthropic wording.
    missing_named_key = "missing" in lowered and "api key" in lowered
    if (
        "AuthenticationError" in exc_name
        or missing_named_key
        or any(p in lowered for p in missing_credential_phrases)
    ):
        return CatalaseError(
            code="MISSING_API_KEY",
            message=f"No API key configured for the provider behind '{model}'.",
            hint="Open Settings -> API Keys and add a key for this provider, or switch to a local Ollama model.",
        )

    # asyncio's StreamReader raises a bare ValueError when one line of a subprocess's output is longer than its
    # buffer. claude_code_cli reads with a large limit and skips such a line, so this is the backstop for any
    # other reader of a CLI stream; without it the turn ended as UNKNOWN_ERROR with no hint of the cause.
    if "chunk exceed the limit" in lowered or "chunk is longer than limit" in lowered:
        return CatalaseError(
            code="CLI_OUTPUT_TOO_LARGE",
            message=f"'{model}' produced a line of output too large to read.",
            hint="Ask for a smaller file or range (for example the first 200 lines), then retry.",
        )

    if "RateLimitError" in exc_name:
        return CatalaseError(
            code="RATE_LIMITED",
            message=f"The provider for '{model}' rate-limited this request.",
            hint="Wait a moment and retry, or switch to a different model in the model selector.",
        )

    # Checked BEFORE the connection branch below. A read timeout means the
    # server accepted the request and then took too long to answer -- on a
    # local model that is almost always a model too heavy for the machine
    # (prefill thrashing against RAM), not an unreachable daemon. Reporting
    # it as a connection failure sent users to check whether Ollama was
    # running when Ollama was running fine and simply could not finish.
    # Ordering matters: httpx.ConnectTimeout subclasses TimeoutException but
    # its name also contains "Connect", so the connection branch would claim
    # it first if this came after.
    if "Timeout" in exc_name or "timed out" in lowered:
        return CatalaseError(
            code="MODEL_TIMEOUT",
            message=f"'{model}' did not finish responding in time.",
            hint="This usually means the model is too large for this machine's memory. "
            "Try a smaller local model, close other applications to free RAM, or switch to a cloud model.",
        )

    if "ConnectError" in exc_name or "ConnectionError" in exc_name:
        return CatalaseError(
            code="CONNECTION_FAILED",
            message=f"Could not reach the backend for '{model}'.",
            hint="If this is a local model, confirm Ollama is running (`ollama serve`). Otherwise check your internet connection.",
        )

    if "NotFoundError" in exc_name or ("model" in exc_text.lower() and "not found" in exc_text.lower()):
        return CatalaseError(
            code="MODEL_NOT_FOUND",
            message=f"Model '{model}' was not found.",
            hint=f"If this is a local model, run `ollama pull {model}`. Otherwise check the model name in the selector.",
        )

    # Unrecognized failure — still typed and still actionable, just less
    # specific. Full exception is logged server-side (see main.py's
    # logger.exception call) for debugging; never shown raw to the user.
    return CatalaseError(
        code="UNKNOWN_ERROR",
        message=f"Something went wrong talking to '{model}'.",
        hint="Check the ai-backend logs for details, or try a different model.",
    )


# Terminal subsystem (TODO.md Phase 1, Error Handling). The PTY layer has
# its own distinct failure modes: a shell that isn't installed, a spawn that
# is refused by the OS, a process killed mid-run. These previously surfaced
# as raw text, which meant the user got a message with no indication of what
# to actually do — the exact failure UX-09 exists to prevent.
def classify_terminal_error(exc: Exception, *, shell: str | None = None) -> CatalaseError:
    exc_name = type(exc).__name__
    exc_text = str(exc)
    shell_label = shell or "the configured shell"

    if isinstance(exc, FileNotFoundError) or "ENOENT" in exc_text:
        return CatalaseError(
            code="TERMINAL_SHELL_NOT_FOUND",
            message=f"Could not start {shell_label} — the executable was not found.",
            hint="Set a different shell in Settings, or install the one configured for this workspace.",
        )

    if isinstance(exc, PermissionError) or "EACCES" in exc_text or "EPERM" in exc_text:
        return CatalaseError(
            code="TERMINAL_PERMISSION_DENIED",
            message=f"The operating system refused to start {shell_label}.",
            hint="Check that the shell is executable and that Catalase is allowed to spawn processes here.",
        )

    if "EPIPE" in exc_text or "closed" in exc_text.lower():
        return CatalaseError(
            code="TERMINAL_DISCONNECTED",
            message="The terminal session ended unexpectedly.",
            hint="Open a new terminal. If this keeps happening, the shell may be exiting on startup — check its rc/profile file.",
        )

    return CatalaseError(
        code="TERMINAL_ERROR",
        message=f"The terminal failed: {exc_name}.",
        hint=f"Details: {exc_text[:200]}" if exc_text else "Try opening a new terminal.",
    )


# AirLLM (TODO.md Phase 4). The adapter itself is not built yet, but the
# error shape is defined here so the subsystem cannot ship with ad-hoc
# strings the way the terminal did — the whole point of this module is that
# every subsystem reports errors the same way.
def classify_airllm_error(exc: Exception) -> CatalaseError:
    exc_text = str(exc)

    if "memory" in exc_text.lower() or isinstance(exc, MemoryError):
        return CatalaseError(
            code="AIRLLM_OUT_OF_MEMORY",
            message="Ran out of memory while running a large local model.",
            hint="AirLLM streams layers from disk and needs free RAM plus NVMe-class storage. Close other apps or pick a smaller model in the Marketplace.",
        )

    if "No such file" in exc_text or isinstance(exc, FileNotFoundError):
        return CatalaseError(
            code="AIRLLM_MODEL_NOT_FOUND",
            message="The requested AirLLM model is not downloaded.",
            hint="Install it from the Marketplace before queueing a task against it.",
        )

    return CatalaseError(
        code="AIRLLM_ERROR",
        message=f"The AirLLM task failed: {type(exc).__name__}.",
        hint=f"Details: {exc_text[:200]}" if exc_text else "Check the Activity Dashboard for the failed task.",
    )
