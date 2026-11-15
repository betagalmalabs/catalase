"""Catalase Memory Protocol store (spec Section 5/12 Phase 1-2, UT-10).

SQLite-backed typed memory records (DECISION / CONVENTION / ARCHITECTURE /
NOTE) plus basic session/conversation persistence. Phase 1 scope: /remember
command + session restore. Semantic search over records is Phase 4 (PMP v2).
"""
from __future__ import annotations

import asyncio
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path

DEFAULT_DB_PATH = Path(".catalase") / "memory.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS pmp_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    text TEXT NOT NULL,
    file_context TEXT,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at REAL NOT NULL
);

-- Multiple concurrent conversations + a session history browser (Claude
-- Code VS Code extension parity gap): previously exactly one implicit
-- session existed per workspace, identified only by whatever id the
-- renderer's localStorage happened to hold -- there was no server-side
-- record of a session's existence at all, just rows in conversation_turns
-- that happened to share a session_id. Real listing/rename/archive needs
-- an actual row per session.
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT,
    created_at REAL NOT NULL,
    last_active_at REAL NOT NULL,
    archived_at REAL
);

-- Checkpoints/rewind (Claude Code VS Code extension parity gap): Catalase
-- only had per-tool-call undo (a single {previous_content, existed}
-- snapshot, applied one card at a time from the chat UI) with no way to
-- rewind an entire conversation to an earlier point. Rewinding "to turn N"
-- needs to know every file-affecting tool call that happened after turn N,
-- in reverse order, which requires persisting each call's own undo payload
-- tied to the turn it belongs to -- previously that payload was sent to
-- the client and forgotten, never durably stored.
CREATE TABLE IF NOT EXISTS tool_calls (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    undo_payload TEXT,
    applied INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
);
"""

VALID_TYPES = {"DECISION", "CONVENTION", "ARCHITECTURE", "NOTE"}


@dataclass
class PMPRecord:
    id: int
    type: str
    text: str
    file_context: str | None
    created_at: float


class PMPStore:
    def __init__(self, db_path: Path = DEFAULT_DB_PATH) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        # check_same_thread=False: FastAPI runs the WebSocket handler and
        # sync REST endpoints (this store is shared by both /session/history
        # and the chat WS handler) in different threads via Starlette's
        # threadpool. sqlite3's per-connection thread affinity would
        # otherwise raise ProgrammingError on the second thread to touch it
        # — found via a real cross-endpoint test, not a hypothetical.
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.executescript(SCHEMA)
        self._conn.commit()
        # Real concurrent multi-agent execution (was previously safe by
        # accident: this store used to be "only ever driven by one request
        # at a time" because main.py's WebSocket loop serialized every
        # turn). Now that different session_ids can run concurrently as
        # separate asyncio tasks, two of them sharing this workspace root
        # could otherwise interleave execute()/commit() calls on the same
        # shared sqlite3.Connection — check_same_thread=False only disables
        # a thread-affinity check, it adds no locking of its own. Every
        # caller in main.py now wraps a PMPStore call in
        # `async with store._lock:`. Coarse but cheap: every method here is
        # a short, synchronous, single-transaction sqlite call, so a lock
        # around the whole call costs negligible latency compared to
        # restructuring to WAL mode + per-call connections (worth revisiting
        # only if profiling later shows this lock is a real bottleneck).
        self._lock = asyncio.Lock()

    def remember(self, text: str, *, record_type: str = "NOTE", file_context: str | None = None) -> PMPRecord:
        record_type = record_type.upper()
        if record_type not in VALID_TYPES:
            raise ValueError(f"invalid PMP record type: {record_type}")
        created_at = time.time()
        cur = self._conn.execute(
            "INSERT INTO pmp_records (type, text, file_context, created_at) VALUES (?, ?, ?, ?)",
            (record_type, text, file_context, created_at),
        )
        self._conn.commit()
        return PMPRecord(id=cur.lastrowid, type=record_type, text=text, file_context=file_context, created_at=created_at)

    def recent(self, limit: int = 10) -> list[PMPRecord]:
        rows = self._conn.execute(
            "SELECT id, type, text, file_context, created_at FROM pmp_records ORDER BY created_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [PMPRecord(*row) for row in rows]

    def relevant(self, query: str, *, limit: int = 5) -> list[PMPRecord]:
        """Ranks stored PMP records by relevance to `query` for prompt
        injection (spec: 'inject into prompts by relevance'). Keyword
        overlap, not embeddings — real semantic search is explicitly PMP v2
        / Phase 4 per this module's own docstring; this is a genuine
        improvement over 'just the N most recent records' without pulling
        in an embeddings model this pass doesn't need. Falls back to recent
        records when the query has no meaningful overlap with anything
        stored, so injection degrades gracefully rather than returning
        nothing."""
        query_words = {w.lower() for w in query.split() if len(w) > 2}
        if not query_words:
            return self.recent(limit=limit)

        all_records = self._conn.execute(
            "SELECT id, type, text, file_context, created_at FROM pmp_records"
        ).fetchall()
        scored = []
        for row in all_records:
            record = PMPRecord(*row)
            record_words = {w.lower().strip(".,!?:;()") for w in record.text.split()}
            overlap = len(query_words & record_words)
            if overlap > 0:
                scored.append((overlap, record.created_at, record))
        if not scored:
            return self.recent(limit=limit)
        scored.sort(key=lambda t: (t[0], t[1]), reverse=True)
        return [record for _, _, record in scored[:limit]]

    def append_turn(self, session_id: str, role: str, content: str) -> int:
        # Returns the new row's id so callers can tag tool calls made during
        # this turn with a real, stable turn number (see record_tool_call) --
        # previously discarded (implicit None return), which made "which
        # turn does this tool call belong to" unanswerable after the fact.
        cur = self._conn.execute(
            "INSERT INTO conversation_turns (session_id, role, content, created_at) VALUES (?, ?, ?, ?)",
            (session_id, role, content, time.time()),
        )
        self._conn.commit()
        return cur.lastrowid

    def history(self, session_id: str, limit: int = 10) -> list[tuple[str, str]]:
        rows = self._conn.execute(
            "SELECT role, content FROM conversation_turns WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
            (session_id, limit),
        ).fetchall()
        return list(reversed(rows))

    def history_with_ids(self, session_id: str, limit: int = 200) -> list[tuple[int, str, str]]:
        # Same query as history() but keeps the turn id, needed by the
        # session-history browser and by the frontend's hover-to-checkpoint
        # UI (a rewind/fork request names a turn_id, which only this variant
        # exposes). Kept as a separate method rather than changing history()'s
        # return shape, since history() already has several callers built
        # around a bare (role, content) tuple.
        rows = self._conn.execute(
            "SELECT id, role, content FROM conversation_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?",
            (session_id, limit),
        ).fetchall()
        return list(reversed(rows))

    def delete_turns_after(self, session_id: str, turn_id: int) -> None:
        # Used by rewind_to_turn in "both" mode (code + conversation): once
        # the file-side undo has been applied, the conversation record of
        # those now-reverted turns must go too, or a later "earlier in this
        # conversation" injection would reference turns that no longer
        # match reality on disk.
        self._conn.execute(
            "DELETE FROM conversation_turns WHERE session_id = ? AND id > ?",
            (session_id, turn_id),
        )
        self._conn.commit()

    # --- Sessions (multiple concurrent conversations) ----------------------

    def create_session(self, session_id: str, *, title: str | None = None) -> None:
        now = time.time()
        self._conn.execute(
            "INSERT OR IGNORE INTO sessions (id, title, created_at, last_active_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
            (session_id, title, now, now),
        )
        self._conn.commit()

    def touch_session(self, session_id: str) -> None:
        # Called on every turn so "last active" ordering in the session
        # browser reflects real usage. INSERT OR IGNORE first: a session_id
        # minted before this table existed (or before create_session was
        # ever called for it -- e.g. the localStorage-persisted default
        # session from before multi-session existed) must not silently fail
        # to have a row at all.
        now = time.time()
        self._conn.execute(
            "INSERT OR IGNORE INTO sessions (id, title, created_at, last_active_at, archived_at) VALUES (?, NULL, ?, ?, NULL)",
            (session_id, now, now),
        )
        self._conn.execute("UPDATE sessions SET last_active_at = ? WHERE id = ?", (now, session_id))
        self._conn.commit()

    def rename_session(self, session_id: str, title: str) -> None:
        self.touch_session(session_id)  # ensures a row exists even for a pre-multi-session id
        self._conn.execute("UPDATE sessions SET title = ? WHERE id = ?", (title, session_id))
        self._conn.commit()

    def archive_session(self, session_id: str) -> None:
        self._conn.execute("UPDATE sessions SET archived_at = ? WHERE id = ?", (time.time(), session_id))
        self._conn.commit()

    def unarchive_session(self, session_id: str) -> None:
        self._conn.execute("UPDATE sessions SET archived_at = NULL WHERE id = ?", (session_id,))
        self._conn.commit()

    # Retention (1.0.22): a session nobody has touched in `retention_days`
    # auto-archives -- NOT deletes. Conversation history is disposable by
    # age; /remember records (pmp_records) are deliberate, explicit user
    # decisions and are never touched by this or any other auto-cleanup
    # path. Archiving (not deleting) means `list_sessions()`'s default
    # `include_archived=False` view stops showing clutter from a year ago
    # without the data actually being destroyed -- the existing Conversations
    # panel archive view (if the user opens it) still finds it, and
    # unarchive_session() can always bring it back. retention_days is a
    # Settings-configurable value (None means "keep forever", skips this
    # entirely) -- there is no hardcoded, non-negotiable cutoff.
    def prune_inactive_sessions(self, retention_days: float | None) -> int:
        if retention_days is None:
            return 0
        cutoff = time.time() - (retention_days * 86400)
        cur = self._conn.execute(
            "UPDATE sessions SET archived_at = ? WHERE archived_at IS NULL AND last_active_at < ?",
            (time.time(), cutoff),
        )
        self._conn.commit()
        return cur.rowcount

    def list_sessions(self, *, include_archived: bool = False) -> list[dict]:
        # Sessions with no explicit title get one derived from their first
        # user turn -- an empty "Untitled" list would be far less useful for
        # picking the right conversation back out than an actual excerpt.
        clause = "" if include_archived else "WHERE archived_at IS NULL"
        rows = self._conn.execute(
            f"SELECT id, title, created_at, last_active_at, archived_at FROM sessions {clause} ORDER BY last_active_at DESC"
        ).fetchall()
        results = []
        for session_id, title, created_at, last_active_at, archived_at in rows:
            if not title:
                first_user_turn = self._conn.execute(
                    "SELECT content FROM conversation_turns WHERE session_id = ? AND role = 'user' ORDER BY id ASC LIMIT 1",
                    (session_id,),
                ).fetchone()
                title = (first_user_turn[0][:60] + "…") if first_user_turn and len(first_user_turn[0]) > 60 else (first_user_turn[0] if first_user_turn else "New conversation")
            results.append({
                "id": session_id, "title": title, "created_at": created_at,
                "last_active_at": last_active_at, "archived": archived_at is not None,
            })
        return results

    def fork_session(self, source_session_id: str, new_session_id: str, up_to_turn_id: int, *, title: str | None = None) -> None:
        # Copies conversation history up to (and including) up_to_turn_id
        # into a brand-new session -- code/file state is untouched here by
        # design (matches Claude Code's "fork keeps current files, branches
        # only the chat" semantics); a caller wanting "fork AND roll files
        # back" combines this with the same reverse-undo pass rewind uses,
        # applied to the *original* session id, not this new one.
        now = time.time()
        fork_title = title or "Fork of a conversation"
        self._conn.execute(
            "INSERT INTO sessions (id, title, created_at, last_active_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
            (new_session_id, fork_title, now, now),
        )
        rows = self._conn.execute(
            "SELECT role, content, created_at FROM conversation_turns WHERE session_id = ? AND id <= ? ORDER BY id ASC",
            (source_session_id, up_to_turn_id),
        ).fetchall()
        self._conn.executemany(
            "INSERT INTO conversation_turns (session_id, role, content, created_at) VALUES (?, ?, ?, ?)",
            [(new_session_id, role, content, created_at) for role, content, created_at in rows],
        )
        self._conn.commit()

    # --- Tool calls (checkpoints/rewind) ------------------------------------

    def record_tool_call(self, call_id: str, session_id: str, turn_id: int, tool_name: str, undo_payload: dict | None) -> None:
        import json

        self._conn.execute(
            "INSERT OR REPLACE INTO tool_calls (id, session_id, turn_id, tool_name, undo_payload, applied, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
            (call_id, session_id, turn_id, tool_name, json.dumps(undo_payload) if undo_payload else None, time.time()),
        )
        self._conn.commit()

    def tool_calls_after_turn(self, session_id: str, turn_id: int) -> list[tuple[str, int, str, dict | None]]:
        # Reverse-chronological (turn_id DESC, id DESC) so a caller can
        # revert calls in the exact order needed to unwind them safely --
        # e.g. a file created then later edited must have the edit undone
        # before the creation is undone, not the other way around.
        import json

        rows = self._conn.execute(
            "SELECT id, turn_id, tool_name, undo_payload FROM tool_calls WHERE session_id = ? AND turn_id > ? AND applied = 1 ORDER BY turn_id DESC, id DESC",
            (session_id, turn_id),
        ).fetchall()
        return [(call_id, t_id, tool_name, json.loads(payload) if payload else None) for call_id, t_id, tool_name, payload in rows]

    def mark_tool_call_reverted(self, call_id: str) -> None:
        self._conn.execute("UPDATE tool_calls SET applied = 0 WHERE id = ?", (call_id,))
        self._conn.commit()

    def export_markdown(self) -> str:
        """Exports all PMP records grouped by type as CLAUDE.md-compatible
        Markdown (spec: 'exportable as CLAUDE.md-compatible format') — a
        plain header-per-type / bullet-per-record document any tool that
        reads a project's CLAUDE.md (a plain-Markdown convention, not a
        proprietary format) can consume directly, and a human can read
        without Catalase at all."""
        rows = self._conn.execute(
            "SELECT id, type, text, file_context, created_at FROM pmp_records ORDER BY type, created_at"
        ).fetchall()
        records = [PMPRecord(*row) for row in rows]
        if not records:
            return "# Project Memory\n\n_No recorded decisions, conventions, architecture notes, or general notes yet._\n"

        by_type: dict[str, list[PMPRecord]] = {}
        for record in records:
            by_type.setdefault(record.type, []).append(record)

        section_titles = {
            "DECISION": "Decisions",
            "CONVENTION": "Conventions",
            "ARCHITECTURE": "Architecture",
            "NOTE": "Notes",
        }
        lines = ["# Project Memory", "", "_Exported from Catalase's Project Memory Protocol (PMP) store._", ""]
        for record_type in ("DECISION", "CONVENTION", "ARCHITECTURE", "NOTE"):
            if record_type not in by_type:
                continue
            lines.append(f"## {section_titles[record_type]}")
            lines.append("")
            for record in by_type[record_type]:
                suffix = f" ({record.file_context})" if record.file_context else ""
                lines.append(f"- {record.text}{suffix}")
            lines.append("")
        return "\n".join(lines)

    def close(self) -> None:
        self._conn.close()
