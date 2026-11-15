"""AirLLM background task queue (spec Section 8.2, Phase 4 / MVP+).

Caveat (spec Section 11): 20-30 seconds per token, background/batch tasks
ONLY. Requires NVMe SSD; CPU-only is minutes/token. Never expose to
interactive/realtime paths — the eligibility filter below enforces this.
"""
from __future__ import annotations

import asyncio
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from enum import Enum

NOT_ELIGIBLE_TASK_TYPES = {
    "autocomplete",
    "interactive_chat",
    "debugging",
    "inline_suggestion",
}
ELIGIBLE_TASK_TYPES = {
    "batch_codegen",
    "large_refactor",
    "overnight_scan",
    "doc_generation",
    "code_translation",
}


class TaskStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"


@dataclass
class AirLLMTask:
    id: str
    task_type: str
    prompt: str
    status: TaskStatus = TaskStatus.QUEUED
    progress: float = 0.0
    result: str | None = None


def is_eligible(task_type: str) -> bool:
    if task_type in NOT_ELIGIBLE_TASK_TYPES:
        return False
    return task_type in ELIGIBLE_TASK_TYPES


@dataclass
class AirLLMQueue:
    """FIFO background queue. `runner` is injected so tests can stub out the
    actual (slow, GPU-bound) AirLLM inference call."""

    runner: Callable[[AirLLMTask], Awaitable[str]] | None = None
    _tasks: dict[str, AirLLMTask] = field(default_factory=dict)
    _queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    _worker_task: asyncio.Task | None = field(default=None, repr=False)

    def submit(self, task_type: str, prompt: str) -> AirLLMTask:
        if not is_eligible(task_type):
            raise ValueError(
                f"task_type={task_type!r} is not eligible for AirLLM "
                "(interactive/realtime tasks must not be routed to background inference)"
            )
        task = AirLLMTask(id=str(uuid.uuid4()), task_type=task_type, prompt=prompt)
        self._tasks[task.id] = task
        self._queue.put_nowait(task.id)
        return task

    def get(self, task_id: str) -> AirLLMTask | None:
        return self._tasks.get(task_id)

    async def run_forever(self) -> None:
        while True:
            task_id = await self._queue.get()
            task = self._tasks[task_id]
            task.status = TaskStatus.RUNNING
            try:
                if self.runner:
                    task.result = await self.runner(task)
                task.status = TaskStatus.DONE
                task.progress = 1.0
            except Exception as exc:
                task.status = TaskStatus.FAILED
                task.result = str(exc)
            finally:
                self._queue.task_done()
