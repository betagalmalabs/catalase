"""Covers spec Test Case ID: UT-10."""
import tempfile
import time
from pathlib import Path

from pmp_store import PMPStore


def test_ut10_remember_stores_convention_record():
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "memory.db"
        store = PMPStore(db_path=db_path)
        record = store.remember(
            "always use async/await in this project", record_type="CONVENTION"
        )
        assert record.type == "CONVENTION"
        assert record.text == "always use async/await in this project"

        recent = store.recent(limit=1)
        assert len(recent) == 1
        assert recent[0].type == "CONVENTION"
        store.close()


def test_relevant_ranks_keyword_overlap_over_recency():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.remember("unrelated fact about deployment pipelines", record_type="NOTE")
        store.remember("always use tabs.js cycleTab for tab switching logic", record_type="CONVENTION")
        store.remember("the git panel uses Monaco's createDiffEditor for diffs", record_type="ARCHITECTURE")

        results = store.relevant("how does tab switching work in tabs.js?", limit=5)
        assert len(results) >= 1
        assert results[0].text == "always use tabs.js cycleTab for tab switching logic"
        store.close()


def test_relevant_falls_back_to_recent_when_no_keyword_overlap():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.remember("first note", record_type="NOTE")
        store.remember("second note", record_type="NOTE")

        # Query shares no meaningful words with either stored record —
        # should degrade to recency rather than returning nothing.
        results = store.relevant("xyzzy plugh qux", limit=5)
        assert len(results) == 2
        store.close()


def test_relevant_empty_store_returns_empty_list():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        assert store.relevant("anything", limit=5) == []
        store.close()


def test_export_markdown_groups_by_type_and_includes_all_records():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.remember("use safeStorage not keytar", record_type="DECISION")
        store.remember("2 spaces for indentation", record_type="CONVENTION")
        store.remember("repo map is per-workspace-root", record_type="ARCHITECTURE")
        store.remember("check port 7432 isn't already bound before dev testing", record_type="NOTE")

        markdown = store.export_markdown()
        assert "# Project Memory" in markdown
        assert "## Decisions" in markdown
        assert "## Conventions" in markdown
        assert "## Architecture" in markdown
        assert "## Notes" in markdown
        assert "use safeStorage not keytar" in markdown
        assert "2 spaces for indentation" in markdown
        assert "repo map is per-workspace-root" in markdown
        assert "check port 7432" in markdown
        store.close()


def test_export_markdown_empty_store_still_produces_valid_document():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        markdown = store.export_markdown()
        assert "# Project Memory" in markdown
        assert "No recorded" in markdown
        store.close()


# --- prune_inactive_sessions (1.0.22 retention) -----------------------------

def test_prune_inactive_sessions_archives_old_session_not_recent_one():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.create_session("old-session")
        store.create_session("recent-session")
        # Backdate the old session's last_active_at directly -- touch_session()
        # always stamps "now", so the only way to simulate real staleness is
        # writing the clock value straight into the DB the same way the real
        # column is read.
        store._conn.execute(
            "UPDATE sessions SET last_active_at = ? WHERE id = ?",
            (time.time() - 100 * 86400, "old-session"),
        )
        store._conn.commit()

        archived_count = store.prune_inactive_sessions(retention_days=90)

        assert archived_count == 1
        active_ids = {s["id"] for s in store.list_sessions(include_archived=False)}
        assert "old-session" not in active_ids
        assert "recent-session" in active_ids
        all_ids = {s["id"] for s in store.list_sessions(include_archived=True)}
        assert "old-session" in all_ids  # archived, not deleted
        store.close()


def test_prune_inactive_sessions_keep_forever_is_a_real_noop():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.create_session("ancient-session")
        store._conn.execute(
            "UPDATE sessions SET last_active_at = ? WHERE id = ?",
            (time.time() - 10 * 365 * 86400, "ancient-session"),
        )
        store._conn.commit()

        archived_count = store.prune_inactive_sessions(retention_days=None)

        assert archived_count == 0
        active_ids = {s["id"] for s in store.list_sessions(include_archived=False)}
        assert "ancient-session" in active_ids
        store.close()


def test_prune_inactive_sessions_never_touches_remember_records():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        record = store.remember("a decision that must never be auto-deleted", record_type="DECISION")
        store.create_session("old-session")
        store._conn.execute(
            "UPDATE sessions SET last_active_at = ? WHERE id = ?",
            (time.time() - 365 * 86400, "old-session"),
        )
        store._conn.commit()

        store.prune_inactive_sessions(retention_days=30)

        recent = store.recent(limit=10)
        assert any(r.id == record.id and r.text == "a decision that must never be auto-deleted" for r in recent)
        store.close()


def test_prune_inactive_sessions_does_not_re_archive_already_archived():
    with tempfile.TemporaryDirectory() as tmp:
        store = PMPStore(db_path=Path(tmp) / "memory.db")
        store.create_session("already-archived")
        store.archive_session("already-archived")
        first_archived_at = store._conn.execute(
            "SELECT archived_at FROM sessions WHERE id = ?", ("already-archived",)
        ).fetchone()[0]

        archived_count = store.prune_inactive_sessions(retention_days=1)

        assert archived_count == 0  # already archived -- WHERE archived_at IS NULL excludes it
        second_archived_at = store._conn.execute(
            "SELECT archived_at FROM sessions WHERE id = ?", ("already-archived",)
        ).fetchone()[0]
        assert first_archived_at == second_archived_at  # untouched, not re-stamped
        store.close()
