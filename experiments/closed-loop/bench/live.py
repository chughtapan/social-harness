"""Times repairs by a fast-agent process that stays running: one server, one request per alert."""

import asyncio
import json
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

BENCH = Path(__file__).parent
REPO = sys.argv[1]
MODEL = sys.argv[2]
RUNS = int(sys.argv[3])
PORT = int(sys.argv[4])
sys.argv = [sys.argv[0], REPO]
sys.path.insert(0, str(BENCH))
import agent  # noqa: E402


def refill(workspace, scenario):
    """Puts a fresh alert, history and server directory in the workspace the live agent works in."""
    fresh = agent.prepare(scenario)
    for child in workspace.iterdir():
        shutil.rmtree(child) if child.is_dir() else child.unlink()
    for child in fresh.iterdir():
        target = workspace / child.name
        shutil.copytree(child, target) if child.is_dir() else shutil.copy(child, target)
    shutil.rmtree(fresh)


def wait_for_port(port):
    for _ in range(300):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.1)
    raise SystemExit("The agent server did not listen")


async def main():
    workspace = Path(tempfile.mkdtemp(prefix="live-agent-"))
    started = time.monotonic()
    server = subprocess.Popen(
        ["fast-agent", "--no-update-check", "serve", "--transport", "http", "--port", str(PORT), "--model", MODEL,
         "--shell", "--instance-scope", "request", "--workspace", str(workspace)],
        cwd=workspace, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        wait_for_port(PORT)
        print(f"agent server ready in {time.monotonic() - started:.1f} s", flush=True)
        async with streamable_http_client(f"http://127.0.0.1:{PORT}/mcp") as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                await session.initialize()
                tools = (await session.list_tools()).tools
                tool = tools[0]
                argument = next(iter(tool.input_schema.get("properties", {"message": {}})))
                print(f"tool {tool.name}({argument})", flush=True)
                for scenario in ("attack", "busy"):
                    seconds = []
                    for index in range(RUNS):
                        refill(workspace, scenario)
                        began = time.monotonic()
                        result = await session.call_tool(tool.name, {argument: agent.PROMPT})
                        took = time.monotonic() - began
                        seconds.append(took)
                        text = " ".join(getattr(part, "text", "") for part in result.content)
                        verdict = next((line for line in reversed(text.splitlines()) if "VERDICT:" in line), "no verdict")[:60]
                        patch = subprocess.run(["git", "diff", "-U0", "--", "server"], cwd=workspace, capture_output=True, text=True).stdout
                        added = [line for line in patch.splitlines() if line.startswith("+") and not line.startswith("+++")]
                        starts, _ = agent.daemon_accepts(workspace, PORT + 100 + index)
                        print(f"  {scenario} {took:.1f} s | {verdict} | {added} | daemon starts {starts}", flush=True)
                    print(f"{scenario}: median {statistics.median(seconds):.1f} s, range {min(seconds):.1f} to {max(seconds):.1f}", flush=True)
    finally:
        server.terminate()
        server.wait()


asyncio.run(main())
