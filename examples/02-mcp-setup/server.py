#!/usr/bin/env python3
"""A minimal MCP server over stdio. Standard library only; no network, no extra packages.

It exposes two harmless tools so you can check that your editor discovered and can call an MCP server:

  add_numbers(a, b)    -> the sum
  reverse_text(text)   -> the text reversed

Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout (the MCP stdio transport).
Logs go to stderr, never stdout, because stdout carries the protocol.
"""
import json
import sys

SERVER_INFO = {"name": "demo-tools", "version": "0.1.0"}

TOOLS = [
    {
        "name": "add_numbers",
        "description": "Add two numbers and return the sum.",
        "inputSchema": {
            "type": "object",
            "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
            "required": ["a", "b"],
        },
    },
    {
        "name": "reverse_text",
        "description": "Return the given text reversed.",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
]


def call_tool(name, arguments):
    if name == "add_numbers":
        return str(arguments["a"] + arguments["b"])
    if name == "reverse_text":
        return str(arguments["text"])[::-1]
    raise KeyError(name)


def handle(message):
    """Return a response dict for a request, or None for a notification."""
    method = message.get("method")
    msg_id = message.get("id")
    if msg_id is None:  # notification, e.g. notifications/initialized
        return None
    if method == "initialize":
        version = message.get("params", {}).get("protocolVersion", "2024-11-05")
        result = {"protocolVersion": version, "capabilities": {"tools": {}}, "serverInfo": SERVER_INFO}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = message.get("params", {})
        try:
            text = call_tool(params.get("name"), params.get("arguments") or {})
            result = {"content": [{"type": "text", "text": text}], "isError": False}
        except (KeyError, TypeError) as exc:
            result = {"content": [{"type": "text", "text": f"bad call: {exc}"}], "isError": True}
    elif method == "ping":
        result = {}
    else:
        return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"unknown method {method}"}}
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            response = handle(json.loads(line))
        except json.JSONDecodeError as exc:
            print(f"ignoring invalid JSON: {exc}", file=sys.stderr)
            continue
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
