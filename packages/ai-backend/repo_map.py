"""Repo Map — Tree-sitter AST graph (spec Section 4/8, UT-06, PT-03, PT-10).

Real Tree-sitter parsing for Python/JS/TS (the 25-language target from the
spec is not attempted here — these three cover this repo's own two
languages plus the most common web stack, and every other grammar plugs
into the same `LANGUAGE_PARSERS` table). Extracts function/class
definitions per file and import edges between files, stored as a SQLite
graph so `to_prompt_context()` can inject a file's neighbourhood into a
chat prompt without re-parsing on every request.
"""
from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from tree_sitter import Language, Node, Parser

DEFAULT_DB_PATH = Path(".catalase") / "repomap.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    language TEXT,
    function_count INTEGER DEFAULT 0,
    loc INTEGER DEFAULT 0,
    last_modified REAL
);

CREATE TABLE IF NOT EXISTS symbols (
    file TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    line INTEGER NOT NULL,
    PRIMARY KEY (file, name, line)
);

CREATE TABLE IF NOT EXISTS edges (
    src TEXT NOT NULL,
    dst TEXT NOT NULL,
    weight INTEGER DEFAULT 1,
    PRIMARY KEY (src, dst)
);
"""


def _python_parser() -> Parser:
    import tree_sitter_python as ts

    return Parser(Language(ts.language()))


def _javascript_parser() -> Parser:
    import tree_sitter_javascript as ts

    return Parser(Language(ts.language()))


def _typescript_parser() -> Parser:
    import tree_sitter_typescript as ts

    return Parser(Language(ts.language_typescript()))


LANGUAGE_BY_EXTENSION = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".tsx": "typescript",
}

# Lazily constructed on first use per language — Parser objects are cheap to
# reuse across files of the same language, expensive to reconstruct per file.
_PARSER_FACTORIES = {
    "python": _python_parser,
    "javascript": _javascript_parser,
    "typescript": _typescript_parser,
}
_parser_cache: dict[str, Parser] = {}


def _get_parser(language: str) -> Parser | None:
    if language not in _PARSER_FACTORIES:
        return None
    if language not in _parser_cache:
        _parser_cache[language] = _PARSER_FACTORIES[language]()
    return _parser_cache[language]


def detect_language(path: str) -> str | None:
    ext = Path(path).suffix
    return LANGUAGE_BY_EXTENSION.get(ext)


# Node types that count as a "definition" worth indexing, per language.
DEFINITION_NODE_TYPES = {
    "python": {"function_definition": "function", "class_definition": "class"},
    "javascript": {"function_declaration": "function", "class_declaration": "class"},
    "typescript": {"function_declaration": "function", "class_declaration": "class", "interface_declaration": "interface"},
}

IMPORT_NODE_TYPES = {
    "python": {"import_statement", "import_from_statement"},
    "javascript": {"import_statement"},
    "typescript": {"import_statement"},
}


def _node_name(node: Node) -> str | None:
    for child in node.children:
        if child.type == "identifier" or child.type == "type_identifier":
            return child.text.decode("utf-8", errors="replace")
    return None


def _extract_import_targets(node: Node, language: str) -> list[str]:
    """Pulls the raw module/path string(s) out of an import statement node,
    e.g. 'from foo.bar import baz' -> ['foo.bar'], "import './utils'" ->
    ['./utils']. Resolution to an actual file path (relative imports only,
    same-project) happens in the caller, which has the project root."""
    targets: list[str] = []
    if language == "python":
        for child in node.children:
            if child.type == "dotted_name":
                targets.append(child.text.decode("utf-8", errors="replace"))
                break  # first dotted_name is the module path in both import forms
    else:  # javascript/typescript
        for child in node.children:
            if child.type == "string":
                text = child.text.decode("utf-8", errors="replace").strip("'\"")
                targets.append(text)
    return targets


def parse_file(content: str, language: str) -> dict:
    """Returns {'symbols': [{'name','kind','line'}], 'imports': [str], 'loc': int}
    for a single file's source text. Pure function — no DB access — so it's
    independently testable without a repo on disk."""
    parser = _get_parser(language)
    if parser is None:
        return {"symbols": [], "imports": [], "loc": content.count("\n") + 1}

    tree = parser.parse(content.encode("utf-8"))
    definition_types = DEFINITION_NODE_TYPES.get(language, {})
    import_types = IMPORT_NODE_TYPES.get(language, set())

    symbols = []
    imports = []

    def walk(node: Node) -> None:
        if node.type in definition_types:
            name = _node_name(node)
            if name:
                symbols.append({"name": name, "kind": definition_types[node.type], "line": node.start_point[0] + 1})
        if node.type in import_types:
            imports.extend(_extract_import_targets(node, language))
        for child in node.children:
            walk(child)

    walk(tree.root_node)
    return {"symbols": symbols, "imports": imports, "loc": content.count("\n") + 1}


class RepoMap:
    """Incremental code graph. build_project() does a full pass; update_file()
    is called on save for incremental refresh (spec: <1s per UT-06)."""

    def __init__(self, db_path: Path = DEFAULT_DB_PATH) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        # check_same_thread=False: this instance is shared across multiple
        # FastAPI request handlers (build/update/search/find-file), which
        # Starlette can dispatch to different threadpool threads — sqlite3's
        # default thread affinity would raise ProgrammingError otherwise.
        # See pmp_store.py's PMPStore.__init__ for the same fix + the real
        # test failure that surfaced it.
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.executescript(SCHEMA)
        self._conn.commit()

    def upsert_file(self, path: str, *, language: str, loc: int, function_count: int = 0) -> None:
        self._conn.execute(
            """INSERT INTO files (path, language, function_count, loc, last_modified)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(path) DO UPDATE SET
                 language=excluded.language, function_count=excluded.function_count,
                 loc=excluded.loc, last_modified=excluded.last_modified""",
            (path, language, function_count, loc, time.time()),
        )
        self._conn.commit()

    def replace_symbols(self, path: str, symbols: list[dict]) -> None:
        self._conn.execute("DELETE FROM symbols WHERE file = ?", (path,))
        self._conn.executemany(
            "INSERT INTO symbols (file, name, kind, line) VALUES (?, ?, ?, ?)",
            [(path, s["name"], s["kind"], s["line"]) for s in symbols],
        )
        self._conn.commit()

    def replace_edges_from(self, src: str, dst_paths: list[str]) -> None:
        self._conn.execute("DELETE FROM edges WHERE src = ?", (src,))
        for dst in dst_paths:
            self.add_edge(src, dst)

    def add_edge(self, src: str, dst: str) -> None:
        self._conn.execute(
            """INSERT INTO edges (src, dst, weight) VALUES (?, ?, 1)
               ON CONFLICT(src, dst) DO UPDATE SET weight = weight + 1""",
            (src, dst),
        )
        self._conn.commit()

    def all_files(self) -> list[dict]:
        rows = self._conn.execute("SELECT path, language, loc FROM files").fetchall()
        return [{"path": r[0], "language": r[1], "loc": r[2]} for r in rows]

    def all_edges(self) -> list[tuple[str, str]]:
        rows = self._conn.execute("SELECT src, dst FROM edges").fetchall()
        return [(r[0], r[1]) for r in rows]

    def edge_count(self) -> int:
        return self._conn.execute("SELECT COUNT(*) FROM edges").fetchone()[0]

    def symbol_count(self) -> int:
        return self._conn.execute("SELECT COUNT(*) FROM symbols").fetchone()[0]

    def neighbours(self, path: str, depth: int = 1) -> set[str]:
        seen = {path}
        frontier = {path}
        for _ in range(depth):
            if not frontier:
                break
            placeholders = ",".join("?" * len(frontier))
            rows = self._conn.execute(
                f"SELECT dst FROM edges WHERE src IN ({placeholders})", tuple(frontier)
            ).fetchall()
            frontier = {r[0] for r in rows} - seen
            seen |= frontier
        seen.discard(path)
        return seen

    def find_file(self, filename_query: str, limit: int = 5) -> list[str]:
        """Resolves a bare filename (as an LLM would reference it in chat,
        e.g. 'cost_tracker.py') to full indexed paths — a separate lookup
        from find_symbol() since this matches the `files` table's path
        column by suffix, not the `symbols` table's name column."""
        rows = self._conn.execute(
            "SELECT path FROM files WHERE path LIKE ? LIMIT ?",
            (f"%{filename_query}", limit),
        ).fetchall()
        return [r[0] for r in rows]

    def fuzzy_find_files(self, query: str, limit: int = 20) -> list[str]:
        """Substring match over indexed file paths for the @-mention
        popover (spec: 'Typing @ ... opens a fuzzy-search popover over the
        open project's file tree, built on the repo-map... not a new
        index'). Distinct from find_file()'s suffix-only match (which is
        tuned for resolving a bare filename an LLM already named exactly)
        — this needs to match partial, in-progress typing anywhere in the
        path, ranked by filename-prefix match first (closest to what a
        human means by typing the start of a name) then by path length
        (shorter/more-specific paths first)."""
        if not query:
            rows = self._conn.execute("SELECT path FROM files ORDER BY path LIMIT ?", (limit,)).fetchall()
            return [r[0] for r in rows]
        rows = self._conn.execute(
            "SELECT path FROM files WHERE path LIKE ? COLLATE NOCASE", (f"%{query}%",)
        ).fetchall()
        paths = [r[0] for r in rows]

        def sort_key(path: str) -> tuple[int, int]:
            filename = path.replace("\\", "/").rsplit("/", 1)[-1]
            prefix_match = 0 if filename.lower().startswith(query.lower()) else 1
            return (prefix_match, len(path))

        paths.sort(key=sort_key)
        return paths[:limit]

    def find_symbol(self, query: str, limit: int = 20) -> list[dict]:
        """Ranked file:line results for a symbol-name substring query — the
        deferred 'AI Search' item, now unblocked. Not semantic search (that
        needs embeddings, a bigger separate feature); this is substring
        matching over the indexed symbol table, which is still a real
        improvement over grepping the whole tree by hand."""
        rows = self._conn.execute(
            "SELECT file, name, kind, line FROM symbols WHERE name LIKE ? ORDER BY name LIMIT ?",
            (f"%{query}%", limit),
        ).fetchall()
        return [{"file": r[0], "name": r[1], "kind": r[2], "line": r[3]} for r in rows]

    def to_prompt_context(self, path: str, depth: int = 2, max_tokens: int = 2000) -> str:
        """Render a compact text summary of a file's neighbourhood for prompt
        injection. Token budget target per PT-10 (<2000 tokens for 500 files)."""
        neighbours = self.neighbours(path, depth=depth)
        lines = [f"# Repo map context for {path}", f"Related files: {', '.join(sorted(neighbours)) or '(none)'}"]
        text = "\n".join(lines)
        approx_tokens = len(text) // 4
        if approx_tokens > max_tokens:
            text = text[: max_tokens * 4]
        return text

    def close(self) -> None:
        self._conn.close()


def _resolve_relative_import(project_root: Path, source_file: Path, import_target: str, language: str) -> str | None:
    """Best-effort resolution of a relative import to an actual project file.
    Only resolves same-project relative imports (./foo, ../bar, or Python
    dotted paths that match a file under the project root) — third-party
    package imports (os, react, lodash...) intentionally resolve to None and
    are dropped, since they're not part of this repo's own graph."""
    if language == "python":
        candidate = project_root / (import_target.replace(".", "/") + ".py")
        if candidate.exists():
            return str(candidate)
        return None
    # javascript/typescript: only handle explicit relative paths
    if not import_target.startswith("."):
        return None
    base = (source_file.parent / import_target).resolve()
    for suffix in ("", ".js", ".jsx", ".ts", ".tsx", "/index.js", "/index.ts"):
        candidate = Path(str(base) + suffix)
        if candidate.exists():
            return str(candidate)
    return None


# Ceiling on a single full-project parse. Risk Register (Section 11): a
# monorepo above ~10K files makes a synchronous full parse take long enough
# to look like a hang, and the marginal value of indexing the 12,000th file
# is near zero for the context-injection this feeds.
#
# Stopping at a bound and *saying so* is better than either alternative:
# grinding for minutes with no feedback, or silently indexing a fraction of
# the project while reporting success. The returned summary carries
# `truncated` so callers can surface it rather than quietly under-serving.
MAX_FILES_PER_BUILD = 10_000


def build_project(
    root: str,
    repo_map: RepoMap,
    *,
    ignored_dirs: set[str] | None = None,
    max_files: int = MAX_FILES_PER_BUILD,
    progress_every: int = 500,
    on_progress=None,
) -> dict:
    """Full-project parse (spec: on folder open). Returns a small summary
    dict for a progress/status message, not a full listing — the graph
    itself is the source of truth, queried via RepoMap's own methods.

    on_progress, if given, is called with (files_indexed, elapsed_seconds)
    every `progress_every` files so a long build can show real movement
    instead of an indeterminate spinner."""
    ignored = ignored_dirs or {"node_modules", ".git", "__pycache__", ".venv", "dist", "build"}
    root_path = Path(root)
    files_indexed = 0
    truncated = False
    start = time.time()

    for file_path in root_path.rglob("*"):
        if files_indexed >= max_files:
            truncated = True
            break
        if not file_path.is_file():
            continue
        if any(part in ignored for part in file_path.parts):
            continue
        language = detect_language(str(file_path))
        if not language:
            continue
        try:
            content = file_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        parsed = parse_file(content, language)
        rel_path = str(file_path)
        repo_map.upsert_file(rel_path, language=language, loc=parsed["loc"], function_count=len(parsed["symbols"]))
        repo_map.replace_symbols(rel_path, parsed["symbols"])
        resolved_edges = [
            resolved
            for target in parsed["imports"]
            if (resolved := _resolve_relative_import(root_path, file_path, target, language))
        ]
        repo_map.replace_edges_from(rel_path, resolved_edges)
        files_indexed += 1

        if on_progress and files_indexed % progress_every == 0:
            on_progress(files_indexed, round(time.time() - start, 3))

    summary = {
        "files_indexed": files_indexed,
        "elapsed_seconds": round(time.time() - start, 3),
        "truncated": truncated,
    }
    if truncated:
        # Surfaced, not buried: a partially-indexed project gives weaker
        # context injection, and the user should know that rather than
        # wondering why the model keeps missing files.
        summary["truncated_reason"] = (
            f"Stopped after {max_files} files. Context injection covers the indexed subset only."
        )
    return summary


def update_file(root: str, file_path: str, repo_map: RepoMap) -> dict:
    """Incremental refresh for a single file, called on save (spec: debounced,
    <1s per UT-06). Re-parses just this file rather than the whole project."""
    language = detect_language(file_path)
    if not language:
        return {"updated": False, "reason": "unsupported language"}
    try:
        content = Path(file_path).read_text(encoding="utf-8", errors="ignore")
    except OSError as exc:
        return {"updated": False, "reason": str(exc)}
    parsed = parse_file(content, language)
    repo_map.upsert_file(file_path, language=language, loc=parsed["loc"], function_count=len(parsed["symbols"]))
    repo_map.replace_symbols(file_path, parsed["symbols"])
    resolved_edges = [
        resolved
        for target in parsed["imports"]
        if (resolved := _resolve_relative_import(Path(root), Path(file_path), target, language))
    ]
    repo_map.replace_edges_from(file_path, resolved_edges)
    return {"updated": True, "symbols": len(parsed["symbols"]), "edges": len(resolved_edges)}
