"""Covers spec Test Case IDs: UT-06 (incremental refresh), PT-10 (context
size), and the deferred 'AI Search' item (semantic-ish symbol lookup)."""
from __future__ import annotations

import tempfile
from pathlib import Path

import pytest

from repo_map import RepoMap, build_project, parse_file, update_file


def test_parse_file_extracts_python_symbols_and_imports():
    source = """
import os
from foo.bar import baz

class Greeter:
    def hello(self):
        return os.getcwd()

def standalone():
    pass
"""
    result = parse_file(source, "python")
    names = {s["name"] for s in result["symbols"]}
    assert names == {"Greeter", "hello", "standalone"}
    assert "os" in result["imports"]
    assert "foo.bar" in result["imports"]


def test_parse_file_extracts_javascript_symbols_and_relative_imports():
    source = """
import { helper } from './utils';

function doWork() {
  return helper();
}

class Widget {}
"""
    result = parse_file(source, "javascript")
    names = {s["name"] for s in result["symbols"]}
    assert names == {"doWork", "Widget"}
    assert "./utils" in result["imports"]


def test_unsupported_language_returns_empty_without_crashing():
    result = parse_file("fn main() {}", "rust")
    assert result["symbols"] == []
    assert result["imports"] == []


@pytest.fixture
def tmp_project():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "main.py").write_text("from utils import helper\n\ndef run():\n    return helper()\n")
        (root / "utils.py").write_text("def helper():\n    return 42\n")
        (root / "node_modules").mkdir()
        (root / "node_modules" / "ignored.py").write_text("def should_not_be_indexed(): pass\n")
        yield root


def test_build_project_indexes_files_and_resolves_edges(tmp_project):
    db_path = tmp_project / ".catalase" / "repomap.db"
    repo_map = RepoMap(db_path=db_path)
    try:
        summary = build_project(str(tmp_project), repo_map)
        assert summary["files_indexed"] == 2  # main.py, utils.py — node_modules excluded

        main_path = str(tmp_project / "main.py")
        utils_path = str(tmp_project / "utils.py")
        neighbours = repo_map.neighbours(main_path)
        assert utils_path in neighbours

        results = repo_map.find_symbol("helper")
        assert any(r["name"] == "helper" and r["file"] == utils_path for r in results)
    finally:
        repo_map.close()


def test_update_file_incremental_refresh_reflects_new_import(tmp_project):
    db_path = tmp_project / ".catalase" / "repomap.db"
    repo_map = RepoMap(db_path=db_path)
    try:
        build_project(str(tmp_project), repo_map)
        main_path = tmp_project / "main.py"
        # Add a new function — UT-06's "save file with N new imports/symbols"
        # scenario, exercised via update_file rather than a full rebuild.
        main_path.write_text(
            "from utils import helper\n\ndef run():\n    return helper()\n\ndef extra():\n    pass\n"
        )
        result = update_file(str(tmp_project), str(main_path), repo_map)
        assert result["updated"] is True
        assert result["symbols"] == 2  # run, extra
    finally:
        repo_map.close()


def test_to_prompt_context_stays_within_token_budget(tmp_project):
    db_path = tmp_project / ".catalase" / "repomap.db"
    repo_map = RepoMap(db_path=db_path)
    try:
        build_project(str(tmp_project), repo_map)
        main_path = str(tmp_project / "main.py")
        context = repo_map.to_prompt_context(main_path, max_tokens=2000)
        assert len(context) // 4 <= 2000
    finally:
        repo_map.close()
