#!/usr/bin/env python3
"""A real-ish MCP (Model Context Protocol) server for Catalase.

Project: give the agent a custom tool to query a tiny tasks database, so it can
answer "what's overdue?" without you writing a line of SQL by hand.

Exposes three tools over stdio MCP:
    list_tasks(status)   -> tasks filtered by status ('open'|'done'|'all')
    add_task(title, due) -> insert a task, returns its id
    overdue_tasks()      -> tasks past their due date and still open

Backed by a local SQLite file (tasks.db) created next to this script, so the
data is real and the agent's tool calls actually change it.

Run standalone to sanity-check:
    pip install mcp
    python example-server.py

Then register it in Catalase: Settings -> MCP Servers -> Add:
    command: python
    args:    ["<absolute path>/example-server.py"]
"""
import sqlite3
from datetime import date
from pathlib import Path

from mcp.server.fastmcp import FastMCP

DB = Path(__file__).with_name("tasks.db")
mcp = FastMCP("catalase-tasks")


def _conn() -> sqlite3.Connection:
    con = sqlite3.connect(DB)
    con.execute(
        "CREATE TABLE IF NOT EXISTS tasks ("
        "id INTEGER PRIMARY KEY, title TEXT, due TEXT, status TEXT DEFAULT 'open')"
    )
    return con


@mcp.tool()
def list_tasks(status: str = "all") -> list[dict]:
    """List tasks. status is 'open', 'done', or 'all'."""
    con = _conn()
    if status == "all":
        rows = con.execute("SELECT id, title, due, status FROM tasks").fetchall()
    else:
        rows = con.execute(
            "SELECT id, title, due, status FROM tasks WHERE status = ?", (status,)
        ).fetchall()
    con.close()
    return [{"id": r[0], "title": r[1], "due": r[2], "status": r[3]} for r in rows]


@mcp.tool()
def add_task(title: str, due: str) -> int:
    """Add a task. due is an ISO date like '2026-12-01'. Returns the new task id."""
    con = _conn()
    cur = con.execute("INSERT INTO tasks (title, due) VALUES (?, ?)", (title, due))
    con.commit()
    task_id = cur.lastrowid
    con.close()
    return task_id


@mcp.tool()
def overdue_tasks() -> list[dict]:
    """Return open tasks whose due date is before today."""
    today = date.today().isoformat()
    con = _conn()
    rows = con.execute(
        "SELECT id, title, due, status FROM tasks WHERE status = 'open' AND due < ?",
        (today,),
    ).fetchall()
    con.close()
    return [{"id": r[0], "title": r[1], "due": r[2], "status": r[3]} for r in rows]


if __name__ == "__main__":
    mcp.run()
