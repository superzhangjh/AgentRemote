#!/usr/bin/env python3
"""Smoke-test the local MCP server over Streamable HTTP."""

import asyncio
import json
import sys

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


async def main(url: str) -> int:
    async with streamable_http_client(url) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            print("tools:", [t.name for t in tools.tools])
            for name, args in [
                ("ping", {"message": "hello from test"}),
                ("list_dir", {"path": ".", "max_entries": 10}),
                ("git_status", {"cwd": "."}),
            ]:
                result = await session.call_tool(name, args)
                text = "\n".join(
                    block.text for block in result.content if getattr(block, "type", "") == "text"
                )
                print(f"--- {name} ---")
                print(text[:1200])
    return 0


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8766/mcp"
    raise SystemExit(asyncio.run(main(url)))
