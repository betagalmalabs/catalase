"""Bounds on the full-project parse (Risk Register, Section 11: monorepos
above ~10K files)."""
from __future__ import annotations

from pathlib import Path

import repo_map
from repo_map import RepoMap, build_project


def _make_project(tmp_path: Path, n: int) -> Path:
    root = tmp_path / "proj"
    root.mkdir()
    for i in range(n):
        (root / f"mod{i}.py").write_text(f"def f{i}():\n    return {i}\n", encoding="utf-8")
    return root


def test_build_stops_at_the_cap_and_says_so(tmp_path):
    """Grinding for minutes with no feedback and silently indexing a
    fraction while reporting success are both worse than stopping at a
    stated bound."""
    root = _make_project(tmp_path, 30)
    rm = RepoMap(db_path=tmp_path / "repomap.db")
    summary = build_project(str(root), rm, max_files=10)

    assert summary["files_indexed"] == 10
    assert summary["truncated"] is True
    assert "truncated_reason" in summary
    assert "10" in summary["truncated_reason"]


def test_a_normal_project_is_not_marked_truncated(tmp_path):
    root = _make_project(tmp_path, 5)
    rm = RepoMap(db_path=tmp_path / "repomap.db")
    summary = build_project(str(root), rm, max_files=10_000)

    assert summary["files_indexed"] == 5
    assert summary["truncated"] is False
    assert "truncated_reason" not in summary


def test_progress_is_reported_during_a_long_build(tmp_path):
    """A long build must show real movement rather than an indeterminate
    spinner the user cannot distinguish from a hang."""
    root = _make_project(tmp_path, 25)
    rm = RepoMap(db_path=tmp_path / "repomap.db")
    seen = []
    build_project(str(root), rm, progress_every=10, on_progress=lambda n, s: seen.append(n))

    assert seen, "no progress callbacks fired"
    assert seen == sorted(seen), "progress went backwards"
    assert all(isinstance(s, int) for s in seen)


def test_the_default_cap_matches_the_documented_risk_threshold():
    assert repo_map.MAX_FILES_PER_BUILD == 10_000
