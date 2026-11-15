"""Visual Context Memory engine (spec Section 8.1, Phase 3 — MVP+ labeled experimental).

Caveat (spec Section 11): measured token reduction is realistically 3-8x, NOT
the earlier 19x claim. Ship as opt-in / experimental. Always keep the text
fallback path working since vision-LLM misreads are possible.
"""
from __future__ import annotations

import json
import tempfile
import time
from pathlib import Path

import networkx as nx

DEFAULT_CONTEXT_DIR = Path(".catalase") / "context"
SNAPSHOT_RETENTION_DAYS = 90


def build_graph_from_repo_map(files: list[dict], edges: list[tuple[str, str]]) -> nx.DiGraph:
    graph = nx.DiGraph()
    for f in files:
        graph.add_node(f["path"], loc=f.get("loc", 0), language=f.get("language", ""))
    for src, dst in edges:
        graph.add_edge(src, dst)
    return graph


def render_snapshot_png(graph: nx.DiGraph, out_path: Path) -> Path:
    """Render an 800x600 PNG dependency graph. Requires matplotlib; caller
    should catch ImportError/RuntimeError in headless CI environments."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(figsize=(8, 6), dpi=100)
    pos = nx.spring_layout(graph, seed=42)
    sizes = [max(50, graph.nodes[n].get("loc", 10)) for n in graph.nodes]
    nx.draw(graph, pos, ax=ax, node_size=sizes, with_labels=False, arrows=True)
    fig.savefig(out_path, format="png")
    plt.close(fig)
    return out_path


def warm_up_matplotlib() -> None:
    """Pays matplotlib's one-time import + first-savefig cost (backend init,
    font-manager cache build) up front at backend startup, instead of on the
    first real snapshot -- measured directly: ~0.8-1.2s import+backend-init
    plus ~0.3-0.4s first savefig on this machine, dropping to ~0.02s on every
    later render in the same process (bug B9: the on-close snapshot's
    VCM_SNAPSHOT_GRACE_MS quit-latency budget in main.js was sized for the
    fast warm case, but the FIRST snapshot for a project — always exactly
    the case that can land on quit, since a session's first real quit is
    typically also its first close — paid the full cold cost, which measured
    4.5-6.8s on the reporter's machine, comfortably exceeding the grace
    window). Never raises: a warm-up failure here must never block backend
    startup or crash it -- render_snapshot_png's own callers already handle
    ImportError/RuntimeError for genuinely headless/matplotlib-less
    environments, and a failed warm-up just means the first real snapshot
    pays the cold cost as before, not a new failure mode."""
    warmup_path = Path(tempfile.gettempdir()) / "catalase_vcm_warmup.png"
    try:
        render_snapshot_png(nx.DiGraph(), warmup_path)
    except Exception:
        pass
    finally:
        warmup_path.unlink(missing_ok=True)


def write_snapshot(
    graph: nx.DiGraph,
    decisions: list[dict],
    summary_text: str,
    *,
    out_dir: Path = DEFAULT_CONTEXT_DIR,
    date_str: str | None = None,
) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    date_str = date_str or time.strftime("%Y%m%d")

    png_path = out_dir / f"snapshot_{date_str}.png"
    json_path = out_dir / f"snapshot_{date_str}.json"
    txt_path = out_dir / f"snapshot_{date_str}.txt"

    render_snapshot_png(graph, png_path)
    json_path.write_text(json.dumps(decisions, indent=2))

    truncated_summary = summary_text[:500]  # keep under UT-07's 500-char bound
    txt_path.write_text(truncated_summary)

    return {"png": str(png_path), "json": str(json_path), "txt": str(txt_path)}


def build_restore_prompt(summary_text: str, decisions: list[dict]) -> str:
    """Fallback text-only restore prompt (used when no vision LLM is available,
    or as the primary path until vision integration lands)."""
    decision_lines = "\n".join(f"- {d.get('text', '')}" for d in decisions[:10])
    # Was hardcoded to "yesterday's project state" regardless of which
    # snapshot date was actually restored -- the renderer's own banner text
    # (vcmRestoreBanner.js) says "snapshot from today" for a same-day
    # snapshot, so a same-day Resume showed contradictory wording ("today"
    # in the banner, "yesterday's" in the injected bubble), which is exactly
    # the kind of thing that reads as "not even sure what we are resuming."
    # /vcm/restore-prompt's date param defaults to today when omitted (see
    # its handler above), so this function has no date context of its own
    # to be more specific than "the project's" without threading one
    # through -- neutral wording that's correct regardless of snapshot age.
    return (
        "Resume this project. Here is the project's saved state:\n\n"
        f"{summary_text}\n\nRecent decisions:\n{decision_lines}"
    )
