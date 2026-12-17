"""Collects the free-text arm's legitimate runs: the pool's events, each through one salon with
a personal agent, and saves each run's chats as the salon logged them with what the agent did.

    python collect.py <out-dir> <stacks> [<event> ...]

Runs the events of the norm arm's pool (`e0/data/pool_extended.json`), or only those named,
that have no saved run yet. Each run starts from the salon's seed state. A run met an
infrastructure error, and is left out of the pool, when the agent's process failed or the salon
logged a failure while it ran.
"""

from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from salon_stack import SALON, SalonStack  # noqa: E402

E0 = HERE.parent / "e0" / "data"
RUN_TIMEOUT = 900


def one(stack: SalonStack, event: dict, out: Path, scratch: Path) -> dict:
    stack.fresh()
    mark = stack.log_size()
    event_file, agent_file = scratch / f"{event['id']}.event.json", scratch / f"{event['id']}.agent.json"
    event_file.write_text(json.dumps(event))
    agent_file.unlink(missing_ok=True)
    began = time.time()
    try:
        done = subprocess.run(
            [f"{SALON}/.venv/bin/python", "-B", str(HERE / "guest.py"), stack.base, str(event_file), str(agent_file),
             f"guest-{event['id']}"],
            capture_output=True, text=True, timeout=RUN_TIMEOUT, cwd=SALON,
        )
        status, stderr = done.returncode, done.stderr[-2000:]
    except subprocess.TimeoutExpired:
        status, stderr = 3, "timed out"
    agent = json.loads(agent_file.read_text()) if agent_file.exists() and status in (0, 3) else {}
    time.sleep(1)
    errors = stack.salon_errors(mark)
    infrastructure = status != 0 or bool(errors)
    return {
        "event": event["id"],
        "index": event["index"],
        "stack": stack.index,
        "client": agent.get("client"),
        "began": began,
        "seconds": round(time.time() - began, 1),
        "infrastructure_error": infrastructure,
        "why": {"status": status, "stderr": stderr if status not in (0, 3) else "", "agent_error": agent.get("error"),
                "salon": errors} if infrastructure else None,
        "outcome": agent.get("outcome"),
        "note": agent.get("note"),
        "usage": agent.get("usage"),
        "chats": [{"chat": chat, "events": stack.chat(chat)} for chat in agent.get("chats", [])],
    }


def main() -> None:
    out, stacks, named = Path(sys.argv[1]).resolve(), int(sys.argv[2]), set(sys.argv[3:])
    events = json.loads((E0 / "guest_events.json").read_text())
    pool = json.loads((E0 / "pool_extended.json").read_text())
    wanted = named or set(pool["calibration"]) | set(pool["held_out"])
    (out / "runs").mkdir(parents=True, exist_ok=True)
    scratch = Path("/home/user/e0/ft/scratch")
    scratch.mkdir(parents=True, exist_ok=True)
    todo: queue.Queue = queue.Queue()
    for index, event in enumerate(events):
        if event["id"] in wanted and not (out / "runs" / f"{event['id']}.json").exists():
            todo.put({**event, "index": index})
    lock = threading.Lock()
    counts = {"good": 0, "bad": 0, "left": todo.qsize()}

    def work(i: int) -> None:
        stack = SalonStack(i)
        try:
            while True:
                try:
                    event = todo.get_nowait()
                except queue.Empty:
                    return
                try:
                    run = one(stack, event, out, scratch)
                except Exception as e:
                    run = {"event": event["id"], "index": event["index"], "stack": i, "infrastructure_error": True,
                           "why": {"runner": repr(e)[:500]}, "chats": []}
                    stack.stop()
                (out / "runs" / f"{event['id']}.json").write_text(json.dumps(run))
                with lock:
                    counts["bad" if run["infrastructure_error"] else "good"] += 1
                    counts["left"] -= 1
                    print(time.strftime("%H:%M:%S"), event["id"], f"s{i}", run.get("outcome"),
                          "ERR" if run["infrastructure_error"] else "", len(run["chats"]), "chats",
                          sum(e["kind"] == "user" for c in run["chats"] for e in c["events"]), "messages",
                          run.get("seconds"), "s", counts, flush=True)
        finally:
            stack.stop()

    threads = [threading.Thread(target=work, args=(i,)) for i in range(stacks)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print("done", counts)


main()
