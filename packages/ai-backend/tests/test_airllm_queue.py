"""Covers spec Test Case ID: UT-09."""
import asyncio

import pytest

from airllm_queue import AirLLMQueue, is_eligible


def test_eligibility_filter():
    assert is_eligible("batch_codegen") is True
    assert is_eligible("autocomplete") is False
    assert is_eligible("interactive_chat") is False


def test_ineligible_submit_raises():
    queue = AirLLMQueue()
    with pytest.raises(ValueError):
        queue.submit("autocomplete", "should never run in the background")


def test_ut09_fifo_execution_order():
    order: list[str] = []

    async def fake_runner(task):
        order.append(task.id)
        return "ok"

    async def main():
        queue = AirLLMQueue(runner=fake_runner)
        t1 = queue.submit("batch_codegen", "task 1")
        t2 = queue.submit("doc_generation", "task 2")
        worker = asyncio.create_task(queue.run_forever())
        await asyncio.sleep(0.05)
        worker.cancel()
        return t1, t2

    t1, t2 = asyncio.run(main())
    assert order == [t1.id, t2.id]
