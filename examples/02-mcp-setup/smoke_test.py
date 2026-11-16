#!/usr/bin/env python3
"""Check server.py works, without Catalase or any model. Offline, standard library only.

    python smoke_test.py
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

REQUESTS = [
    {"jsonrpc": "2.0", "id": 1, "method": "initialize",
     "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "smoke", "version": "0"}}},
    {"jsonrpc": "2.0", "method": "notifications/initialized"},
    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "add_numbers", "arguments": {"a": 2, "b": 3}}},
    {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "reverse_text", "arguments": {"text": "abc"}}},
]


def main():
    payload = "\n".join(json.dumps(r) for r in REQUESTS) + "\n"
    proc = subprocess.run([sys.executable, os.path.join(HERE, "server.py")], input=payload,
                          capture_output=True, text=True, timeout=20)
    replies = {r["id"]: r for r in map(json.loads, proc.stdout.splitlines())}
    names = [t["name"] for t in replies[2]["result"]["tools"]]
    total = replies[3]["result"]["content"][0]["text"]
    reversed_text = replies[4]["result"]["content"][0]["text"]
    assert names == ["add_numbers", "reverse_text"], names
    assert total == "5", total
    assert reversed_text == "cba", reversed_text
    print("ok: tools", names, "| 2+3 =", total, "| reverse('abc') =", reversed_text)


if __name__ == "__main__":
    main()
