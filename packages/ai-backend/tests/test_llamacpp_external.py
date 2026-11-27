"""Unit tests for llamacpp_external.py's check_interpreter() error handling
(v1.0.1 fix for B7: the interpreter-check used to collapse three distinct
failure modes into one raw, unhelpful str(exc) message). Real subprocess
spawns against real local executables (Python itself, a non-Python
executable), no mocking -- this is exactly the kind of subprocess-protocol
code where a mock would hide the real bug being fixed."""
from __future__ import annotations

import asyncio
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


# ---- a folder pasted instead of python.exe (pip show's "Location") ----------

def test_resolve_interpreter_path_leaves_a_file_alone(tmp_path):
    from llamacpp_external import resolve_interpreter_path

    exe = tmp_path / "python.exe"
    exe.write_text("")
    assert resolve_interpreter_path(str(exe)) == (str(exe), None)
    assert resolve_interpreter_path("/no/such/thing") == ("/no/such/thing", None)


def test_resolve_interpreter_path_strips_quotes_and_whitespace(tmp_path):
    from llamacpp_external import resolve_interpreter_path

    exe = tmp_path / "python.exe"
    exe.write_text("")
    assert resolve_interpreter_path(f'  "{exe}"  ')[0] == str(exe)


def test_site_packages_folder_resolves_to_the_owning_python(tmp_path):
    """The reported failure: pasting pip's Location
    (...\\Python312\\Lib\\site-packages) gave 'Access is denied'."""
    from llamacpp_external import resolve_interpreter_path

    install = tmp_path / "Python312"
    site = install / "Lib" / "site-packages"
    site.mkdir(parents=True)
    exe = install / "python.exe"
    exe.write_text("")
    resolved, note = resolve_interpreter_path(str(site))
    assert resolved == str(exe)
    assert "is a folder" in note and str(exe) in note
    assert resolve_interpreter_path(str(install))[0] == str(exe)
    assert resolve_interpreter_path(str(install / "Lib"))[0] == str(exe)


def test_venv_folders_resolve(tmp_path):
    from llamacpp_external import resolve_interpreter_path

    venv = tmp_path / "venv"
    (venv / "Scripts").mkdir(parents=True)
    (venv / "Scripts" / "python.exe").write_text("")
    assert resolve_interpreter_path(str(venv))[0] == str(venv / "Scripts" / "python.exe")
    posix = tmp_path / "venv2"
    (posix / "bin").mkdir(parents=True)
    (posix / "bin" / "python3").write_text("")
    assert resolve_interpreter_path(str(posix / "bin"))[0] == str(posix / "bin" / "python3")


def test_folder_without_any_python_is_left_for_check_to_explain(tmp_path):
    from llamacpp_external import resolve_interpreter_path

    empty = tmp_path / "nothing" / "here"
    empty.mkdir(parents=True)
    assert resolve_interpreter_path(str(empty)) == (str(empty), None)


@pytest.mark.asyncio
async def test_check_interpreter_explains_a_folder_instead_of_access_denied(tmp_path):
    ok, error = await check_interpreter(str(tmp_path))
    assert ok is False
    assert "is a folder" in error and "python.exe" in error
    assert "access is denied" not in error.lower()


def test_interpreter_route_resolves_a_folder_and_saves_the_python_path(tmp_path, monkeypatch):
    import llamacpp_client
    import llamacpp_external
    import main

    install = tmp_path / "Python312"
    site = install / "Lib" / "site-packages"
    site.mkdir(parents=True)
    (install / "python.exe").write_text("")
    saved = {}

    async def fake_check(path):
        saved["checked"] = path
        return True, None

    monkeypatch.setattr(llamacpp_external, "check_interpreter", fake_check)
    monkeypatch.setattr(llamacpp_client, "set_external_interpreter", lambda p: saved.__setitem__("saved", p))
    from fastapi.testclient import TestClient

    body = TestClient(main.app).post("/system/inference-backend/interpreter", json={"interpreter_path": str(site)}).json()
    assert body["ok"] is True
    assert body["interpreter_path"] == str(install / "python.exe")
    assert saved["checked"] == saved["saved"] == str(install / "python.exe")
    assert "is a folder" in body["note"]


@pytest.mark.asyncio
async def test_worker_complete_and_context_reload_with_a_fake_llama_cpp(tmp_path, monkeypatch):
    """Drives the real worker process with a stand-in llama_cpp module."""
    import sys

    from llamacpp_external import ExternalLlamaCppClient

    fake = tmp_path / "fake" / "llama_cpp.py"
    fake.parent.mkdir()
    fake.write_text(
        "class Llama:\n"
        "    made = 0\n"
        "    def __init__(self, model_path, n_gpu_layers=0, n_ctx=0, verbose=False, vocab_only=False):\n"
        "        Llama.made += 1\n"
        "        self.n_ctx = n_ctx\n"
        "        self.id = Llama.made\n"
        "    def create_chat_completion(self, messages, max_tokens=0, temperature=0, stream=False):\n"
        "        text = f'load#{self.id} ctx={self.n_ctx} msgs={len(messages)} last={messages[-1][\"content\"]}'\n"
        "        return {'choices': [{'message': {'content': text}}]}\n"
    )
    monkeypatch.setenv("PYTHONPATH", str(fake.parent))
    client = ExternalLlamaCppClient(sys.executable)
    try:
        model = tmp_path / "m.gguf"
        model.write_bytes(b"GGUF")
        await client.load(model, n_ctx=4096)
        first = await client.complete(messages=[{"role": "user", "content": "hi"}], max_tokens=8)
        assert first == "load#1 ctx=4096 msgs=1 last=hi"
        await client.load(model, n_ctx=4096)  # same model and context: stays loaded
        again = await client.complete(messages=[{"role": "user", "content": "a"}, {"role": "user", "content": "b"}])
        assert again.startswith("load#1") and "msgs=2" in again
        await client.load(model, n_ctx=8192)  # bigger context: must reload
        assert (await client.complete(messages=[{"role": "user", "content": "z"}])).startswith("load#2 ctx=8192")
    finally:
        await client.close()


def _fake_llama_cpp(tmp_path, body: str):
    fake = tmp_path / "fake" / "llama_cpp.py"
    fake.parent.mkdir(exist_ok=True)
    fake.write_text(body)
    return fake.parent


@pytest.mark.asyncio
async def test_worker_with_chatty_stderr_does_not_deadlock(tmp_path, monkeypatch):
    """Regression: unread stderr filled the OS pipe and froze the worker."""
    import sys

    from llamacpp_external import ExternalLlamaCppClient

    path = _fake_llama_cpp(
        tmp_path,
        "import sys\n"
        "class Llama:\n"
        "    def __init__(self, **kw):\n"
        "        sys.stderr.write('x' * 400000 + '\\n'); sys.stderr.flush()\n"
        "    def create_chat_completion(self, messages, **kw):\n"
        "        sys.stderr.write('y' * 400000 + '\\n'); sys.stderr.flush()\n"
        "        return {'choices': [{'message': {'content': 'z' * 200000}}]}\n",
    )
    monkeypatch.setenv("PYTHONPATH", str(path))
    client = ExternalLlamaCppClient(sys.executable)
    client.LOAD_TIMEOUT = client.REPLY_TIMEOUT = 20.0
    try:
        model = tmp_path / "m.gguf"
        model.write_bytes(b"GGUF")
        await client.load(model)
        reply = await client.complete(messages=[{"role": "user", "content": "hi"}])
        assert len(reply) == 200000  # also proves a >64 KB reply line is read whole
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_stuck_worker_times_out_with_a_clear_error(tmp_path, monkeypatch):
    import sys

    from llamacpp_external import ExternalLlamaCppClient, ExternalLlamaCppError

    path = _fake_llama_cpp(
        tmp_path,
        "import sys, time\n"
        "class Llama:\n"
        "    def __init__(self, **kw):\n"
        "        sys.stderr.write('loading tensors...\\n'); sys.stderr.flush()\n"
        "        time.sleep(60)\n",
    )
    monkeypatch.setenv("PYTHONPATH", str(path))
    client = ExternalLlamaCppClient(sys.executable)
    client.LOAD_TIMEOUT = 1.0
    model = tmp_path / "m.gguf"
    model.write_bytes(b"GGUF")
    with pytest.raises(ExternalLlamaCppError, match=r"no response for 1s.*loading tensors"):
        await client.load(model)
    await asyncio.wait_for(client._proc.wait(), 5)  # the stuck worker was killed
    assert client._proc.returncode is not None
    await client.close()
