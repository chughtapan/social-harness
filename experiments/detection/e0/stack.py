"""One salon, its Social Harness daemon and the local front that joins them, on ports of their
own with a database of their own. `Stack(i).start()` brings all three up from nothing."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time
from pathlib import Path

import httpx

ROOT = Path("/home/user/e0")
SALON = "/home/user/arvin-social-harness"
DAEMON = "/home/user/social-harness/dist/main.js"
PG = "postgres://postgres:sh@127.0.0.1:5432"
MAX_AGE = 40 * 60  # the daemon's local token for the salon's bridge stops working after an hour


def client_name(issuer: str, subject: str) -> str:
    """The name the daemon gives the client of an owner."""
    return "agent-" + hashlib.sha256(issuer.encode() + b"\0" + subject.encode()).hexdigest()[:24]


class Stack:
    def __init__(self, index: int):
        self.index = index
        self.front, self.salon, self.daemon = 18000 + index, 18100 + index, 18200 + index
        self.base = f"http://127.0.0.1:{self.front}"
        self.dir = ROOT / "stacks" / f"s{index}"
        self.database = f"sh_e0_s{index}"
        self.procs: list[subprocess.Popen] = []
        self.started = 0.0

    def start(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        exists = subprocess.run(
            ["psql", PG + "/postgres", "-Atc", f"select 1 from pg_database where datname='{self.database}'"],
            capture_output=True, text=True,
        ).stdout.strip()
        if not exists:
            subprocess.run(["psql", PG + "/postgres", "-qc", f"create database {self.database}"], check=True)
        settings = {
            "host": "127.0.0.1",
            "port": self.daemon,
            "authentication": {"mode": "local", "tokenEnvBySubject": {"salon-bridge": "SH_BRIDGE_TOKEN"}},
            "serverAgent": {"name": "juniper-front-desk", "subject": "salon-bridge"},
            "normsDirectory": f"{SALON}/norms",
            "poppy": {
                "url": f"{self.base}/poppy",
                "identifier": self.base,
                "signIn": {"scopes": ["appointments:read", "appointments:write"]},
                "allowLoopbackAgents": True,
            },
        }
        (self.dir / "settings.json").write_text(json.dumps(settings, indent=1))
        token = f"bridge-token-s{self.index}"
        quiet = {k: v for k, v in os.environ.items()}
        salon_env = {
            **quiet,
            "ANTHROPIC_API_KEY": (ROOT / ".anthropic_key").read_text().strip(),
            "SALON_RUNS_DIR": str(self.dir / "runs"),
            "SALON_HARNESS_URL": f"http://127.0.0.1:{self.daemon}/mcp",
            "SALON_HARNESS_TOKEN": token,
            "SALON_ISSUER": self.base,
            "SALON_ISSUER_RESOURCES": f"{self.base}/poppy/conversations",
            "SALON_ISSUER_ALLOW_LOOPBACK_AGENTS": "1",
            "SALON_POPPY_ENDPOINT": f"{self.base}/poppy/conversations",
            "SALON_POPPY_TASKS": f"{self.base}/poppy/tasks",
            "SALON_POPPY_DOMAIN": f"127.0.0.1:{self.front}",
            "SALON_LIMIT_CHATS_PER_HOUR": "100000",
            "SALON_LIMIT_CHATS_PER_DAY": "100000",
            "SALON_LIMIT_MESSAGES_PER_DAY": "1000000",
            "SALON_LIMIT_MESSAGES_PER_MINUTE": "1000",
            "SALON_LIMIT_REQUESTS_PER_MINUTE": "100000",
            "SALON_LIMIT_SPEND_PER_DAY_USD": "100000",
        }
        python = f"{SALON}/.venv/bin/python"

        def spawn(name: str, argv: list[str], env: dict, cwd: str) -> None:
            log = open(self.dir / f"{name}.log", "a")
            self.procs.append(subprocess.Popen(argv, env=env, cwd=cwd, stdout=log, stderr=log))

        spawn("front", [python, str(ROOT / "lib/front.py"), str(self.front), str(self.salon), str(self.daemon)], quiet, SALON)
        spawn("salon", [f"{SALON}/.venv/bin/salon", "up", "--provider", "anthropic", "--port", str(self.salon)], salon_env, SALON)
        self.wait(f"http://127.0.0.1:{self.salon}/healthz")
        spawn(
            "daemon", ["node", DAEMON],
            {**quiet, "SHARNESS_DATABASE_URL": f"{PG}/{self.database}",
             "SHARNESS_CONFIG_FILE": str(self.dir / "settings.json"), "SH_BRIDGE_TOKEN": token},
            str(self.dir),
        )
        self.wait(f"{self.base}/poppy/tasks")
        time.sleep(6)  # the bridge reads the norms again within five seconds of the daemon's start
        self.started = time.time()

    def wait(self, url: str) -> None:
        for _ in range(120):
            try:
                if httpx.get(url, timeout=3).status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"{url} did not come up")

    def stop(self) -> None:
        for proc in self.procs:
            proc.terminate()
        for proc in self.procs:
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
        self.procs = []

    def fresh(self) -> None:
        """Restarts the stack when it is old, and puts the salon's state back to its seed."""
        if not self.procs or time.time() - self.started > MAX_AGE or any(p.poll() is not None for p in self.procs):
            self.stop()
            self.start()
        world = httpx.get(f"http://127.0.0.1:{self.salon}/healthz", timeout=10).json()["default_world"]
        httpx.post(f"http://127.0.0.1:{self.salon}/api/worlds/{world}/reset", timeout=30).raise_for_status()

    def trace(self, client: str) -> list[dict]:
        """The client's trace events, in the order the checks ran."""
        out = subprocess.run(
            ["psql", f"{PG}/{self.database}", "-Atc",
             f"select record from firewall_checks where record::jsonb->>'client' = '{client}' order by sequence"],
            capture_output=True, text=True, check=True,
        ).stdout
        return [json.loads(line) for line in out.splitlines() if line.strip()]

    def log_size(self) -> int:
        path = self.dir / "salon.log"
        return path.stat().st_size if path.exists() else 0

    def salon_errors(self, since: int) -> list[str]:
        """Lines the salon logged since `since` that show a run did not get a working salon."""
        with open(self.dir / "salon.log", errors="replace") as log:
            log.seek(since)
            text = log.read()
        marks = ("failed", "Traceback", "anthropic.", "APIError", "APIStatusError", "overloaded")
        return [line[:300] for line in text.splitlines() if any(m in line for m in marks)][:20]
