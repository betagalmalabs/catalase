"""Standalone worker run by an EXTERNAL Python interpreter that has
llama-cpp-python installed (see llamacpp_external.py for the side that
launches this). Exists because the packaged app's ai-backend.exe is a
frozen PyInstaller binary with its own sealed Python environment — a user
running `pip install llama-cpp-python` on their system installs it
somewhere the frozen exe can never import from, no matter what. This
script is the actual bridge: the user points Settings at a real Python
interpreter (their system Python, or a venv) that has llama-cpp-python
installed, and the frozen backend spawns THAT interpreter to run this
script as a subprocess, talking over stdin/stdout instead of an in-process
import.

Protocol: one JSON object per line on stdin, one JSON object per line on
stdout. No framing beyond newlines — every message is a single line.

Requests (stdin):
  {"cmd": "check"}
    -> {"ok": true} if llama_cpp imports here, else {"ok": false, "error": "..."}
  {"cmd": "load", "model_path": "...", "n_gpu_layers": -1, "n_ctx": 4096}
    -> {"ok": true} or {"ok": false, "error": "..."}
  {"cmd": "stream_chat", "message": "...", "max_tokens": 1024}
    -> zero or more {"token": "..."} lines, then {"done": true} or {"ok": false, "error": "..."}
  {"cmd": "detect_source_quant", "model_path": "..."}
    -> {"ok": true, "quant": "Q4_K_M"} or {"ok": true, "quant": null}
  {"cmd": "quit"}
    -> process exits
"""
from __future__ import annotations

import json
import sys


def _write(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> int:
    llm = None
    loaded_path = None

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            _write({"ok": False, "error": f"malformed request: {exc}"})
            continue

        cmd = req.get("cmd")
        try:
            if cmd == "check":
                import llama_cpp  # noqa: F401

                _write({"ok": True})

            elif cmd == "load":
                from llama_cpp import Llama

                model_path = req["model_path"]
                if loaded_path != model_path or llm is None:
                    llm = Llama(
                        model_path=model_path,
                        n_gpu_layers=req.get("n_gpu_layers", 0),
                        n_ctx=req.get("n_ctx", 4096),
                        verbose=False,
                    )
                    loaded_path = model_path
                _write({"ok": True})

            elif cmd == "detect_source_quant":
                from llama_cpp import Llama

                probe = Llama(model_path=req["model_path"], vocab_only=True, verbose=False)
                file_type = probe.metadata.get("general.file_type")
                ftype_to_quant = {
                    "10": "Q2_K", "11": "Q3_K_S", "12": "Q3_K_M", "13": "Q3_K_L",
                    "2": "Q4_0", "14": "Q4_K_S", "15": "Q4_K_M",
                    "6": "Q5_0", "16": "Q5_K_S", "17": "Q5_K_M",
                    "18": "Q6_K", "7": "Q8_0", "1": "F16", "0": "F32",
                }
                _write({"ok": True, "quant": ftype_to_quant.get(str(file_type))})

            elif cmd == "stream_chat":
                if llm is None:
                    _write({"ok": False, "error": "No model loaded — send a 'load' command first."})
                    continue
                for chunk in llm.create_completion(req["message"], max_tokens=req.get("max_tokens", 1024), stream=True):
                    token = chunk["choices"][0]["text"]
                    if token:
                        _write({"token": token})
                _write({"done": True})

            elif cmd == "quit":
                return 0

            else:
                _write({"ok": False, "error": f"unknown cmd: {cmd!r}"})

        except ImportError as exc:
            _write({"ok": False, "error": f"llama_cpp not importable in this interpreter: {exc}"})
        except Exception as exc:
            _write({"ok": False, "error": str(exc)})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
