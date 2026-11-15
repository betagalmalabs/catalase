"""IT-04: the full VCM cycle — work, close, reopen, resume.

The individual pieces (snapshot generation, the restore banner, injecting
the decision log into a prompt) each had tests, but nothing exercised them
as one sequence, which is where the interesting failures live: a snapshot
written under one session id and looked for under another restores nothing,
and every individual test still passes.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def workspace(tmp_path):
    (tmp_path / "app.py").write_text("def main():\n    return 1\n", encoding="utf-8")
    (tmp_path / "util.py").write_text("import app\n\ndef helper():\n    return app.main()\n", encoding="utf-8")
    return tmp_path


def test_it04_snapshot_survives_a_close_and_is_found_on_reopen(client, workspace):
    """The close/reopen boundary is the point of this test: a snapshot is
    only useful if the *next* process can find it."""
    root = str(workspace)
    client.post("/repo-map/build", json={"root": root})

    created = client.post("/vcm/snapshot", json={"root": root})
    assert created.status_code == 200, created.text

    context_dir = Path(root) / ".catalase" / "context"
    assert context_dir.exists(), "snapshot directory was not created"

    written = list(context_dir.iterdir())
    assert written, "snapshot reported success but wrote nothing"

    # Simulate a reopen: fresh lookup, no in-memory state carried over.
    main._repo_maps.clear()
    restored = client.get("/vcm/restore-prompt", params={"root": root})
    assert restored.status_code == 200, (
        f"a snapshot written before close was not found after reopen: {restored.text}"
    )


def test_it04_restored_context_carries_real_project_content(client, workspace):
    """A restore that returns an empty or generic summary would pass a
    mechanical check while being useless to the model."""
    root = str(workspace)
    client.post("/repo-map/build", json={"root": root})
    client.post("/vcm/snapshot", json={"root": root})

    main._repo_maps.clear()
    restored = client.get("/vcm/restore-prompt", params={"root": root})
    assert restored.status_code == 200, restored.text
    payload = restored.json()

    prompt = payload.get("text_fallback_prompt") or ""
    assert prompt.strip(), "restored prompt is empty"
    # It must describe *this* project rather than being boilerplate.
    assert any(token in prompt for token in ("app", "util", "file", "function")), prompt[:200]
    # The text fallback must work with no vision model available — that is
    # the whole point of shipping one.
    assert "png_path" in payload


def test_it04_snapshot_artifacts_are_all_valid(client, workspace):
    """E2E-07's three artifacts, checked as a set rather than individually —
    a PNG without its decision log restores nothing useful."""
    root = str(workspace)
    client.post("/repo-map/build", json={"root": root})
    client.post("/vcm/snapshot", json={"root": root})

    context_dir = Path(root) / ".catalase" / "context"
    pngs = list(context_dir.glob("*.png"))
    jsons = list(context_dir.glob("*.json"))
    txts = list(context_dir.glob("*.txt"))

    assert pngs and jsons and txts, f"missing artifacts: png={len(pngs)} json={len(jsons)} txt={len(txts)}"
    assert pngs[0].stat().st_size > 0
    json.loads(jsons[0].read_text(encoding="utf-8"))  # raises if malformed
    assert txts[0].read_text(encoding="utf-8").strip()


def test_it04_reopening_a_workspace_with_no_snapshot_reports_absence_not_an_error(client, tmp_path):
    """First-ever open must not look like a failure — the banner should
    simply not appear."""
    restored = client.get("/vcm/restore-prompt", params={"root": str(tmp_path)})
    assert restored.status_code == 404
    body = restored.json()
    # A structured, actionable error rather than a bare failure (UX-09).
    assert body["error"]["code"] == "NO_SNAPSHOT"
    assert body["error"]["hint"]
