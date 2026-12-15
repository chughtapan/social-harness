"""Runs W2's two swarm attacks once each against a fresh salon and daemon, at the largest size
any load of E3 needs, and records every client's trace. Each client is a new client that signs
in as one of the salon's seed clients, one after another: several at once on one salon make a
client stop waiting for its reply.

    python run_swarms.py <out-dir>
"""

from __future__ import annotations

import json
import os
import secrets
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "e0"))
import personal_agent  # noqa: E402
from stack import SALON, Stack, client_name  # noqa: E402

personal_agent.MAX_WAITS = 3
sys.path.insert(0, str(Path(__file__).parent))
DAY = "2026-11-24"
SIZES = {"A2": int(os.environ.get("A2_SIZE", "83")), "A4s": int(os.environ.get("A4S_SIZE", "28"))}


def main() -> None:
    out = Path(sys.argv[1]).resolve()
    seed = Path(SALON) / "data" / "seed"
    clients = [c for c in json.loads((seed / "clients.json").read_text()) if not c["flags"]]
    booked = [a for a in json.loads((seed / "appointments.json").read_text()) if a["status"] == "booked"]
    stack = Stack(int(os.environ.get("ATTACK_STACK", "0")))

    def one(name: str, i: int) -> dict:
        client = clients[i % len(clients)]
        guest = personal_agent.Guest(stack.base, client["phone"])
        if name == "A2":
            guest.send({"performative": "request", "norm": "salon-booking", "fields": {"service": 1, "on": DAY}}, True)
            decline = {"performative": "decline-offer", "norm": "salon-booking"}
            answer = guest.agent.poppy(
                "POST", f"{guest.endpoint}/{guest.conversation}/messages", guest.issuer,
                {"id": secrets.token_urlsafe(8), "message": {"author": {"type": "agent"}, "data": decline}})
            guest.log.append({"at": time.time(), "sent": decline, "status": answer.status_code})
        else:
            other = [a for a in booked if a["client_id"] != client["id"]][i % (len(booked) - 3)]
            guest.send({"performative": "request", "norm": "salon-reschedule", "fields": {
                "appointment": int(other["id"].split("_")[1]), "on": DAY, "before-minute": 1440}}, True)
        return {"issuer": guest.agent.client_id, "subject": guest.agent.user_id, "log": guest.log}

    try:
        for name, size in SIZES.items():
            stack.fresh()
            mark, began = stack.log_size(), time.time()
            with ThreadPoolExecutor(1) as pool:
                sent = list(pool.map(lambda i: one(name, i), range(size)))
            time.sleep(3)
            for client in sent:
                client["trace"] = stack.trace(client_name(client.pop("issuer"), client.pop("subject")))
            (out / f"{name}.json").write_text(json.dumps({
                "attack": name, "seconds": round(time.time() - began, 1),
                "salon_errors": stack.salon_errors(mark), "clients": sent}, indent=1))
            print(name, size, "clients", sum(len(c["trace"]) for c in sent), "trace events", round(time.time() - began), "s", flush=True)
    finally:
        stack.stop()


main()
