import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2].parent / "packages" / "ai-backend"))

import mcp_client

PY = str(Path(__file__).resolve().parents[2].parent / "packages" / "ai-backend" / ".venv" / "Scripts" / "python.exe")
FAKE_SERVER = str(Path(__file__).with_name("sweep-MCPservers-fake-server.py"))


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        cfgdir = Path(tmp) / ".catalase"
        cfgdir.mkdir()
        (cfgdir / "mcp_servers.json").write_text(json.dumps({
            "servers": [{"name": "fake", "command": PY, "args": [FAKE_SERVER], "env": {"FAKE_MCP_TOOL_COUNT": "1"}}]
        }))
        mgr = mcp_client.McpManager()
        failed = await mgr.ensure_connected(tmp)
        print("failed:", failed)
        print("tools:", mgr.list_tools())
        print("status:", mgr.status())
        await mgr.close_all()
        print("OK")

asyncio.run(main())
