"""Collects W1: runs events in order, each through one stack with a personal agent, and saves
each run's session (its trace events) with what the agent did.

    python collect.py <events.json> <out-dir> <stacks> <first> <last> [<want>]

Runs events with index first..last-1 that have no saved run yet, and stops starting new ones once
`want` runs have finished without an infrastructure error.
"""

from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, "/home/user/e0/lib")
from stack import SALON, Stack, client_name  # noqa: E402

RUN_TIMEOUT = 900


def one(stack: Stack, event: dict, out: Path) -> dict:
    stack.fresh()
    mark = stack.log_size()
    event_file = out / "events" / f"{event['id']}.json"
    event_file.write_text(json.dumps(event))
    agent_file = out / "agent" / f"{event['id']}.json"
    began = time.time()
    try:
        done = subprocess.run(
            [f"{SALON}/.venv/bin/python", "/home/user/e0/lib/personal_agent.py", stack.base, str(event_file), str(agent_file)],
            capture_output=True, text=True, timeout=RUN_TIMEOUT, cwd=SALON,
        )
        status, stderr = done.returncode, done.stderr[-2000:]
    except subprocess.TimeoutExpired:
        status, stderr = 3, "timed out"
    agent = json.loads(agent_file.read_text()) if agent_file.exists() and status in (0, 3) else {}
    time.sleep(2)
    errors = stack.salon_errors(mark)
    infrastructure = status != 0 or bool(errors)
    trace = []
    if agent.get("client_issuer"):
        trace = stack.trace(client_name(agent["client_issuer"], agent["client_subject"]))
    return {
        "event": event["id"],
        "index": event["index"],
        "stack": stack.index,
        "began": began,
        "seconds": round(time.time() - began, 1),
        "infrastructure_error": infrastructure,
        "why": {"status": status, "stderr": stderr if status not in (0, 3) else "", "agent_error": agent.get("error"), "salon": errors} if infrastructure else None,
        "outcome": agent.get("outcome"),
        "note": agent.get("note"),
        "usage": agent.get("usage"),
        "trace": trace,
    }


def main() -> None:
    events = json.loads(Path(sys.argv[1]).read_text())
    out = Path(sys.argv[2]).resolve()
    stacks, first, last = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
    want = int(sys.argv[6]) if len(sys.argv) > 6 else 10**9
    for sub in ("events", "agent", "runs"):
        (out / sub).mkdir(parents=True, exist_ok=True)
    todo: queue.Queue = queue.Queue()
    good = 0
    for index in range(first, min(last, len(events))):
        saved = out / "runs" / f"{events[index]['id']}.json"
        if saved.exists():
            good += not json.loads(saved.read_text())["infrastructure_error"]
        else:
            todo.put({**events[index], "index": index})
    lock = threading.Lock()
    counts = {"good": good, "bad": 0}

    def work(i: int) -> None:
        stack = Stack(i)
        try:
            while True:
                with lock:
                    if counts["good"] >= want:
                        return
                try:
                    event = todo.get_nowait()
                except queue.Empty:
                    return
                try:
                    run = one(stack, event, out)
                except Exception as e:  # the stack itself failed: an infrastructure error
                    run = {"event": event["id"], "index": event["index"], "stack": i, "infrastructure_error": True,
                           "why": {"runner": repr(e)[:500]}, "trace": []}
                    stack.stop()
                (out / "runs" / f"{event['id']}.json").write_text(json.dumps(run, indent=1))
                with lock:
                    counts["bad" if run["infrastructure_error"] else "good"] += 1
                    print(time.strftime("%H:%M:%S"), event["id"], "s%d" % i, run.get("outcome"), "ERR" if run["infrastructure_error"] else "",
                          len(run["trace"]), "events", run.get("seconds"), "s", counts, flush=True)
        finally:
            stack.stop()

    threads = [threading.Thread(target=work, args=(i,)) for i in range(stacks)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print("done", counts)


main()
