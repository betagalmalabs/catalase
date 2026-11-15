"""Custom slash commands (Claude Code VS Code extension parity gap):
.catalase/commands/<name>.md files in a workspace become /<name> commands."""
from __future__ import annotations

from fastapi.testclient import TestClient

import main


def test_list_custom_commands_returns_empty_when_no_commands_dir(tmp_path):
    client = TestClient(main.app)
    resp = client.get("/commands", params={"root": str(tmp_path)})
    assert resp.json() == {"commands": []}


def test_list_custom_commands_reads_markdown_files(tmp_path):
    commands_dir = tmp_path / ".catalase" / "commands"
    commands_dir.mkdir(parents=True)
    (commands_dir / "review.md").write_text("# Code review\n\nReview $ARGUMENTS for bugs and style issues.")
    (commands_dir / "test-plan.md").write_text("Write a test plan for $ARGUMENTS.")

    client = TestClient(main.app)
    resp = client.get("/commands", params={"root": str(tmp_path)})
    commands = {c["name"]: c for c in resp.json()["commands"]}

    assert set(commands) == {"review", "test-plan"}
    assert commands["review"]["description"] == "Code review"
    assert "$ARGUMENTS" in commands["review"]["template"]
    assert commands["test-plan"]["description"] == "Write a test plan for $ARGUMENTS."


def test_list_custom_commands_ignores_non_markdown_files(tmp_path):
    commands_dir = tmp_path / ".catalase" / "commands"
    commands_dir.mkdir(parents=True)
    (commands_dir / "review.md").write_text("# Review")
    (commands_dir / "notes.txt").write_text("not a command")

    client = TestClient(main.app)
    resp = client.get("/commands", params={"root": str(tmp_path)})
    assert [c["name"] for c in resp.json()["commands"]] == ["review"]
