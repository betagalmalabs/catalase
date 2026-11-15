"""Unit tests for llamacpp_external.py's check_interpreter() error handling
(v1.0.1 fix for B7: the interpreter-check used to collapse three distinct
failure modes into one raw, unhelpful str(exc) message). Real subprocess
spawns against real local executables (Python itself, a non-Python
executable), no mocking -- this is exactly the kind of subprocess-protocol
code where a mock would hide the real bug being fixed."""
from __future__ import annotations

import shutil
import sys

import pytest

from llamacpp_external import check_interpreter


@pytest.mark.asyncio
async def test_check_interpreter_missing_path():
    ok, error = await check_interpreter("/no/such/path/to/python")
    assert ok is False
    assert "no file found" in error.lower()


@pytest.mark.asyncio
async def test_check_interpreter_non_python_executable():
    # cmd.exe on Windows (or /bin/echo-style equivalents elsewhere) never
    # speaks the worker's line-based JSON protocol -- its stdout won't be
    # valid JSON, so this must hit the json.JSONDecodeError branch and
    # return the new differentiated message, not a raw JSONDecodeError string.
    non_python = "C:\\Windows\\System32\\cmd.exe" if sys.platform == "win32" else "/bin/echo"
    ok, error = await check_interpreter(non_python)
    assert ok is False
    assert "does not behave like a python interpreter" in error.lower()
    assert "expecting value" not in error.lower()  # the old raw JSONDecodeError wording


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("node") is None, reason="requires node.exe on PATH")
async def test_check_interpreter_non_python_executable_that_exits_immediately():
    # Real regression found manually testing the packaged 1.0.6 build: an
    # executable that exits almost immediately (node.exe fails to parse
    # llamacpp_worker.py as JS and exits right away) closes its stdin
    # BEFORE check_interpreter's second write (the "quit" courtesy message,
    # sent after the first "check" write/read already completed). That
    # raised a raw ConnectionResetError("Connection lost") on the SECOND
    # write -- a different failure point than
    # test_check_interpreter_non_python_executable above, which uses
    # cmd.exe, a process that doesn't exit fast enough to hit this race --
    # which fell through to the generic `except OSError` handler and leaked
    # the cryptic OS string to the user instead of the intended "does not
    # behave like a Python interpreter" message. Must never regress: the
    # quit-message failure must be swallowed, never surface as the reported
    # error, since the actual check result was already determined by the
    # first read.
    node = shutil.which("node")
    ok, error = await check_interpreter(node)
    assert ok is False
    assert "does not behave like a python interpreter" in error.lower()
    assert "connection lost" not in error.lower()


@pytest.mark.asyncio
async def test_check_interpreter_valid_python_no_llama_cpp():
    # Regression guard: this is the ALREADY-correct path (worker.py's own
    # ImportError branch) that the B7 fix must not touch. Runs the real
    # current Python interpreter -- if llama_cpp happens to be installed in
    # this environment, this test only verifies ok is a bool, not the
    # specific message; the negative case is what matters for the fix.
    ok, error = await check_interpreter(sys.executable)
    if not ok:
        assert "not importable" in error.lower() or "llama_cpp" in error.lower()
