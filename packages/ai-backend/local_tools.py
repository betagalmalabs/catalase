"""Tool calling for models run by llama.cpp.

llama-cpp-python returns plain text, not structured tool calls, and each model
family has its own native format. Instead of depending on the model's chat
template, Catalase describes the tools in the system prompt in the widely used
Hermes / Qwen format and parses the reply:

    <tool_call>
    {"name": "write_file", "arguments": {"path": "a.py", "content": "..."}}
    </tool_call>

Qwen, Hermes, Nemotron and most other instruct models trained on tools follow
this format; others usually do when told to. Everything here is pure (no
llama.cpp import), so it is unit-tested directly.
"""
from __future__ import annotations

import json
import re
import uuid

_TOOL_CALL_RE = re.compile(r"<tool_call>\s*(.*?)\s*</tool_call>", re.DOTALL)
_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL)
_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL)

TOOLS_PROMPT = """# Tools

You may call one or more functions to assist with the user query.

You are provided with function signatures within <tools></tools> XML tags:
<tools>
{tools}
</tools>

For each function call, return a json object with the function name and arguments within <tool_call></tool_call> XML tags:
<tool_call>
{{"name": <function-name>, "arguments": <args-json-object>}}
</tool_call>

Rules: call a function only when you need it, using exactly the names and argument names above. After a function result arrives, continue the task. When the task is finished, answer in plain text with no <tool_call>."""


def tool_names(tools: list[dict]) -> set[str]:
    names = set()
    for tool in tools or []:
        fn = tool.get("function") if isinstance(tool, dict) else None
        if isinstance(fn, dict) and fn.get("name"):
            names.add(str(fn["name"]))
    return names


def tools_prompt(tools: list[dict]) -> str:
    return TOOLS_PROMPT.format(tools="\n".join(json.dumps(t, ensure_ascii=False) for t in tools))


def _args_dict(arguments) -> dict:
    if isinstance(arguments, dict):
        return arguments
    if isinstance(arguments, str):
        try:
            value = json.loads(arguments)
        except ValueError:
            return {}
        return value if isinstance(value, dict) else {}
    return {}


def prepare_messages(messages: list[dict], tools: list[dict]) -> list[dict]:
    """OpenAI-style agent history -> plain chat messages a template can render:
    the tool list joins the system prompt, an assistant's tool_calls become
    <tool_call> text, and tool results become a user turn of <tool_response>."""
    out: list[dict] = []
    prompt = tools_prompt(tools) if tools else ""
    system_done = False
    pending_results: list[str] = []

    def flush_results() -> None:
        if pending_results:
            out.append({"role": "user", "content": "\n".join(pending_results)})
            pending_results.clear()

    for message in messages:
        role = message.get("role")
        content = message.get("content")
        content = content if isinstance(content, str) else ("" if content is None else json.dumps(content))
        if role == "tool":
            pending_results.append(f"<tool_response>\n{content}\n</tool_response>")
            continue
        flush_results()
        if role == "system":
            text = f"{content}\n\n{prompt}" if prompt and not system_done else content
            system_done = True
            out.append({"role": "system", "content": text})
        elif role == "assistant":
            parts = [content] if content else []
            for call in message.get("tool_calls") or []:
                fn = call.get("function") or {}
                payload = {"name": fn.get("name") or call.get("name"), "arguments": _args_dict(fn.get("arguments", call.get("arguments")))}
                parts.append(f"<tool_call>\n{json.dumps(payload, ensure_ascii=False)}\n</tool_call>")
            out.append({"role": "assistant", "content": "\n".join(parts)})
        else:
            out.append({"role": "user", "content": content})
    flush_results()
    if prompt and not system_done:
        out.insert(0, {"role": "system", "content": prompt})
    return out


def _as_call(obj, names: set[str]) -> dict | None:
    if not isinstance(obj, dict):
        return None
    fn = obj.get("function") if isinstance(obj.get("function"), dict) else obj
    name = fn.get("name")
    if name not in names:
        return None
    arguments = fn.get("arguments", fn.get("parameters", {}))
    return {"id": f"call_{uuid.uuid4().hex[:8]}", "name": name, "arguments": json.dumps(_args_dict(arguments), ensure_ascii=False)}


def parse_response(text: str, tools: list[dict]) -> dict:
    """Model text -> {"content": str, "tool_calls": [{"id","name","arguments"}] | None}
    (the shape litellm_adapter.agent_completion returns). Calls naming a tool that
    does not exist are ignored, so they come back as ordinary text."""
    names = tool_names(tools)
    text = _THINK_RE.sub("", text or "").strip()
    calls: list[dict] = []
    for block in _TOOL_CALL_RE.findall(text):
        try:
            call = _as_call(json.loads(block), names)
        except ValueError:
            call = None
        if call:
            calls.append(call)
    if calls:
        return {"content": _TOOL_CALL_RE.sub("", text).strip(), "tool_calls": calls}

    # Some models emit a bare JSON object (optionally in a code fence) instead of tags.
    candidates = [text, *_FENCE_RE.findall(text)]
    for candidate in candidates:
        try:
            value = json.loads(candidate.strip())
        except ValueError:
            continue
        found = [c for c in (_as_call(v, names) for v in (value if isinstance(value, list) else [value])) if c]
        if found:
            return {"content": "", "tool_calls": found}
    return {"content": text, "tool_calls": None}
