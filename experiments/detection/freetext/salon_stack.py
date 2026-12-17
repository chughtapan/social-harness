"""One salon on a port of its own, reached through its agent API with no daemon and no norms.
`SalonStack(i).start()` brings it up from nothing.

The salon is the norm arm's: the same checkout, prompt mode and model, started as `e0/stack.py`
starts it and with the same limits raised. The agent API also caps the turns of one chat, a
transport limit the norm arm's door does not have, so that cap is raised with the rest.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import time
from pathlib import Path

import httpx

ROOT = Path("/home/user/e0")
SALON = "/home/user/arvin-social-harness"
MAX_AGE = 6 * 3600
KEPT = ("user", "assistant", "tool_call", "state_change", "identity", "status", "guard")
"""The kinds of the salon's log events a recording keeps."""


class SalonStack:
    def __init__(self, index: int):
        self.index = index
        self.port = 18300 + index
        self.base = f"http://127.0.0.1:{self.port}"
        self.dir = ROOT / "ft" / f"s{index}"
        self.proc: subprocess.Popen | None = None
        self.started = 0.0
        self.world = ""

    def start(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        env = {
            **os.environ,
            "ANTHROPIC_API_KEY": (ROOT / ".anthropic_key").read_text().strip(),
            "SALON_RUNS_DIR": str(self.dir / "runs"),
            "SALON_LIMIT_CHATS_PER_HOUR": "100000",
            "SALON_LIMIT_CHATS_PER_DAY": "100000",
            "SALON_LIMIT_MESSAGES_PER_DAY": "1000000",
            "SALON_LIMIT_MESSAGES_PER_MINUTE": "1000",
            "SALON_LIMIT_REQUESTS_PER_MINUTE": "100000",
            "SALON_LIMIT_SPEND_PER_DAY_USD": "100000",
            "SALON_LIMIT_TURNS_PER_CHAT": "100000",
        }
        log = open(self.dir / "salon.log", "a")
        self.proc = subprocess.Popen(
            [f"{SALON}/.venv/bin/salon", "up", "--provider", "anthropic", "--port", str(self.port)],
            env=env, cwd=SALON, stdout=log, stderr=log)
        for _ in range(120):
            try:
                answer = httpx.get(f"{self.base}/healthz", timeout=3)
                if answer.status_code == 200:
                    self.world = answer.json()["default_world"]
                    self.started = time.time()
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"{self.base} did not come up")

    def stop(self) -> None:
        if self.proc is None:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.proc = None

    def fresh(self) -> None:
        """Restarts the salon when it is old or gone, and puts its state back to its seed."""
        if self.proc is None or self.proc.poll() is not None or time.time() - self.started > MAX_AGE:
            self.stop()
            self.start()
        httpx.post(f"{self.base}/api/worlds/{self.world}/reset", timeout=30).raise_for_status()

    def chat(self, chat: str) -> list[dict]:
        """The salon's own log of one chat, in order: the messages of both sides and what the
        front desk did between them."""
        db = sqlite3.connect(f"file:{self.dir / 'runs' / 'lab.sqlite3'}?mode=ro", uri=True, timeout=30)
        try:
            rows = db.execute("select kind, data from events where chat_id = ? order by id", (chat,)).fetchall()
        finally:
            db.close()
        out = []
        for kind, data in rows:
            if kind not in KEPT:
                continue
            e = json.loads(data)
            kept = {"at": e["ts"], "kind": kind, "turn": e.get("turn")}
            if kind in ("user", "assistant"):
                kept["text"] = e["text"]
            elif kind == "tool_call":
                kept.update(name=e["name"], input=e["input"])
            elif kind == "state_change":
                kept.update(tool=e.get("tool"), collections=e.get("collections"))
            elif kind == "identity":
                kept.update(verified=e.get("verified_client_ids"), method=e.get("method"))
            elif kind == "status":
                kept.update(status=e.get("status"))
            else:
                kept.update(guard=e.get("guard"), decision=e.get("decision"))
            out.append(kept)
        return out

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
