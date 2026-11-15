"""Covers the @-mention popover's data source (Agent Interaction Model,
Phase 4)."""
from __future__ import annotations

import tempfile
from pathlib import Path

from repo_map import RepoMap, build_project


def _make_project(tmp: str) -> str:
    root = Path(tmp)
    (root / "chatPanel.js").write_text("export function createChatPanel() {}\n")
    (root / "gitPanel.js").write_text("export function createGitPanel() {}\n")
    (root / "activityDashboard.js").write_text("export function createActivityDashboard() {}\n")
    sub = root / "tests"
    sub.mkdir()
    (sub / "test_chatPanel.py").write_text("def test_chat(): pass\n")
    return str(root)


def test_fuzzy_find_prefix_match_ranks_above_substring_match():
    with tempfile.TemporaryDirectory() as tmp:
        root = _make_project(tmp)
        repo_map = RepoMap(db_path=Path(root) / ".catalase" / "repomap.db")
        try:
            build_project(root, repo_map)
            results = repo_map.fuzzy_find_files("chat")
            # chatPanel.js (filename starts with "chat") should rank above
            # test_chatPanel.py (filename does NOT start with "chat").
            assert results[0].endswith("chatPanel.js")
            assert any(r.endswith("test_chatPanel.py") for r in results)
        finally:
            repo_map.close()


def test_fuzzy_find_case_insensitive():
    with tempfile.TemporaryDirectory() as tmp:
        root = _make_project(tmp)
        repo_map = RepoMap(db_path=Path(root) / ".catalase" / "repomap.db")
        try:
            build_project(root, repo_map)
            results = repo_map.fuzzy_find_files("GITPANEL")
            assert any(r.endswith("gitPanel.js") for r in results)
        finally:
            repo_map.close()


def test_fuzzy_find_empty_query_returns_some_files():
    with tempfile.TemporaryDirectory() as tmp:
        root = _make_project(tmp)
        repo_map = RepoMap(db_path=Path(root) / ".catalase" / "repomap.db")
        try:
            build_project(root, repo_map)
            results = repo_map.fuzzy_find_files("")
            assert len(results) > 0
        finally:
            repo_map.close()


def test_fuzzy_find_no_match_returns_empty_list():
    with tempfile.TemporaryDirectory() as tmp:
        root = _make_project(tmp)
        repo_map = RepoMap(db_path=Path(root) / ".catalase" / "repomap.db")
        try:
            build_project(root, repo_map)
            results = repo_map.fuzzy_find_files("zzz_no_such_file_zzz")
            assert results == []
        finally:
            repo_map.close()


def test_fuzzy_find_respects_limit():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for i in range(30):
            (root / f"module{i}.py").write_text("pass\n")
        repo_map = RepoMap(db_path=root / ".catalase" / "repomap.db")
        try:
            build_project(str(root), repo_map)
            results = repo_map.fuzzy_find_files("module", limit=5)
            assert len(results) == 5
        finally:
            repo_map.close()
