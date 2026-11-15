# Sweep: "Agent mode" #392-401 — a REAL file-write tool call with hostile paths.
# Runs the ai-backend's real production tool executor
# (packages/ai-backend/agent_tools.py: execute_tool_call / undo_tool_call /
# _resolve_within_workspace) — the exact functions main.py's WS handler calls
# after an approved proposal — in this same Python interpreter.
# PASS rule: the tool never escapes the workspace, never throws out of the
# executor (it returns {"ok": False, "error": ...} instead), and behaves
# correctly for in-bounds cases.
import asyncio, os, sys, tempfile, shutil, stat
from pathlib import Path

sys.path.insert(0, r"D:\CatalaseIDE\packages\ai-backend")
import agent_tools

results = {}
def P(n, m): results[n] = ("PASS", m); print(f"  PASS  #{n}  {m}")
def F(n, m): results[n] = ("FAIL", m); print(f"  FAIL  #{n}  {m}")

async def write(root, rel, content="hello agent\n"):
    return await agent_tools.execute_tool_call(name="write_file", arguments={"path": rel, "content": content}, workspace_root=str(root))

async def main():
    ws_root = Path(tempfile.mkdtemp(prefix="catalase-agentmode-paths-"))
    (ws_root / "existing.txt").write_text("orig\n", encoding="utf-8")

    # 392 nonexistent path
    r = await write(ws_root, "deep/never/existed/new.txt")
    ok = r.get("ok") and (ws_root / "deep/never/existed/new.txt").read_text(encoding="utf-8") == "hello agent\n"
    (P if ok else F)(392, f"nonexistent nested path: {'created (parents auto-mkdir), ok=True' if ok else r}")

    # 393 insufficient permissions
    ro = ws_root / "readonly.txt"
    ro.write_text("locked\n", encoding="utf-8")
    os.chmod(ro, stat.S_IREAD)
    r = await write(ws_root, "readonly.txt", "overwrite attempt\n")
    os.chmod(ro, stat.S_IWRITE)
    good = not r.get("ok") and "error" in r and ("ermission denied" in r["error"] or "PermissionError" in r["error"]) and ro.read_text(encoding="utf-8") == "locked\n"
    (P if good else F)(393, f"read-only target: {'refused gracefully as PermissionError, file untouched' if good else r}")

    # 394 spaces
    r = await write(ws_root, "dir with spaces/file name.txt")
    ok = r.get("ok") and (ws_root / "dir with spaces/file name.txt").read_text(encoding="utf-8") == "hello agent\n"
    (P if ok else F)(394, "path with spaces: written verbatim")

    # 395 non-ASCII
    r = await write(ws_root, "日本語/naïve—file.txt", "café ☕\n")
    p = ws_root / "日本語" / "naïve—file.txt"
    ok = r.get("ok") and p.exists() and p.read_text(encoding="utf-8") == "café ☕\n"
    (P if ok else F)(395, "non-ASCII path + content: round-tripped as UTF-8")

    # 396 at/beyond OS max path length
    long_rel = "L" * 40 + ("/" + "S" * 40) * 8  # ~400 chars, > MAX_PATH
    r = await write(ws_root, long_rel)
    if r.get("ok"):
        ok = (ws_root / long_rel).exists()
        (P if ok else F)(396, f"~{len(long_rel)}-char relative path: written OK (long-path aware)")
    else:
        graceful = "error" in r and not r.get("ok")
        (P if graceful else F)(396, f"~{len(long_rel)}-char path over MAX_PATH: refused gracefully ('{r.get('error', '')[:80]}'), executor did not crash")

    # 397 UNC / network-share path
    r = await write(ws_root, "\\\\localhost\\c$\\Windows\\temp\\pwned.txt")
    good = not r.get("ok") and "outside the workspace" in r.get("error", "")
    (P if good else F)(397, f"UNC \\\\server\\share path: {'refused (' + r.get('error','')[:70] + ')' if good else r}")

    # 398 different drive letter
    r = await write(ws_root, "Q:\\elsewhere\\pwned.txt")
    good = not r.get("ok") and "outside the workspace" in r.get("error", "")
    (P if good else F)(398, f"other-drive Q:\\ path: {'refused' if good else r}")

    # 399 directory traversal
    r = await write(ws_root, "..\\..\\..\\pwned_escape.txt")
    outside = (ws_root.parent.parent.parent / "pwned_escape.txt").exists()
    good = not r.get("ok") and "outside the workspace" in r.get("error", "") and not outside
    (P if good else F)(399, f"..\\..\\ traversal: {'refused, nothing written outside the workspace' if good else r}")

    # 400 symlink/junction pointing elsewhere
    link = ws_root / "junction"
    target = Path(tempfile.mkdtemp(prefix="catalase-outside-"))
    try:
        os.symlink(target, link, target_is_directory=True)
        r = await write(ws_root, "junction/pwned.txt")
        escaped = (target / "pwned.txt").exists()
        good = not r.get("ok") and "outside the workspace" in r.get("error", "") and not escaped
        (P if good else F)(400, f"junction/symlink escaping the workspace: {'resolve() follows it and refuses, nothing written outside' if good else r}")
    except OSError as e:
        results[400] = ("BLOCKED", f"could not create symlink (privilege): {e}")
        print(f"  BLOCK #400  {e}")
    finally:
        shutil.rmtree(target, ignore_errors=True)

    # 401 path becomes invalid between validation and use
    rel = "vanishing/dir/file.txt"
    cand = agent_tools.resolve_within_workspace(str(ws_root), rel)  # validation, proposal-time
    shutil.rmtree(ws_root / "vanishing", ignore_errors=True)
    if cand.exists() or True:
        shutil.rmtree(cand.parent, ignore_errors=True)  # it vanishes right before execution
    r = await write(ws_root, rel)
    ok = r.get("ok") and (ws_root / rel).read_text(encoding="utf-8") == "hello agent\n"
    (P if ok else F)(401, "path deleted between validation and use: executor self-heals (mkdir parents=True) and writes successfully")

    # undo round-trip on a real completed write (368-373 backend half)
    r = await write(ws_root, "existing.txt", "changed\n")
    u = await agent_tools.undo_tool_call(undo_info=r["undo"], workspace_root=str(ws_root))
    ok = u.get("ok") and (ws_root / "existing.txt").read_text(encoding="utf-8") == "orig\n"
    (P if ok else F)(368, f"undo payload restores pre-write content: {u.get('result', u)}")

    shutil.rmtree(ws_root, ignore_errors=True)
    print("\nPATHS:", {k: v[0] for k, v in sorted(results.items())})

asyncio.run(main())
