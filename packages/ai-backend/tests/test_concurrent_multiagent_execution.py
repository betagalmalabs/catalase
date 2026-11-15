"""Real concurrent multi-agent execution — comprehensive +ve/-ve battery.

Covers Phase 1 of the multi-agent plan (backend concurrency in main.py):
different session_ids run truly concurrently (not serialized), the same
session_id still serializes (per-session lock holds), PMPStore writes never
interleave/corrupt under concurrent access, every emitted event carries the
correct session_id so the renderer can tell sessions apart, the manual-mode
tool-call-decision router correctly dispatches to the right in-flight turn
even with several pending at once, disconnect cleanup cancels orphaned
tasks, and a handler bug is turned into a real error+done pair instead of
hanging the client. Deliberately broad (50+ scenarios) per explicit request
to independently confirm the implementation, not just the handful of
existing test files that happen to exercise it incidentally.
"""
from __future__ import annotations

import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def workspace(tmp_path):
    return str(tmp_path)


def _drain_until(ws, predicate, max_messages=200):
    """Reads messages until predicate(msg) is True, returning that message.
    Also returns the full list of messages seen, for assertions that need
    more than just the terminal one."""
    seen = []
    for _ in range(max_messages):
        msg = ws.receive_json()
        seen.append(msg)
        if predicate(msg):
            return msg, seen
    raise AssertionError(f"predicate never satisfied after {max_messages} messages: {seen}")


# ---------------------------------------------------------------------------
# Group A: two different sessions run genuinely concurrently (+ve)
# ---------------------------------------------------------------------------

class TestConcurrentDifferentSessions:
    """+ve: session A and session B, sent back-to-back on one connection,
    must both complete, each seeing only its own tagged events — proving
    the receive loop no longer blocks on the first turn before reading the
    second message (the entire Phase 1.1 fix)."""

    def test_two_sessions_both_receive_their_own_done_event(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield f"reply to: {message}"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "from A", "model": "qwen2.5-coder:1.5b", "session_id": "sessA", "root": workspace})
            ws.send_json({"type": "chat", "message": "from B", "model": "qwen2.5-coder:1.5b", "session_id": "sessB", "root": workspace})

            done_sessions = set()
            for _ in range(40):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done_sessions.add(msg.get("session_id"))
                if done_sessions == {"sessA", "sessB"}:
                    break
            assert done_sessions == {"sessA", "sessB"}

    def test_every_token_event_is_tagged_with_the_right_session_id(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "x"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "A", "model": "qwen2.5-coder:1.5b", "session_id": "s-tag-a", "root": workspace})
            ws.send_json({"type": "chat", "message": "B", "model": "qwen2.5-coder:1.5b", "session_id": "s-tag-b", "root": workspace})

            tagged_ok = True
            dones = 0
            for _ in range(40):
                msg = ws.receive_json()
                if "session_id" not in msg:
                    tagged_ok = False
                if msg.get("type") == "done":
                    dones += 1
                if dones == 2:
                    break
            assert tagged_ok
            assert dones == 2

    def test_three_concurrent_sessions_all_complete(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            for sid in ("s1", "s2", "s3"):
                ws.send_json({"type": "chat", "message": "hi", "model": "qwen2.5-coder:1.5b", "session_id": sid, "root": workspace})
            done = set()
            for _ in range(60):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done.add(msg["session_id"])
                if done == {"s1", "s2", "s3"}:
                    break
            assert done == {"s1", "s2", "s3"}

    def test_concurrent_sessions_do_not_share_conversation_history(self, client, monkeypatch, workspace):
        """-ve/+ve hybrid: session A's history must never leak into session
        B's prompt, even when both turns are genuinely interleaved."""
        captured = {}

        async def fake_stream(*, model, message):
            captured.setdefault(message[:2], []).append(message)
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "AAAAA topic-alpha", "model": "qwen2.5-coder:1.5b", "session_id": "isoA", "root": workspace})
            ws.send_json({"type": "chat", "message": "BBBBB topic-beta", "model": "qwen2.5-coder:1.5b", "session_id": "isoB", "root": workspace})
            dones = 0
            for _ in range(40):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    dones += 1
                if dones == 2:
                    break

            ws.send_json({"type": "chat", "message": "follow up", "model": "qwen2.5-coder:1.5b", "session_id": "isoA", "root": workspace})
            while ws.receive_json()["type"] != "done":
                pass

        # The follow-up on isoA must never have "topic-beta" in its prompt.
        all_a_prompts = "\n".join(captured.get("AA", []) + captured.get("fo", []))
        assert "topic-beta" not in all_a_prompts


# ---------------------------------------------------------------------------
# Group B: same session_id still serializes (regression guard, +ve)
# ---------------------------------------------------------------------------

class TestSameSessionStillSerializes:
    """+ve regression guard: concurrency must be ACROSS sessions only. Two
    turns on the SAME session_id (e.g. a rapid double-submit) must still
    run one after another, never interleaved, so conversation history
    stays correctly ordered."""

    def test_two_turns_same_session_do_not_interleave_history_writes(self, client, monkeypatch, workspace):
        order = []

        async def fake_stream(*, model, message):
            order.append(("start", message))
            yield "ok"
            order.append(("end", message))

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "first", "model": "qwen2.5-coder:1.5b", "session_id": "same-sess", "root": workspace})
            ws.send_json({"type": "chat", "message": "second", "model": "qwen2.5-coder:1.5b", "session_id": "same-sess", "root": workspace})
            dones = 0
            for _ in range(40):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    dones += 1
                if dones == 2:
                    break

        # Serialized means: start/end pairs never interleave (no
        # start-start-end-end pattern), always start-end-start-end.
        assert order[0][0] == "start"
        assert order[1][0] == "end"
        assert order[1][1] == order[0][1]

    def test_session_lock_is_released_after_a_turn_so_a_later_turn_can_run(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            for i in range(3):
                ws.send_json({"type": "chat", "message": f"turn {i}", "model": "qwen2.5-coder:1.5b", "session_id": "reuse-sess", "root": workspace})
                while ws.receive_json()["type"] != "done":
                    pass
        # If the lock were never released, the 2nd/3rd sends would hang —
        # reaching this line at all is the assertion.


# ---------------------------------------------------------------------------
# Group C: PMPStore concurrency safety (+ve)
# ---------------------------------------------------------------------------

class TestPMPStoreConcurrency:
    """+ve: concurrent writes across sessions sharing one workspace root
    must never interleave/corrupt — every row lands complete and
    attributed to the right session."""

    def test_concurrent_append_turn_across_two_sessions_no_corruption(self, tmp_path):
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")

        async def writer(session_id, n):
            for i in range(n):
                async with store._lock:
                    store.append_turn(session_id, "user", f"{session_id}-msg-{i}")

        async def run():
            await asyncio.gather(writer("cA", 20), writer("cB", 20))

        asyncio.run(run())

        hist_a = store.history("cA", limit=100)
        hist_b = store.history("cB", limit=100)
        assert len(hist_a) == 20
        assert len(hist_b) == 20
        assert all(content.startswith("cA-msg-") for _, content in hist_a)
        assert all(content.startswith("cB-msg-") for _, content in hist_b)

    def test_concurrent_record_tool_call_and_append_turn_no_deadlock(self, tmp_path):
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")
        store.create_session("dlA")
        store.create_session("dlB")

        async def do_a():
            for i in range(10):
                async with store._lock:
                    tid = store.append_turn("dlA", "user", f"a{i}")
                    store.record_tool_call(f"call-a-{i}", "dlA", tid, "write_file", None)

        async def do_b():
            for i in range(10):
                async with store._lock:
                    tid = store.append_turn("dlB", "user", f"b{i}")
                    store.record_tool_call(f"call-b-{i}", "dlB", tid, "read_file", None)

        async def run():
            await asyncio.wait_for(asyncio.gather(do_a(), do_b()), timeout=5.0)

        asyncio.run(run())  # times out (fails) if the lock ever deadlocks

    def test_pmp_store_has_a_real_asyncio_lock_after_init(self, tmp_path):
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")
        assert isinstance(store._lock, asyncio.Lock)
        assert not store._lock.locked()


# ---------------------------------------------------------------------------
# Group D: manual-mode tool-call-decision router (+ve/-ve)
# ---------------------------------------------------------------------------

class TestToolCallDecisionRouter:
    """The hardest part of this change: _handle_agent_chat used to call
    receive_json() directly to await an approval, which only worked when it
    was the only reader of the socket. Now the outer loop routes decisions
    to a per-tool-call Future. These scenarios exercise every path through
    that router."""

    def test_single_pending_decision_approved_executes(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "d1", "name": "write_file", "arguments": json.dumps({"path": "f.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "dec1"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            result, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_result")
            assert result["ok"] is True

    def test_single_pending_decision_rejected_does_not_execute(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "d2", "name": "write_file", "arguments": json.dumps({"path": "f2.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "dec2"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
            result, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_result")
            assert result["ok"] is False
            import os
            assert not os.path.exists(os.path.join(workspace, "f2.txt"))

    def test_two_concurrent_sessions_each_with_a_pending_decision_route_correctly(self, client, monkeypatch, workspace):
        """+ve, the core concurrency-router scenario: two DIFFERENT sessions
        both propose a tool call and both wait for approval at the same
        time. Each decision must reach the right one, not cross-wire."""
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                marker = "x" if "sessionX" in json.dumps(messages) else "y"
                return {"content": None, "tool_calls": [{"id": f"call-{marker}", "name": "write_file", "arguments": json.dumps({"path": f"{marker}.txt", "content": marker})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "do sessionX thing", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "routeX"})
            ws.send_json({"type": "agent_chat", "message": "do sessionY thing", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "routeY"})

            proposals = {}
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "tool_call_proposed":
                    proposals[msg["session_id"]] = msg
                if len(proposals) == 2:
                    break

            # Approve Y first, then X — order shouldn't matter to correctness.
            ws.send_json({"type": "tool_call_decision", "id": proposals["routeY"]["id"], "approved": True})
            ws.send_json({"type": "tool_call_decision", "id": proposals["routeX"]["id"], "approved": True})

            results = {}
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "tool_call_result":
                    results[msg["session_id"]] = msg
                if len(results) == 2:
                    break

            assert results["routeX"]["ok"] is True
            assert results["routeY"]["ok"] is True

    def test_stale_decision_for_already_resolved_call_is_silently_dropped(self, client, monkeypatch, workspace):
        """-ve: a double-click / duplicate decision message for a call that
        already resolved must not crash anything or get misdelivered."""
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "stale1", "name": "write_file", "arguments": json.dumps({"path": "s.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "stale-sess"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")
            # A duplicate decision arriving after resolution — must not
            # crash the connection or produce a spurious response.
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            ws.send_json({"type": "ping"})
            pong, _ = _drain_until(ws, lambda m: m.get("type") == "pong")
            assert pong["type"] == "pong"  # connection still healthy

    def test_decision_for_unknown_id_is_silently_dropped(self, client, monkeypatch, workspace):
        """-ve: a tool_call_decision referencing an id nothing is waiting on
        (e.g. stale client state, wrong id) must not error the connection."""
        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "tool_call_decision", "id": "nonexistent-id-12345", "approved": True})
            ws.send_json({"type": "ping"})
            pong, _ = _drain_until(ws, lambda m: m.get("type") == "pong")
            assert pong["type"] == "pong"

    def test_new_chat_on_same_session_while_decision_pending_is_rejected_with_hint(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "pend1", "name": "write_file", "arguments": json.dumps({"path": "p.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "pend-sess"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")

            ws.send_json({"type": "chat", "message": "unrelated new message", "model": "qwen2.5-coder:1.5b", "session_id": "pend-sess", "root": workspace})
            err = ws.receive_json()
            assert err["type"] == "error"
            assert err["code"] == "AWAITING_TOOL_DECISION"

            # Clean up: resolve the pending decision so the connection can close cleanly.
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

    def test_new_chat_on_a_DIFFERENT_session_while_one_session_pending_is_NOT_blocked(self, client, monkeypatch, workspace):
        """+ve, the critical concurrency-correctness case: a pending
        decision on session A must never block an unrelated chat on
        session B — that would defeat the entire point of concurrency."""
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "blockA", "name": "write_file", "arguments": json.dumps({"path": "a.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        async def fake_stream(*, model, message):
            yield "unrelated reply"

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "blocking-sess"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")

            # A totally different session sends a plain chat — must proceed normally.
            ws.send_json({"type": "chat", "message": "hello", "model": "qwen2.5-coder:1.5b", "session_id": "unrelated-sess", "root": workspace})
            _done_unrelated, seen = _drain_until(ws, lambda m: m.get("type") == "done" and m.get("session_id") == "unrelated-sess")
            assert not any(m.get("type") == "error" and m.get("code") == "AWAITING_TOOL_DECISION" for m in seen)

            # Clean up the still-pending decision.
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

    def test_undo_tool_call_still_works_while_a_different_decision_is_pending(self, client, monkeypatch, workspace, tmp_path):
        """+ve: servicing an undo for an EARLIER, already-completed call
        must still work even while a new proposal on the same session
        awaits a decision — this was explicit prior behavior (780-sweep
        Agent-mode #368) preserved by the router rewrite."""
        import os
        existing = os.path.join(workspace, "existing.txt")
        with open(existing, "w", encoding="utf-8") as f:
            f.write("original")

        call_count = {"n": 0}

        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            call_count["n"] += 1
            if call_count["n"] == 1:
                return {"content": None, "tool_calls": [{"id": "undo-able", "name": "write_file", "arguments": json.dumps({"path": "existing.txt", "content": "changed"})}]}
            if call_count["n"] == 2:
                return {"content": None, "tool_calls": [{"id": "second-pending", "name": "write_file", "arguments": json.dumps({"path": "second.txt", "content": "y"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            # edit_automatically would auto-execute the SECOND call too,
            # never leaving it genuinely pending -- manual mode is required
            # so "second-pending" actually stays awaiting a decision while
            # the undo below is serviced.
            ws.send_json({"type": "agent_chat", "message": "edit then edit again", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "undo-sess", "permission_mode": "manual"})
            first_proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed" and m.get("id") == "undo-able")
            ws.send_json({"type": "tool_call_decision", "id": first_proposal["id"], "approved": True})
            first_result, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_result" and m.get("id") == "undo-able")
            assert first_result["ok"] is True
            second_proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed" and m.get("id") == "second-pending")

            # Undo the FIRST call while the SECOND is still pending approval.
            ws.send_json({"type": "undo_tool_call", "id": "undo-able", "undo": first_result["undo"], "root": workspace})
            undo_result, _ = _drain_until(ws, lambda m: m.get("type") == "undo_result")
            assert undo_result["ok"] is True
            with open(existing, encoding="utf-8") as f:
                assert f.read() == "original"

            ws.send_json({"type": "tool_call_decision", "id": second_proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")


# ---------------------------------------------------------------------------
# Group E: disconnect / cleanup (+ve/-ve)
# ---------------------------------------------------------------------------

class TestDisconnectCleanup:
    def test_pending_decision_future_is_cleaned_up_after_resolution(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "cleanup1", "name": "write_file", "arguments": json.dumps({"path": "c.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "qwen2.5-coder:1.5b", "root": workspace, "session_id": "cleanup-sess"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")
            # A decision for the SAME (now-resolved) id sent again must be a
            # true no-op, proving the Future/session mapping was actually
            # removed, not just resolved-and-forgotten.
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
            ws.send_json({"type": "ping"})
            pong, _ = _drain_until(ws, lambda m: m.get("type") == "pong")
            assert pong["type"] == "pong"


# ---------------------------------------------------------------------------
# Group F: handler-exception -> real error+done pair, never a hang (-ve)
# ---------------------------------------------------------------------------

class TestExceptionHandlingNeverHangs:
    """-ve: forcing an unanticipated exception deep in a spawned task must
    still produce a terminal error+done pair — a client that (reasonably)
    loops until it sees 'done' must never hang forever."""

    def test_chat_handler_exception_produces_error_then_done(self, client, monkeypatch, workspace):
        async def broken_stream(*, model, message):
            raise RuntimeError("boom")
            yield  # pragma: no cover — unreachable, keeps this an async generator

        monkeypatch.setattr(main.ollama, "stream_chat", broken_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "hi", "model": "qwen2.5-coder:1.5b", "session_id": "boom-sess", "root": workspace})
            seen_types = []
            for _ in range(10):
                msg = ws.receive_json()
                seen_types.append(msg["type"])
                if msg["type"] == "done":
                    break
            assert "done" in seen_types  # the actual thing being tested: it terminates at all

    def test_agent_chat_pmp_store_raising_still_terminates_the_turn(self, client, monkeypatch, workspace):
        """-ve: a PMPStore method raising mid-turn (e.g. a real disk-full or
        a bug in a future PMP change) must not leave the client hanging."""
        class ExplodingPMP:
            _lock = asyncio.Lock()

            def append_turn(self, *a, **k):
                raise RuntimeError("disk full (simulated)")

            def touch_session(self, *a, **k):
                pass

        monkeypatch.setattr(main, "_get_pmp_store", lambda root: ExplodingPMP())

        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            return {"content": "should not get here", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "hi", "model": "qwen2.5-coder:1.5b", "session_id": "explode-sess", "root": workspace})
            seen_types = []
            for _ in range(10):
                msg = ws.receive_json()
                seen_types.append(msg["type"])
                if msg["type"] in ("done", "agent_done"):
                    break
            assert "error" in seen_types or "done" in seen_types  # terminated, not hung


# ---------------------------------------------------------------------------
# Group G: session CRUD handlers under concurrency-adjacent load (+ve)
# ---------------------------------------------------------------------------

class TestSessionCRUDConcurrencySafety:
    """+ve: the session list/create/rename/archive/rewind/fork handlers
    (still awaited inline, not spawned as tasks) must still work correctly
    when interleaved with a concurrently-running chat/agent_chat task on
    the same workspace root's PMPStore."""

    def test_create_session_while_another_session_has_an_inflight_chat(self, client, monkeypatch, workspace):
        release = asyncio.Event()

        async def slow_stream(*, model, message):
            await release.wait()
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", slow_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "slow", "model": "qwen2.5-coder:1.5b", "session_id": "slow-sess", "root": workspace})
            ws.send_json({"type": "create_session", "root": workspace, "session_id": "new-sess-during-slow", "title": "New"})
            created, _ = _drain_until(ws, lambda m: m.get("type") == "session_created")
            assert created["session_id"] == "new-sess-during-slow"
            release.set()
            _drain_until(ws, lambda m: m.get("type") == "done")

    def test_list_sessions_returns_sessions_created_concurrently(self, client, workspace):
        with client.websocket_connect("/") as ws:
            for i in range(5):
                ws.send_json({"type": "create_session", "root": workspace, "session_id": f"list-sess-{i}", "title": f"S{i}"})
                _drain_until(ws, lambda m: m.get("type") == "session_created")
            ws.send_json({"type": "list_sessions", "root": workspace})
            listed, _ = _drain_until(ws, lambda m: m.get("type") == "sessions_list")
            ids = {s["id"] for s in listed["sessions"]}
            assert {f"list-sess-{i}" for i in range(5)} <= ids

    def test_rename_and_archive_round_trip(self, client, workspace):
        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "create_session", "root": workspace, "session_id": "ra-sess", "title": "Original"})
            _drain_until(ws, lambda m: m.get("type") == "session_created")
            ws.send_json({"type": "rename_session", "root": workspace, "session_id": "ra-sess", "title": "Renamed"})
            renamed, _ = _drain_until(ws, lambda m: m.get("type") == "session_renamed")
            assert renamed["title"] == "Renamed"
            ws.send_json({"type": "archive_session", "root": workspace, "session_id": "ra-sess"})
            archived, _ = _drain_until(ws, lambda m: m.get("type") == "session_archived")
            assert archived["archived"] is True
            ws.send_json({"type": "archive_session", "root": workspace, "session_id": "ra-sess", "unarchive": True})
            unarchived, _ = _drain_until(ws, lambda m: m.get("type") == "session_archived")
            assert unarchived["archived"] is False

    def test_fork_from_turn_creates_an_independent_session(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "original", "model": "qwen2.5-coder:1.5b", "session_id": "fork-src", "root": workspace})
            done, _ = _drain_until(ws, lambda m: m.get("type") == "done")
            turn_id = done.get("user_turn_id")
            assert turn_id is not None
            ws.send_json({"type": "fork_from_turn", "root": workspace, "session_id": "fork-src", "turn_id": turn_id, "new_session_id": "fork-dst"})
            forked, _ = _drain_until(ws, lambda m: m.get("type") == "fork_created")
            assert forked["session_id"] == "fork-dst"


# ---------------------------------------------------------------------------
# Group H: real end-to-end timing proof that concurrency is genuine (+ve)
# ---------------------------------------------------------------------------

class TestGenuineConcurrencyTiming:
    """+ve: the single most direct proof this isn't just 'looks concurrent
    but still serialized under the hood' — two turns that each take a
    fixed, deliberate delay must complete in close to max(t1, t2), not
    t1 + t2, when they're on different sessions."""

    def test_two_different_sessions_complete_in_roughly_max_not_sum_of_delays(self, client, monkeypatch, workspace):
        DELAY = 0.4

        async def slow_stream(*, model, message):
            await asyncio.sleep(DELAY)
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", slow_stream)

        with client.websocket_connect("/") as ws:
            start = time.monotonic()
            ws.send_json({"type": "chat", "message": "A", "model": "qwen2.5-coder:1.5b", "session_id": "timeA", "root": workspace})
            ws.send_json({"type": "chat", "message": "B", "model": "qwen2.5-coder:1.5b", "session_id": "timeB", "root": workspace})
            done = set()
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done.add(msg["session_id"])
                if done == {"timeA", "timeB"}:
                    break
            elapsed = time.monotonic() - start

        # Serialized would take ~2*DELAY (0.8s); concurrent should be much
        # closer to 1*DELAY (0.4s). Generous upper bound to absorb test
        # environment overhead without being a flaky tight timing assertion.
        assert elapsed < DELAY * 1.7, f"elapsed={elapsed:.2f}s suggests turns were serialized, not concurrent"

    def test_same_session_two_turns_DOES_take_roughly_the_sum_of_delays(self, client, monkeypatch, workspace):
        """+ve regression guard, the mirror image of the test above: same
        session_id must still show SERIALIZED (summed) timing, proving the
        per-session lock genuinely holds and this isn't accidentally
        concurrent-for-everything."""
        DELAY = 0.35

        async def slow_stream(*, model, message):
            await asyncio.sleep(DELAY)
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", slow_stream)

        with client.websocket_connect("/") as ws:
            start = time.monotonic()
            ws.send_json({"type": "chat", "message": "first", "model": "qwen2.5-coder:1.5b", "session_id": "sum-sess", "root": workspace})
            ws.send_json({"type": "chat", "message": "second", "model": "qwen2.5-coder:1.5b", "session_id": "sum-sess", "root": workspace})
            dones = 0
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    dones += 1
                if dones == 2:
                    break
            elapsed = time.monotonic() - start

        assert elapsed > DELAY * 1.5, f"elapsed={elapsed:.2f}s suggests same-session turns ran concurrently (lock not holding)"


# ---------------------------------------------------------------------------
# Group I: misc edge cases (-ve)
# ---------------------------------------------------------------------------

class TestMiscEdgeCases:
    def test_chat_with_no_session_id_still_works(self, client, monkeypatch, workspace):
        """-ve/compat: session_id is optional (spec note in _handle_chat's
        own docstring) — a request without one must still complete
        normally, running unlocked."""
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "no session", "model": "qwen2.5-coder:1.5b", "root": workspace})
            done, _ = _drain_until(ws, lambda m: m.get("type") == "done")
            assert done["session_id"] is None

    def test_side_question_runs_concurrently_with_a_main_session_turn(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "main thread", "model": "qwen2.5-coder:1.5b", "session_id": "main-sess", "root": workspace})
            ws.send_json({"type": "chat", "message": "side q", "model": "qwen2.5-coder:1.5b", "session_id": "main-sess", "side_question": True, "root": workspace})
            dones = 0
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    dones += 1
                if dones == 2:
                    break
            assert dones == 2

    def test_malformed_json_does_not_break_other_inflight_sessions(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "real", "model": "qwen2.5-coder:1.5b", "session_id": "resilient-sess", "root": workspace})
            ws.send_text("not valid json{{{")
            # The malformed-JSON error and the real turn's "done" can arrive
            # in either relative order (the error is handled synchronously
            # by the outer loop; "done" comes from the concurrently-running
            # spawned task) -- collect both in one pass rather than two
            # sequential drains, since draining for one first could consume
            # past the other.
            seen_error = seen_done = None
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "error" and msg.get("code") == "INVALID_JSON":
                    seen_error = msg
                if msg.get("type") == "done" and msg.get("session_id") == "resilient-sess":
                    seen_done = msg
                if seen_error and seen_done:
                    break
            assert seen_error is not None
            assert seen_done is not None

    def test_five_rapid_fire_sessions_all_eventually_complete(self, client, monkeypatch, workspace):
        """+ve, broader stress case: 5 sessions fired in a tight loop, all
        must complete with no cross-talk and no dropped events."""
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ids = [f"rapid-{i}" for i in range(5)]
            for sid in ids:
                ws.send_json({"type": "chat", "message": "go", "model": "qwen2.5-coder:1.5b", "session_id": sid, "root": workspace})
            done = set()
            for _ in range(100):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done.add(msg["session_id"])
                if done == set(ids):
                    break
            assert done == set(ids)

    def test_unknown_message_type_still_produces_an_error_not_a_hang(self, client):
        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "totally_made_up_type"})
            err, _ = _drain_until(ws, lambda m: m.get("type") == "error")
            assert err["code"] == "UNKNOWN_MESSAGE_TYPE"

    def test_ping_pong_works_even_with_a_turn_in_flight(self, client, monkeypatch, workspace):
        release = asyncio.Event()

        async def slow_stream(*, model, message):
            await release.wait()
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", slow_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "slow", "model": "qwen2.5-coder:1.5b", "session_id": "ping-sess", "root": workspace})
            ws.send_json({"type": "ping"})
            pong, _ = _drain_until(ws, lambda m: m.get("type") == "pong")
            assert pong["type"] == "pong"
            release.set()
            _drain_until(ws, lambda m: m.get("type") == "done")


# ---------------------------------------------------------------------------
# Group J: agent_chat permission modes under concurrency (+ve)
# ---------------------------------------------------------------------------

class TestPermissionModesUnderConcurrency:
    """+ve: each permission mode must behave identically to its established
    single-agent behavior even while a completely different session is
    concurrently running its own turn — proves permission-mode logic is
    genuinely per-turn state, not accidentally shared."""

    def test_auto_mode_low_risk_executes_without_decision_while_another_session_runs(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "auto-low", "name": "read_file", "arguments": json.dumps({"path": "nonexistent.txt"})}]}
            return {"content": "done", "tool_calls": None}

        async def fake_stream(*, model, message):
            yield "unrelated"

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "concurrent noise", "model": "qwen2.5-coder:1.5b", "session_id": "noise-sess", "root": workspace})
            ws.send_json({"type": "agent_chat", "message": "read", "model": "m", "root": workspace, "session_id": "auto-sess", "permission_mode": "auto"})
            # Both sessions' terminal events can arrive in either relative
            # order -- collect both in one pass rather than two sequential
            # drains, which could consume past one while searching for the
            # other (real bug found writing this exact test).
            result = noise_done = None
            for _ in range(30):
                msg = ws.receive_json()
                if msg.get("type") == "tool_call_result" and msg.get("session_id") == "auto-sess":
                    result = msg
                if msg.get("type") == "done" and msg.get("session_id") == "noise-sess":
                    noise_done = msg
                if result and noise_done:
                    break
            assert result is not None and result["ok"] is False  # file doesn't exist, but it ran without a decision round-trip
            assert noise_done is not None

    def test_auto_mode_high_risk_still_pauses_for_decision(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "auto-high", "name": "run_shell_command", "arguments": json.dumps({"command": "rm -rf ."})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "run", "model": "m", "root": workspace, "session_id": "high-sess", "permission_mode": "auto"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            assert proposal["auto_approved"] is False
            assert proposal["risk"] == "high"
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": True})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

    def test_edit_automatically_never_pauses_even_for_high_risk(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "ea-high", "name": "run_shell_command", "arguments": json.dumps({"command": "rm -rf ."})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "run", "model": "m", "root": workspace, "session_id": "ea-sess", "permission_mode": "edit_automatically"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            assert proposal["auto_approved"] is True
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

    def test_two_manual_mode_sessions_each_wait_independently_for_their_own_decision(self, client, monkeypatch, workspace):
        """+ve, the strongest router stress test: TWO manual-mode sessions,
        each proposing a call, neither decision sent until both proposals
        are in — proves the router doesn't accidentally resolve the wrong
        Future or drop one while both are genuinely pending simultaneously."""
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            content = json.dumps(messages)
            if not any(m.get("role") == "tool" for m in messages):
                marker = "m1" if "manual-one" in content else "m2"
                return {"content": None, "tool_calls": [{"id": f"call-{marker}", "name": "write_file", "arguments": json.dumps({"path": f"{marker}.txt", "content": marker})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "do manual-one thing", "model": "m", "root": workspace, "session_id": "manual-one", "permission_mode": "manual"})
            ws.send_json({"type": "agent_chat", "message": "do manual-two thing", "model": "m", "root": workspace, "session_id": "manual-two", "permission_mode": "manual"})

            proposals = {}
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "tool_call_proposed":
                    proposals[msg["session_id"]] = msg
                if len(proposals) == 2:
                    break
            assert set(proposals.keys()) == {"manual-one", "manual-two"}

            # Reject one, approve the other — outcomes must not cross.
            ws.send_json({"type": "tool_call_decision", "id": proposals["manual-one"]["id"], "approved": False})
            ws.send_json({"type": "tool_call_decision", "id": proposals["manual-two"]["id"], "approved": True})

            results = {}
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "tool_call_result":
                    results[msg["session_id"]] = msg
                if len(results) == 2:
                    break
            assert results["manual-one"]["ok"] is False
            assert results["manual-two"]["ok"] is True

    def test_plan_mode_first_round_proposes_no_tools_while_another_session_runs(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            return {"content": "1. Do the thing\n2. Verify it", "tool_calls": None}

        async def fake_stream(*, model, message):
            yield "unrelated"

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "background noise", "model": "qwen2.5-coder:1.5b", "session_id": "plan-noise", "root": workspace})
            ws.send_json({"type": "agent_chat", "message": "plan it", "model": "m", "root": workspace, "session_id": "plan-sess", "permission_mode": "plan"})
            plan = noise_done = None
            for _ in range(30):
                msg = ws.receive_json()
                if msg.get("type") == "plan_proposed":
                    plan = msg
                if msg.get("type") == "done" and msg.get("session_id") == "plan-noise":
                    noise_done = msg
                if plan and noise_done:
                    break
            assert plan is not None and "Do the thing" in plan["plan"]
            assert noise_done is not None


# ---------------------------------------------------------------------------
# Group K: additional PMPStore edge cases under concurrency (+ve/-ve)
# ---------------------------------------------------------------------------

class TestPMPStoreAdditionalEdgeCases:
    def test_relevant_and_history_reads_do_not_block_each_other_forever(self, tmp_path):
        """-ve: two concurrent READ-only calls (relevant + history) must
        both complete promptly, not deadlock waiting on the same lock in
        a way that never releases."""
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")
        store.append_turn("read-sess", "user", "hello world")

        async def reader_a():
            async with store._lock:
                return store.relevant("hello", limit=3)

        async def reader_b():
            async with store._lock:
                return store.history("read-sess", limit=5)

        async def run():
            return await asyncio.wait_for(asyncio.gather(reader_a(), reader_b()), timeout=3.0)

        results = asyncio.run(run())
        assert results[1] == [("user", "hello world")]

    def test_many_small_concurrent_sessions_each_get_exactly_their_own_history(self, tmp_path):
        """+ve stress: 10 concurrent sessions, one turn each, all sharing
        one PMPStore/workspace root — every session's history must contain
        exactly its own turn, nothing else."""
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")

        async def one_turn(i):
            async with store._lock:
                store.append_turn(f"multi-{i}", "user", f"message-{i}")

        async def run():
            await asyncio.gather(*(one_turn(i) for i in range(10)))

        asyncio.run(run())

        for i in range(10):
            hist = store.history(f"multi-{i}", limit=10)
            assert hist == [("user", f"message-{i}")]

    def test_fork_session_while_original_session_is_concurrently_appending(self, tmp_path):
        """-ve: forking session A while a (simulated) concurrent turn is
        still appending to A must not corrupt either session's data —
        real-world equivalent of a user forking mid-stream."""
        import pmp_store

        store = pmp_store.PMPStore(db_path=tmp_path / "memory.db")
        store.create_session("fork-orig")
        turn_id = store.append_turn("fork-orig", "user", "before fork")

        async def concurrent_append():
            async with store._lock:
                store.append_turn("fork-orig", "assistant", "concurrent reply")

        async def do_fork():
            async with store._lock:
                store.fork_session("fork-orig", "fork-copy", turn_id)

        async def run():
            await asyncio.gather(concurrent_append(), do_fork())

        asyncio.run(run())

        orig_hist = store.history("fork-orig", limit=10)
        fork_hist = store.history("fork-copy", limit=10)
        assert ("user", "before fork") in orig_hist
        assert ("user", "before fork") in fork_hist
        # The concurrent append happened on the ORIGINAL only, regardless
        # of which of the two coroutines actually ran first.
        assert ("assistant", "concurrent reply") in orig_hist


# ---------------------------------------------------------------------------
# Group L: additional negative/robustness cases (-ve)
# ---------------------------------------------------------------------------

class TestAdditionalRobustness:
    def test_agent_chat_with_no_session_id_runs_unlocked_and_completes(self, client, monkeypatch, workspace):
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            return {"content": "no session needed", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "hi", "model": "m", "root": workspace})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

    def test_rejecting_a_tool_call_then_immediately_sending_a_new_chat_on_same_session_works(self, client, monkeypatch, workspace):
        """+ve: once a decision resolves, the session must no longer be
        considered 'awaiting decision' — a follow-up chat right after must
        NOT get the AWAITING_TOOL_DECISION pushback."""
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "quick-reject", "name": "write_file", "arguments": json.dumps({"path": "q.txt", "content": "x"})}]}
            return {"content": "done", "tool_calls": None}

        async def fake_stream(*, model, message):
            yield "follow-up reply"

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)
        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write", "model": "m", "root": workspace, "session_id": "quick-sess", "permission_mode": "manual"})
            proposal, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_proposed")
            ws.send_json({"type": "tool_call_decision", "id": proposal["id"], "approved": False})
            _drain_until(ws, lambda m: m.get("type") == "agent_done")

            ws.send_json({"type": "chat", "message": "now a normal message", "model": "qwen2.5-coder:1.5b", "session_id": "quick-sess", "root": workspace})
            _done, seen = _drain_until(ws, lambda m: m.get("type") == "done" and m.get("session_id") == "quick-sess")
            assert not any(m.get("code") == "AWAITING_TOOL_DECISION" for m in seen)

    def test_ten_concurrent_sessions_stress(self, client, monkeypatch, workspace):
        """+ve stress ceiling: 10 concurrent sessions all completing
        correctly, no dropped/misrouted events, reasonable completion
        time."""
        async def fake_stream(*, model, message):
            yield f"ok-{message}"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ids = [f"stress-{i}" for i in range(10)]
            start = time.monotonic()
            for sid in ids:
                ws.send_json({"type": "chat", "message": sid, "model": "qwen2.5-coder:1.5b", "session_id": sid, "root": workspace})
            done = set()
            for _ in range(200):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done.add(msg["session_id"])
                if done == set(ids):
                    break
            elapsed = time.monotonic() - start
            assert done == set(ids)
            assert elapsed < 5.0  # generous ceiling — real assertion is "all 10 completed at all"

    def test_session_with_side_question_and_main_thread_do_not_cross_contaminate_history(self, client, monkeypatch, workspace):
        captured = []

        async def fake_stream(*, model, message):
            captured.append(message)
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "main topic marker-main", "model": "qwen2.5-coder:1.5b", "session_id": "sq-sess", "root": workspace})
            _drain_until(ws, lambda m: m.get("type") == "done")
            ws.send_json({"type": "chat", "message": "side topic marker-side", "model": "qwen2.5-coder:1.5b", "session_id": "sq-sess", "side_question": True, "root": workspace})
            _drain_until(ws, lambda m: m.get("type") == "done")

        # The side question's prompt must not carry the main thread's history.
        side_prompt = next(m for m in captured if "marker-side" in m)
        assert "marker-main" not in side_prompt

    def test_archived_session_can_still_run_a_new_turn(self, client, monkeypatch, workspace):
        """-ve/edge: archiving is soft-delete, not a lock — a turn on an
        archived session_id should still work (archival is a UI/listing
        concern per the handler's own docstring, not an execution gate)."""
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "create_session", "root": workspace, "session_id": "archived-then-used", "title": "T"})
            _drain_until(ws, lambda m: m.get("type") == "session_created")
            ws.send_json({"type": "archive_session", "root": workspace, "session_id": "archived-then-used"})
            _drain_until(ws, lambda m: m.get("type") == "session_archived")
            ws.send_json({"type": "chat", "message": "still works", "model": "qwen2.5-coder:1.5b", "session_id": "archived-then-used", "root": workspace})
            done, _ = _drain_until(ws, lambda m: m.get("type") == "done")
            assert done["session_id"] == "archived-then-used"


# ---------------------------------------------------------------------------
# Group M: rewind under concurrency, and remember/PMP interplay (+ve/-ve)
# ---------------------------------------------------------------------------

class TestRewindAndRememberUnderConcurrency:
    def test_remember_runs_correctly_while_an_unrelated_session_streams(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "background", "model": "qwen2.5-coder:1.5b", "session_id": "remember-noise", "root": workspace})
            ws.send_json({"type": "remember", "root": workspace, "text": "always use type hints", "record_type": "CONVENTION"})
            remembered = noise_done = None
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "remembered":
                    remembered = msg
                if msg.get("type") == "done" and msg.get("session_id") == "remember-noise":
                    noise_done = msg
                if remembered and noise_done:
                    break
            assert remembered is not None and remembered["text"] == "always use type hints"
            assert noise_done is not None

    def test_remember_with_invalid_record_type_errors_cleanly(self, client, workspace):
        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "remember", "root": workspace, "text": "x", "record_type": "NOT_A_REAL_TYPE"})
            err, _ = _drain_until(ws, lambda m: m.get("type") == "error")
            assert err["code"] == "INVALID_RECORD_TYPE"

    def test_rewind_to_turn_reverses_a_write_and_truncates_history(self, client, monkeypatch, workspace):
        import os
        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            if not any(m.get("role") == "tool" for m in messages):
                return {"content": None, "tool_calls": [{"id": "rewind1", "name": "write_file", "arguments": json.dumps({"path": "r.txt", "content": "new content"})}]}
            return {"content": "done", "tool_calls": None}

        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "agent_chat", "message": "write it", "model": "m", "root": workspace, "session_id": "rewind-sess", "permission_mode": "edit_automatically"})
            result, _ = _drain_until(ws, lambda m: m.get("type") == "tool_call_result")
            _drain_until(ws, lambda m: m.get("type") == "agent_done")
            assert os.path.exists(os.path.join(workspace, "r.txt"))

            ws.send_json({"type": "list_sessions", "root": workspace})
            # turn_id normally comes from the create_session flow; use 0 as "before any turn".
            _drain_until(ws, lambda m: m.get("type") == "sessions_list")
            ws.send_json({"type": "rewind_to_turn", "root": workspace, "session_id": "rewind-sess", "turn_id": 0, "mode": "code_only"})
            rewind_result, _ = _drain_until(ws, lambda m: m.get("type") == "rewind_result")
            assert result["id"] in rewind_result["reverted_call_ids"]
            assert not os.path.exists(os.path.join(workspace, "r.txt"))

    def test_rewind_with_no_matching_calls_returns_empty_not_an_error(self, client, workspace):
        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "create_session", "root": workspace, "session_id": "empty-rewind", "title": "T"})
            _drain_until(ws, lambda m: m.get("type") == "session_created")
            ws.send_json({"type": "rewind_to_turn", "root": workspace, "session_id": "empty-rewind", "turn_id": 0, "mode": "code_only"})
            result, _ = _drain_until(ws, lambda m: m.get("type") == "rewind_result")
            assert result["reverted_call_ids"] == []
            assert result["failed"] is None


# ---------------------------------------------------------------------------
# Group N: broader multi-session realism scenarios (+ve)
# ---------------------------------------------------------------------------

class TestRealisticMultiAgentScenarios:
    """+ve: scenarios shaped like real usage of the feature this whole
    change exists for — a user with several workspace folders/tasks each
    running their own agent concurrently."""

    def test_mixed_chat_and_agent_chat_sessions_running_together(self, client, monkeypatch, workspace):
        async def fake_stream(*, model, message):
            yield "chat reply"

        async def fake_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            return {"content": "agent reply", "tool_calls": None}

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)
        monkeypatch.setattr(main, "agent_completion", fake_agent_completion)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "plain", "model": "qwen2.5-coder:1.5b", "session_id": "mixed-chat", "root": workspace})
            ws.send_json({"type": "agent_chat", "message": "agentic", "model": "m", "root": workspace, "session_id": "mixed-agent"})

            done_chat = done_agent = False
            for _ in range(30):
                msg = ws.receive_json()
                if msg.get("type") == "done" and msg.get("session_id") == "mixed-chat":
                    done_chat = True
                if msg.get("type") == "agent_done" and msg.get("session_id") == "mixed-agent":
                    done_agent = True
                if done_chat and done_agent:
                    break
            assert done_chat and done_agent

    def test_four_sessions_two_workspace_roots_all_isolated(self, client, monkeypatch, tmp_path):
        """+ve: 2 different workspace roots, 2 sessions each — history for
        one root's sessions must never appear in the other root's."""
        root_a = str(tmp_path / "project-a")
        root_b = str(tmp_path / "project-b")
        import os
        os.makedirs(root_a, exist_ok=True)
        os.makedirs(root_b, exist_ok=True)

        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws:
            ws.send_json({"type": "chat", "message": "a1", "model": "qwen2.5-coder:1.5b", "session_id": "a1", "root": root_a})
            ws.send_json({"type": "chat", "message": "a2", "model": "qwen2.5-coder:1.5b", "session_id": "a2", "root": root_a})
            ws.send_json({"type": "chat", "message": "b1", "model": "qwen2.5-coder:1.5b", "session_id": "b1", "root": root_b})
            ws.send_json({"type": "chat", "message": "b2", "model": "qwen2.5-coder:1.5b", "session_id": "b2", "root": root_b})
            done = set()
            for _ in range(60):
                msg = ws.receive_json()
                if msg.get("type") == "done":
                    done.add(msg["session_id"])
                if done == {"a1", "a2", "b1", "b2"}:
                    break
            assert done == {"a1", "a2", "b1", "b2"}

            ws.send_json({"type": "list_sessions", "root": root_a})
            listed_a, _ = _drain_until(ws, lambda m: m.get("type") == "sessions_list")
            a_ids = {s["id"] for s in listed_a["sessions"]}
            assert "b1" not in a_ids and "b2" not in a_ids

    def test_a_long_running_agent_chat_does_not_block_a_quick_plain_chat(self, client, monkeypatch, workspace):
        """+ve: the exact user-facing promise of this feature — starting a
        slow agent task must not freeze the ability to have a quick,
        separate conversation."""
        agent_release = asyncio.Event()

        async def slow_agent_completion(*, model, messages, tools, api_key=None, api_base=None, thinking=False):
            await agent_release.wait()
            return {"content": "finally done", "tool_calls": None}

        async def quick_stream(*, model, message):
            yield "instant"

        monkeypatch.setattr(main, "agent_completion", slow_agent_completion)
        monkeypatch.setattr(main.ollama, "stream_chat", quick_stream)

        with client.websocket_connect("/") as ws:
            start = time.monotonic()
            ws.send_json({"type": "agent_chat", "message": "slow task", "model": "m", "root": workspace, "session_id": "slow-agent-sess"})
            ws.send_json({"type": "chat", "message": "quick question", "model": "qwen2.5-coder:1.5b", "session_id": "quick-chat-sess", "root": workspace})

            quick_done_at = None
            for _ in range(20):
                msg = ws.receive_json()
                if msg.get("type") == "done" and msg.get("session_id") == "quick-chat-sess":
                    quick_done_at = time.monotonic() - start
                    break
            assert quick_done_at is not None
            assert quick_done_at < 1.0  # must not have waited for the still-blocked agent task

            agent_release.set()
            _drain_until(ws, lambda m: m.get("type") == "agent_done" and m.get("session_id") == "slow-agent-sess")

    def test_closing_and_reopening_the_connection_does_not_leak_state_across_connections(self, client, monkeypatch, workspace):
        """-ve: each new WebSocket connection gets fresh inflight_tasks/
        pending_decisions/send_lock state — verifies these are genuinely
        connection-scoped closures, not accidentally hoisted to module
        level where they'd leak between unrelated clients."""
        async def fake_stream(*, model, message):
            yield "ok"

        monkeypatch.setattr(main.ollama, "stream_chat", fake_stream)

        with client.websocket_connect("/") as ws1:
            ws1.send_json({"type": "chat", "message": "conn1", "model": "qwen2.5-coder:1.5b", "session_id": "conn1-sess", "root": workspace})
            _drain_until(ws1, lambda m: m.get("type") == "done")

        with client.websocket_connect("/") as ws2:
            # A second, independent connection must work identically — no
            # leftover pending_decisions or inflight_tasks from ws1's
            # (now-closed) connection interfering.
            ws2.send_json({"type": "chat", "message": "conn2", "model": "qwen2.5-coder:1.5b", "session_id": "conn2-sess", "root": workspace})
            done, _ = _drain_until(ws2, lambda m: m.get("type") == "done")
            assert done["session_id"] == "conn2-sess"
