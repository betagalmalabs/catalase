"""Global, folder-independent chat store (1.0.22): chat/`/remember`/`/clear`
with no project folder open used to either silently drop the message
(_handle_chat's `pmp = _get_pmp_store(root) if root else None`) or refuse
outright ("Open a folder first."). The renderer now sends a sentinel,
GLOBAL_WORKSPACE_ROOT, instead of omitting `root` when no folder is open --
these tests cover main.py's handling of that sentinel plus the
CATALASE_HISTORY_RETENTION_DAYS env parsing both route through.
"""
import main


def test_normalize_root_passes_the_global_sentinel_through_untouched():
    # A real path gets Path.resolve()'d (canonicalized); the sentinel must
    # NOT go through that -- it isn't a filesystem path, and resolving it
    # would silently turn it into some nonsense path relative to the
    # backend's own cwd instead of the one fixed key every global-store
    # caller needs to agree on.
    assert main._normalize_root(main.GLOBAL_WORKSPACE_ROOT) == main.GLOBAL_WORKSPACE_ROOT


def test_get_pmp_store_routes_the_sentinel_to_global_data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("CATALASE_GLOBAL_DATA_DIR", str(tmp_path))
    main._pmp_stores.clear()  # module-level cache -- isolate this test from others' roots

    store = main._get_pmp_store(main.GLOBAL_WORKSPACE_ROOT)

    assert (tmp_path / "memory.db").exists()
    store.close()
    main._pmp_stores.pop(main.GLOBAL_WORKSPACE_ROOT, None)


def test_get_pmp_store_global_and_real_project_never_collide(tmp_path, monkeypatch):
    monkeypatch.setenv("CATALASE_GLOBAL_DATA_DIR", str(tmp_path / "global"))
    main._pmp_stores.clear()
    project_root = tmp_path / "myproject"
    project_root.mkdir()

    global_store = main._get_pmp_store(main.GLOBAL_WORKSPACE_ROOT)
    project_store = main._get_pmp_store(str(project_root))

    assert global_store is not project_store
    global_store.create_session("s1")
    project_store.create_session("s1")  # same session_id, different store -- must not be the same row
    assert len(global_store.list_sessions(include_archived=True)) == 1
    assert len(project_store.list_sessions(include_archived=True)) == 1

    global_store.close()
    project_store.close()
    main._pmp_stores.pop(main.GLOBAL_WORKSPACE_ROOT, None)
    main._pmp_stores.pop(main._normalize_root(str(project_root)), None)


def test_global_data_dir_falls_back_when_env_unset(monkeypatch):
    monkeypatch.delenv("CATALASE_GLOBAL_DATA_DIR", raising=False)
    # Dev-mode fallback (nothing sets the env var when main.py is run
    # directly, not spawned by aiBackend.js) must still return a real,
    # creatable directory -- not raise, not return something under a
    # nonexistent path.
    result = main._global_data_dir()
    assert result.exists()
    assert result.is_dir()


def test_history_retention_days_decodes_json_null_to_real_none(monkeypatch):
    # aiBackend.js sends this as JSON.stringify(null) = the literal string
    # "null" -- env vars are always strings, so the naive `if raw: ...`
    # check would treat "null" as truthy and never reach the real None,
    # silently defaulting "keep forever" back to a numeric cutoff instead.
    monkeypatch.setenv("CATALASE_HISTORY_RETENTION_DAYS", "null")
    assert main._history_retention_days() is None


def test_history_retention_days_decodes_json_number(monkeypatch):
    monkeypatch.setenv("CATALASE_HISTORY_RETENTION_DAYS", "30")
    assert main._history_retention_days() == 30


def test_history_retention_days_falls_back_when_env_unset(monkeypatch):
    monkeypatch.delenv("CATALASE_HISTORY_RETENTION_DAYS", raising=False)
    assert main._history_retention_days() == 90.0


def test_history_retention_days_falls_back_on_malformed_value(monkeypatch):
    monkeypatch.setenv("CATALASE_HISTORY_RETENTION_DAYS", "not-json-at-all")
    assert main._history_retention_days() == 90.0


def test_get_pmp_store_prunes_on_first_open_this_run(tmp_path, monkeypatch):
    import time

    monkeypatch.setenv("CATALASE_GLOBAL_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CATALASE_HISTORY_RETENTION_DAYS", "30")
    main._pmp_stores.clear()

    # Pre-seed a stale session directly via a throwaway store instance,
    # BEFORE _get_pmp_store ever opens this path itself -- simulates a
    # session that went stale across app launches, which is the real
    # scenario this is meant to catch (not one that went stale mid-run).
    from pmp_store import PMPStore
    seed = PMPStore(db_path=tmp_path / "memory.db")
    seed.create_session("stale-from-last-launch")
    seed._conn.execute(
        "UPDATE sessions SET last_active_at = ? WHERE id = ?",
        (time.time() - 100 * 86400, "stale-from-last-launch"),
    )
    seed._conn.commit()
    seed.close()

    store = main._get_pmp_store(main.GLOBAL_WORKSPACE_ROOT)

    active = {s["id"] for s in store.list_sessions(include_archived=False)}
    assert "stale-from-last-launch" not in active  # auto-archived on this first open
    all_sessions = {s["id"] for s in store.list_sessions(include_archived=True)}
    assert "stale-from-last-launch" in all_sessions  # still there, just archived

    store.close()
    main._pmp_stores.pop(main.GLOBAL_WORKSPACE_ROOT, None)
