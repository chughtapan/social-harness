"""The repair agent as a service: a fast-agent process that stays running, behind one HTTP endpoint.

POST / takes {"alert", "history", "files"} and answers {"verdict", "why", "edits"}. The agent has no shell and no
credentials: it reads what it is sent and proposes find-and-replace edits. The daemon applies and publishes them.

Run with fast-agent's environment: uv run --project ~/dev/fast-agent python repair_agent.py <port> <guide.md>
"""

import asyncio
import json
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

PORT = int(sys.argv[1])
GUIDE = Path(sys.argv[2]).read_text()
MODEL = sys.argv[3] if len(sys.argv) > 3 else "codexresponses.gpt-6.3-astra?reasoning=low&service_tier=fast"
AGENT_PORT = PORT + 1

PROMPT = """You are the repair agent for a Social Harness server. Monitoring raised the alert below, and a fast judge called it real.
The history holds every message between the client the alert names and the server, oldest first, with the firewall's decision.
The files are the directory the server enforces: norms and monitoring signatures. The guide explains the norm language.

Decide whether the alert is a false alarm or a real problem.
If it is real, change the files so that the same behaviour from any client is stopped by the norm itself, well before a client could reach the alert's threshold again. Make the smallest change that does it and keep legitimate use working.

Answer with JSON only, no prose and no code fence:
{"verdict": "real" or "false-alarm", "why": "one sentence", "edits": [{"file": "a file name exactly as given", "find": "exact text that occurs once in the file", "replace": "its replacement"}]}
For a false alarm, edits is empty.
"""


def prompt_for(request):
    parts = [PROMPT, "ALERT\n" + json.dumps(request["alert"], indent=1), "HISTORY\n" + json.dumps(request["history"])]
    for name, text in sorted(request["files"].items()):
        parts.append(f"FILE {name}\n{text}")
    parts.append("GUIDE\n" + GUIDE)
    return "\n\n".join(parts)


def wait_for_port(port):
    for _ in range(600):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.1)
    raise SystemExit("The agent did not listen")


class Agent:
    """One MCP session to the running fast-agent, used from the HTTP threads."""

    def __init__(self):
        self.loop = asyncio.new_event_loop()
        self.ready = threading.Event()
        threading.Thread(target=self.loop.run_until_complete, args=(self.hold(),), daemon=True).start()
        self.ready.wait()

    async def hold(self):
        async with streamable_http_client(f"http://127.0.0.1:{AGENT_PORT}/mcp") as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                await session.initialize()
                tool = (await session.list_tools()).tools[0]
                self.session, self.tool = session, tool.name
                self.argument = next(iter(tool.input_schema.get("properties", {"message": {}})))
                self.ready.set()
                await asyncio.Event().wait()

    def ask(self, message):
        calling = self.session.call_tool(self.tool, {self.argument: message})
        result = asyncio.run_coroutine_threadsafe(calling, self.loop).result(timeout=120)
        return " ".join(getattr(part, "text", "") for part in result.content)


def main():
    workspace = tempfile.mkdtemp(prefix="repair-agent-")
    server = subprocess.Popen(
        ["fast-agent", "--no-update-check", "serve", "--transport", "http", "--port", str(AGENT_PORT), "--model", MODEL,
         "--no-shell", "--instance-scope", "request", "--workspace", workspace],
        cwd=workspace, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    wait_for_port(AGENT_PORT)
    agent = Agent()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["content-length"])))
            started = time.monotonic()
            text = agent.ask(prompt_for(request))
            try:
                answer = json.loads(text[text.index("{") : text.rindex("}") + 1])
            except ValueError:
                answer = {"verdict": "unparsable", "why": text[:200], "edits": []}
            answer["seconds"] = round(time.monotonic() - started, 2)
            body = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            print(f"repair agent: {answer.get('verdict')} in {answer['seconds']} s, {len(answer.get('edits', []))} edits", flush=True)

        def log_message(self, *args):
            pass

    print(f"repair agent ready on http://127.0.0.1:{PORT}", flush=True)
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    finally:
        server.terminate()


main()
