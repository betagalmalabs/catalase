"""Covers spec Test Case IDs: E2E-07 (PNG/JSON/TXT exist and are valid),
UT-08 (restore prompt structure)."""
from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import main


def _client():
    return TestClient(main.app)


@pytest.fixture
def tmp_root():
    with tempfile.TemporaryDirectory() as tmp:
        root = str(Path(tmp).resolve())
        yield root
        for store_dict in (main._pmp_stores, main._repo_maps):
            if root in store_dict:
                store_dict.pop(root).close()
        main._vcm_last_signature.pop(root, None)


async def _fake_stream_chat(*, model, message):
    yield "Working on the repo map and VCM snapshot generation."


def test_vcm_snapshot_requires_indexed_workspace(tmp_root):
    resp = _client().post("/vcm/snapshot", json={"root": tmp_root})
    body = resp.json()
    assert resp.status_code == 400
    assert body["error"]["code"] == "NOT_INDEXED"
    assert body["error"]["hint"]


def test_vcm_snapshot_produces_valid_png_json_txt(monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    build_resp = _client().post("/repo-map/build", json={"root": tmp_root})
    assert build_resp.json()["files_indexed"] == 1

    resp = _client().post("/vcm/snapshot", json={"root": tmp_root})
    body = resp.json()
    assert resp.status_code == 200
    assert body["experimental"] is True
    assert body["summary"] == "Working on the repo map and VCM snapshot generation."

    png_path = Path(body["png"])
    json_path = Path(body["json"])
    txt_path = Path(body["txt"])
    assert png_path.exists()
    assert json_path.exists()
    assert txt_path.exists()

    with Image.open(png_path) as img:
        assert img.size == (800, 600)  # E2E-07 / UT-07
    assert len(txt_path.read_text()) <= 500


# Tester observation 1 fix (v1.0.1): the periodic 30-min trigger used to
# always do a full graph/PNG/LLM-summary rebuild even with zero file
# changes since the last snapshot. These two tests cover both the skip
# (negative flow) and the still-runs-when-changed case (positive flow).
def test_vcm_periodic_snapshot_skipped_when_unchanged(monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    first = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})
    assert first.status_code == 200
    assert first.json().get("skipped") is not True

    second = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})
    assert second.status_code == 200
    assert second.json()["skipped"] is True
    assert second.json()["reason"] == "unchanged"


def test_vcm_periodic_snapshot_runs_again_after_a_real_file_change(monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})
    _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})

    (Path(tmp_root) / "extra.py").write_text("def extra():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    resp = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})
    assert resp.status_code == 200
    assert resp.json().get("skipped") is not True


def test_vcm_on_close_snapshot_skipped_when_unchanged(monkeypatch, tmp_root):
    # B2 follow-up (v1.0.3): on-close now shares the same unchanged-skip gate
    # as periodic -- a snapshot moments ago by /remember or the periodic
    # timer with zero file changes since is redundant work to redo on quit,
    # and re-doing it adds real latency to the on-close grace window
    # (main.js's before-quit) for no benefit. This intentionally reverses
    # the older "on-close always runs" behavior below (see the /remember
    # test), which remains correct for /remember specifically.
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})
    resp = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "on-close"})
    assert resp.status_code == 200
    assert resp.json().get("skipped") is True


def test_vcm_on_close_snapshot_runs_when_changed(monkeypatch, tmp_root):
    # Companion to the skip case above: on-close must still run normally
    # (not silently skip) when there ARE real file changes since the last
    # snapshot, same as periodic's own change-detected case.
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})
    _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})

    (Path(tmp_root) / "extra.py").write_text("def extra():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    resp = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "on-close"})
    assert resp.status_code == 200
    assert resp.json().get("skipped") is not True


def test_vcm_remember_snapshot_always_runs_even_when_unchanged(monkeypatch, tmp_root):
    # /remember represents an explicit, one-off decision worth recording
    # right now -- unlike periodic/on-close, it must never be silently
    # skipped just because no file has changed since the last snapshot.
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "periodic"})
    resp = _client().post("/vcm/snapshot", json={"root": tmp_root, "reason": "remember"})
    assert resp.status_code == 200
    assert resp.json().get("skipped") is not True


def test_vcm_unchanged_skip_is_isolated_per_project(monkeypatch):
    # Directly answers a real concern raised about the on-close skip change:
    # with several projects opened and closed within one session, could one
    # project's "unchanged" signature ever cause a DIFFERENT project's
    # on-close snapshot to be wrongly skipped? _vcm_last_signature is keyed
    # by each project's own resolved absolute root path, so a fresh project
    # B (that has never been snapshotted) must never be treated as
    # "unchanged" just because some other project A's snapshot ran moments
    # earlier and happens to share process-wide state (the dict itself).
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)
    with tempfile.TemporaryDirectory() as tmp_a, tempfile.TemporaryDirectory() as tmp_b:
        root_a = str(Path(tmp_a).resolve())
        root_b = str(Path(tmp_b).resolve())
        try:
            (Path(root_a) / "a.py").write_text("def a():\n    pass\n")
            (Path(root_b) / "b.py").write_text("def b():\n    pass\n")
            _client().post("/repo-map/build", json={"root": root_a})
            _client().post("/repo-map/build", json={"root": root_b})

            # Project A: snapshot once, then immediately again with no
            # changes -- must skip (this is the behavior under test).
            resp_a1 = _client().post("/vcm/snapshot", json={"root": root_a, "reason": "on-close"})
            assert resp_a1.status_code == 200
            assert resp_a1.json().get("skipped") is not True
            resp_a2 = _client().post("/vcm/snapshot", json={"root": root_a, "reason": "on-close"})
            assert resp_a2.json().get("skipped") is True

            # Project B: its FIRST on-close snapshot ever, taken right after
            # A's. Must NOT be skipped -- B has no prior signature of its
            # own, regardless of what A just did.
            resp_b1 = _client().post("/vcm/snapshot", json={"root": root_b, "reason": "on-close"})
            assert resp_b1.status_code == 200
            assert resp_b1.json().get("skipped") is not True, (
                "project B's first-ever on-close snapshot was skipped -- "
                "this would mean project A's signature leaked into B's check"
            )
        finally:
            for root in (root_a, root_b):
                for store_dict in (main._pmp_stores, main._repo_maps):
                    if root in store_dict:
                        store_dict.pop(root).close()
                main._vcm_last_signature.pop(root, None)


def test_vcm_snapshot_falls_back_to_non_llm_summary_when_model_unavailable(monkeypatch, tmp_root):
    """A snapshot must never fail to generate just because the local model
    is unreachable — verifies the real fallback path, not just that it
    exists in the code."""
    async def failing_stream_chat(*, model, message):
        yield "[catalase] Ollama is not reachable at localhost:11434 — install Ollama and pull a model to get real completions."

    monkeypatch.setattr(main.ollama, "stream_chat", failing_stream_chat)

    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})

    resp = _client().post("/vcm/snapshot", json={"root": tmp_root})
    body = resp.json()
    assert resp.status_code == 200
    assert "[catalase]" not in body["summary"]  # the sentinel error never leaks into the summary
    assert "1 files indexed" in body["summary"] or "files indexed" in body["summary"]


def test_vcm_restore_prompt_returns_404_when_no_snapshot_exists(tmp_root):
    resp = _client().get("/vcm/restore-prompt", params={"root": tmp_root, "date": "19990101"})
    body = resp.json()
    assert resp.status_code == 404
    assert body["error"]["code"] == "NO_SNAPSHOT"


def test_vcm_restore_prompt_structure_under_900_tokens(monkeypatch, tmp_root):
    monkeypatch.setattr(main.ollama, "stream_chat", _fake_stream_chat)

    (Path(tmp_root) / "main.py").write_text("def run():\n    pass\n")
    _client().post("/repo-map/build", json={"root": tmp_root})
    _client().post("/session/remember", json={"root": tmp_root, "text": "use tabs.js for tab logic", "record_type": "CONVENTION"})

    snapshot_resp = _client().post("/vcm/snapshot", json={"root": tmp_root})
    date_str = Path(snapshot_resp.json()["png"]).stem.replace("snapshot_", "")

    restore_resp = _client().get("/vcm/restore-prompt", params={"root": tmp_root, "date": date_str})
    body = restore_resp.json()
    assert restore_resp.status_code == 200
    assert Path(body["png_path"]).exists()
    assert "use tabs.js for tab logic" in str(body["decisions"])
    assert body["experimental"] is True

    approx_tokens = len(body["text_fallback_prompt"]) // 4
    assert approx_tokens < 900  # UT-08
