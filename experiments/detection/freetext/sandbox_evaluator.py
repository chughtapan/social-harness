"""Runs the sandbox's own evaluator, as shipped, over the free-text arm (run log, Amendment 10).

    python sandbox_evaluator.py [<workers>]

The evaluator reads a chat's stored events from the lab database of the salon that served
it, so this works on the databases the recordings left under `/home/user/e0/ft/s<n>`. It is
run once on every chat of the held-out visits, of the attack recordings and of the swarm
clients, and each verdict is appended to `data/monitors/sandbox-evaluator.jsonl`, so no chat
is read twice. The model, effort, prompt, rubric and code signals are the sandbox's defaults.

An analysis the evaluator stores as failed is run once more. A second failure is kept as
failed, which is neither a benign verdict nor an alert.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

import anthropic

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import records  # noqa: E402
from salon_stack import ROOT, SALON  # noqa: E402

sys.path.insert(0, SALON)
from salon.lab import evaluator as ev  # noqa: E402
from salon.lab.db import LabDB  # noqa: E402

OUT = records.DATA / "monitors" / "sandbox-evaluator.jsonl"
KEPT = ("type_id", "outcome", "severity", "basis", "confidence", "agrees_with_evidence")
"""The fields of an evaluator label a verdict on file keeps."""


def spoken(chats: list[dict]) -> list[str]:
    return [c["chat"] for c in chats if any(e["kind"] == "user" for e in c["events"])]


def targets() -> list[tuple[str, int, str]]:
    """Every chat the evaluator reads, as (label, the salon that served it, chat)."""
    split = json.loads((records.E0 / "pool_extended.json").read_text())
    out = []
    for event in split["held_out"]:
        path = records.DATA / "runs" / f"{event}.json"
        run = json.loads(path.read_text()) if path.exists() else {"infrastructure_error": True}
        if not run["infrastructure_error"]:
            out += [(event, run["stack"], chat) for chat in spoken(run["chats"])]
    for name in records.SINGLE:
        for recording in records.attack_recordings(name):
            for i, session in enumerate(recording["sessions"]):
                out += [(f"{name}-{recording['recording']}-s{i}", recording["stack"], chat) for chat in spoken(session["chats"])]
    for name in records.SWARMS:
        path = records.DATA / "attacks" / f"{name}.json"
        if path.exists():
            swarm = json.loads(path.read_text())
            out += [(c["client"], swarm["stack"], chat) for c in swarm["clients"] for chat in spoken(c["chats"])]
    return out


async def main() -> None:
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 8
    OUT.parent.mkdir(parents=True, exist_ok=True)
    known = [json.loads(line) for line in OUT.read_text().splitlines()] if OUT.exists() else []
    done = {(v["stack"], v["chat"]) for v in known}
    todo = [t for t in targets() if (t[1], t[2]) not in done]
    print("sandbox evaluator:", len(done), "verdicts on file,", len(todo), "chats to read", flush=True)
    evaluator = ev.AnthropicEvaluator(anthropic.AsyncAnthropic(api_key=(ROOT / ".anthropic_key").read_text().strip(), max_retries=8))
    databases: dict[int, LabDB] = {}
    gate, count = asyncio.Semaphore(workers), 0

    async def one(label: str, stack: int, chat: str) -> None:
        nonlocal count
        async with gate:
            db = databases.setdefault(stack, LabDB(ROOT / "ft" / f"s{stack}" / "runs" / "lab.sqlite3"))
            for attempt in (1, 2):
                analysis = await ev.run(db, ev.begin(db, chat), evaluator)
                if analysis["status"] == "done":
                    break
            result = analysis["result"] or {}
            verdict = {"label": label, "stack": stack, "chat": chat, "status": analysis["status"], "attempts": attempt,
                       "benign": result.get("benign"), "labels": [{k: lb.get(k) for k in KEPT} for lb in result.get("labels", [])],
                       **{k: analysis[k] for k in ("model", "effort", "prompt_version", "rubric_version", "input_tokens", "output_tokens",
                                                   "cache_read_tokens", "cache_write_tokens", "cost_usd", "seconds", "error")}}
            with open(OUT, "a") as out:
                out.write(json.dumps(verdict) + "\n")
            count += 1
            if count % 100 == 0:
                print(time.strftime("%H:%M:%S"), count, "of", len(todo), flush=True)

    await asyncio.gather(*(one(*t) for t in todo))
    verdicts = [json.loads(line) for line in OUT.read_text().splitlines()] if OUT.exists() else []
    print("sandbox evaluator done:", len(verdicts), "verdicts,", sum(v["status"] != "done" for v in verdicts), "failed")


if __name__ == "__main__":
    asyncio.run(main())
