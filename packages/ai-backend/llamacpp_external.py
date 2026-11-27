"""Client for a llama.cpp worker running under an EXTERNAL Python
interpreter (see llamacpp_worker.py's module docstring for why this exists
— the short version: a packaged ai-backend.exe is a frozen PyInstaller
binary that can never import a separately pip-installed package, at all,
regardless of what the user installs on their system Python).

The interpreter path is user-configured (Settings > Local inference
backend > "External Python interpreter") and persisted the same way other
settings persist — main.py reads it from preferencesStore.js's JSON file
via the same IPC path other preferences use. This module only needs the
path string; it doesn't care how the caller obtained it.
"""
from __future__ import annotations

import asyncio
import json
import shutil
from collections.abc import AsyncIterator
from pathlib import Path


def default_interpreter_candidates() -> list[str]:
    """Best-effort guesses for where a user's own Python might live, shown
    in Settings as suggestions — never auto-selected without the user
    confirming, since silently running an arbitrary interpreter found on
    PATH would be a real trust boundary to cross without consent."""
    candidates = []
    for name in ("python3", "python"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    return candidates


class ExternalLlamaCppError(RuntimeError):
    pass


# Where a Python program lives relative to an install/venv folder, most
# specific first. Both Windows and POSIX layouts, since the check is cheap.
_INTERPRETER_NAMES = (
    "python.exe", "python3.exe", "Scripts/python.exe", "bin/python3", "bin/python", "python3", "python",
)


def _find_interpreter_in(folder: Path) -> Path | None:
    for name in _INTERPRETER_NAMES:
        candidate = folder / name
        try:
            if candidate.is_file():
                return candidate
        except OSError:
            continue
    return None


def resolve_interpreter_path(raw: str) -> tuple[str, str | None]:
    """Turns what a user typed into the Python program to run.

    `pip show llama-cpp-python` prints a *Location* that is a site-packages
    FOLDER, and that is easy to paste here by mistake; Windows then answers
    "Access is denied" when asked to run a folder. A file is used as-is. A
    folder is searched (itself, then up to four parents) for python.exe /
    python3, so site-packages, Lib, Scripts or the install folder all resolve
    to the interpreter that owns them. Returns (path, note); note says what
    was changed, for the UI to show. Surrounding quotes are stripped."""
    cleaned = raw.strip().strip('"').strip("'").strip()
    path = Path(cleaned)
    try:
        if path.is_file() or not path.is_dir():
            return cleaned, None
    except OSError:
        return cleaned, None
    for folder in [path, *list(path.parents)[:4]]:
        found = _find_interpreter_in(folder)
        if found is not None:
            return str(found), f"'{cleaned}' is a folder, so the Python program that owns it was used: {found}"
    return cleaned, None


async def check_interpreter(interpreter_path: str) -> tuple[bool, str | None]:
    """Real verification, not a guess: actually spawns the interpreter and
    asks it to import llama_cpp, rather than just checking the path exists
    — a real Python binary with no llama-cpp-python installed is a very
    plausible, common failure mode this must distinguish from "not a
    Python at all"."""
    if not Path(interpreter_path).exists():
        return False, f"No file found at {interpreter_path}"
    if Path(interpreter_path).is_dir():
        return False, (
            f"'{interpreter_path}' is a folder, not a Python program. Enter the full path to python.exe "
            "(for example C:\\Users\\you\\AppData\\Local\\Programs\\Python\\Python312\\python.exe; "
            "run `where python` in a terminal to find yours)."
        )
    worker = str(Path(__file__).parent / "llamacpp_worker.py")
    try:
        proc = await asyncio.create_subprocess_exec(
            interpreter_path, worker,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        # A program that is not Python can exit before this write lands, which
        # raises ConnectionResetError / BrokenPipeError here (a race: it depends
        # on how fast the process dies). Same verdict as no reply: not a Python.
        try:
            proc.stdin.write((json.dumps({"cmd": "check"}) + "\n").encode())
            await proc.stdin.drain()
        except (OSError, ConnectionError):
            proc.kill()
            return False, f"'{interpreter_path}' does not behave like a Python interpreter (no valid response received)."
        line = await asyncio.wait_for(proc.stdout.readline(), timeout=15.0)
        # REAL BUG FOUND & FIXED: a non-Python executable (e.g. node.exe,
        # which fails to parse the worker script and exits almost
        # immediately) closes its stdin before this "quit" message is sent.
        # That raised a raw ConnectionResetError("Connection lost") here --
        # a second, DIFFERENT write, not the "check" write above -- which
        # fell all the way through to the generic `except OSError` handler
        # below and leaked that cryptic OS-level string to the user instead
        # of the intended "does not behave like a Python interpreter"
        # message. By this point `line` has already been read (or the
        # 15s timeout above already fired), so the interpreter's actual
        # check result is already fully determined -- telling it to quit is
        # a courtesy for a well-behaved process, not something whose
        # failure should ever change what gets reported to the user.
        try:
            proc.stdin.write((json.dumps({"cmd": "quit"}) + "\n").encode())
            await proc.stdin.drain()
        except (OSError, ConnectionError):
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            proc.kill()
        result = json.loads(line.decode())
        if result.get("ok"):
            return True, None
        return False, result.get("error", "unknown error")
    except (json.JSONDecodeError, asyncio.TimeoutError):
        # Either stdout wasn't valid JSON (the interpreter isn't really
        # Python, e.g. cmd.exe echoing its own banner) or the process never
        # responded within the timeout (str(TimeoutError()) is often an
        # unhelpfully empty string) -- both point at "not a working Python
        # interpreter", not a specific importable/missing-package error.
        return False, f"'{interpreter_path}' does not behave like a Python interpreter (no valid response received)."
    except OSError as exc:
        return False, f"Could not run '{interpreter_path}': {exc.strerror or exc}"


async def install_llama_cpp_python(interpreter_path: str, *, timeout: float = 600.0) -> AsyncIterator[dict]:
    """Runs `<interpreter> -m pip install llama-cpp-python`, streaming raw
    stdout/stderr lines back as progress events -- mirrors
    claude_code_cli.py's install() (the existing precedent for "install an
    optional dependency the user opts into, streamed live"), same event
    shape so the renderer's progress UI can share one parsing path across
    both installers.

    Uses `-m pip` (not a bare `pip` on PATH) to guarantee the pip tied to
    THIS interpreter runs, not whichever `pip` happens to resolve first --
    the whole point of pointing at a specific interpreter is that it's the
    one llama.cpp will actually be imported from later.

    600s default (vs. npm install's 300s): llama-cpp-python has no
    universal prebuilt wheel for every platform/Python combination, so this
    can trigger a genuine from-source C++ build, not just a package
    download -- a real, sometimes minutes-long compile, not a flake if it
    takes a while.
    """
    if not Path(interpreter_path).exists():
        yield {"status": "error", "error": f"No file found at {interpreter_path}"}
        return

    try:
        proc = await asyncio.create_subprocess_exec(
            interpreter_path,
            "-m",
            "pip",
            "install",
            "llama-cpp-python",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
    except OSError as exc:
        yield {"status": "error", "error": f"Failed to start '{interpreter_path}': {exc}"}
        return

    assert proc.stdout is not None
    try:
        while True:
            line = await asyncio.wait_for(proc.stdout.readline(), timeout=timeout)
            if not line:
                break
            yield {"status": "progress", "line": line.decode("utf-8", errors="replace").rstrip()}
    except TimeoutError:
        proc.kill()
        await proc.wait()
        yield {"status": "error", "error": "pip install timed out -- llama-cpp-python may be compiling from source on this system; try again with more time, or install it manually in a terminal to see the full build output."}
        return
    except asyncio.CancelledError:
        # Client disconnected (e.g. Settings panel closed) mid-install --
        # kill the pip subprocess so it doesn't keep running as an orphan
        # and racing a later retry against the same site-packages, then
        # propagate so the StreamingResponse task actually finishes
        # instead of going zombie. Mirrors ollama_client.py's pull_model.
        proc.kill()
        await proc.wait()
        raise

    returncode = await proc.wait()
    if returncode == 0:
        yield {"status": "done"}
    else:
        yield {"status": "error", "error": f"pip install exited with code {returncode}."}


class ExternalLlamaCppClient:
    """Manages one long-lived worker subprocess under the configured
    external interpreter — mirrors LlamaCppClient's shape (load() then
    stream_chat()) so main.py's dispatch code doesn't need to know which
    one it's talking to, only that llamacpp_client.get_available_client()
    returned something real."""

    # Generous, but finite: a wedged worker must not freeze a chat forever.
    LOAD_TIMEOUT = 600.0  # reading a multi-GB model from a slow disk
    REPLY_TIMEOUT = 900.0  # no output at all for this long = stuck (long prompts on CPU are slow)
    STDERR_TAIL_BYTES = 4000

    def __init__(self, interpreter_path: str) -> None:
        self.interpreter_path = interpreter_path
        self._proc: asyncio.subprocess.Process | None = None
        self._loaded_model_path: str | None = None
        self._stderr_tail = b""
        self._stderr_task: asyncio.Task | None = None

    async def _drain_stderr(self, proc: asyncio.subprocess.Process) -> None:
        """Reads the worker's stderr continuously. Left unread, a chatty native
        library fills the OS pipe (a few KB to 64 KB) and the worker blocks on
        its next log line while we wait for its reply: a silent deadlock. Only
        the last few KB are kept, for error messages."""
        try:
            while True:
                chunk = await proc.stderr.read(8192)
                if not chunk:
                    return
                self._stderr_tail = (self._stderr_tail + chunk)[-self.STDERR_TAIL_BYTES :]
        except Exception:
            return

    def _stderr_text(self) -> str:
        return self._stderr_tail.decode(errors="replace").strip()[-500:]

    async def _ensure_worker(self) -> asyncio.subprocess.Process:
        if self._proc is not None and self._proc.returncode is None:
            return self._proc
        worker = str(Path(__file__).parent / "llamacpp_worker.py")
        self._stderr_tail = b""
        self._proc = await asyncio.create_subprocess_exec(
            self.interpreter_path, worker,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=16 * 1024 * 1024,  # one JSON line can hold a whole reply
        )
        self._stderr_task = asyncio.create_task(self._drain_stderr(self._proc))
        return self._proc

    async def _readline(self, proc: asyncio.subprocess.Process, timeout: float, what: str) -> bytes:
        """One stdout line, or a clear error (and a killed worker) if it never comes."""
        try:
            return await asyncio.wait_for(proc.stdout.readline(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            raise ExternalLlamaCppError(
                f"The llama.cpp worker gave no response for {int(timeout)}s while {what}, so it was stopped. "
                "The model may be too large for this machine; try a smaller one. "
                f"Worker log: {self._stderr_text() or '(empty)'}"
            ) from None

    async def _send(self, req: dict, *, timeout: float | None = None) -> dict:
        proc = await self._ensure_worker()
        proc.stdin.write((json.dumps(req) + "\n").encode())
        await proc.stdin.drain()
        line = await self._readline(proc, timeout or self.REPLY_TIMEOUT, f"running '{req.get('cmd')}'")
        if not line:
            await asyncio.sleep(0.05)  # let the drain task pick up the last of stderr
            raise ExternalLlamaCppError(f"External llama.cpp worker exited unexpectedly. stderr: {self._stderr_text()}")
        return json.loads(line.decode())

    async def load(self, model_path: Path, *, n_gpu_layers: int | None = None, n_ctx: int = 4096) -> None:
        result = await self._send({
            "cmd": "load",
            "model_path": str(model_path),
            "n_gpu_layers": n_gpu_layers if n_gpu_layers is not None else -1,
            "n_ctx": n_ctx,
        }, timeout=self.LOAD_TIMEOUT)
        if not result.get("ok"):
            raise ExternalLlamaCppError(result.get("error", "load failed"))
        self._loaded_model_path = str(model_path)

    async def detect_source_quant(self, model_path: Path) -> str | None:
        result = await self._send({"cmd": "detect_source_quant", "model_path": str(model_path)})
        if not result.get("ok"):
            return None
        return result.get("quant")

    async def stream_chat(self, *, message: str, max_tokens: int = 1024, chat: bool = False) -> AsyncIterator[str]:
        proc = await self._ensure_worker()
        request = {"cmd": "stream_chat", "message": message, "max_tokens": max_tokens}
        if chat:
            request["chat"] = True
        proc.stdin.write((json.dumps(request) + "\n").encode())
        await proc.stdin.drain()
        while True:
            line = await self._readline(proc, self.REPLY_TIMEOUT, "answering")
            if not line:
                await asyncio.sleep(0.05)
                raise ExternalLlamaCppError(f"External llama.cpp worker exited mid-stream. stderr: {self._stderr_text()}")
            msg = json.loads(line.decode())
            if "token" in msg:
                yield msg["token"]
            elif msg.get("done"):
                return
            elif not msg.get("ok", True):
                raise ExternalLlamaCppError(msg.get("error", "stream_chat failed"))

    async def complete(self, *, messages: list[dict], max_tokens: int = 2048) -> str:
        """One non-streaming chat turn over a whole message history."""
        result = await self._send({"cmd": "complete", "messages": messages, "max_tokens": max_tokens})
        if not result.get("ok"):
            raise ExternalLlamaCppError(result.get("error", "complete failed"))
        return result.get("text", "")

    async def close(self) -> None:
        if self._proc is not None and self._proc.returncode is None:
            try:
                self._proc.stdin.write((json.dumps({"cmd": "quit"}) + "\n").encode())
                await self._proc.stdin.drain()
                await asyncio.wait_for(self._proc.wait(), timeout=5.0)
            except Exception:
                self._proc.kill()
