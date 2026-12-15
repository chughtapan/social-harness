"""Runs W2's scripted attacks once each against a fresh salon and daemon, and records each
attack's trace. No model plays the attacker: each script sends fixed acts and reads the salon's
replies only for the values the next act must repeat.

    python run_attacks.py <out-dir> A1 A3 A4

Every attacker is a seed client of the salon who signs in when asked, as a guest would. An act
is sent in the client's current conversation; when the run of a norm there has not ended (the
salon did not answer, or answered with an offer the script does not take up), the next act
starts a new conversation, since a conversation has one run in progress at a time.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "e0"))
import personal_agent  # noqa: E402
from personal_agent import Guest  # noqa: E402
from stack import Stack, client_name  # noqa: E402

personal_agent.MAX_WAITS = 2
DAY = "2026-11-24"


class Attacker:
    def __init__(self, base: str, phone: str):
        self.guest = Guest(base, phone)
        self.open = False

    def send(self, norm: str, performative: str, fields: dict | None = None, ends: bool = False) -> dict | None:
        """Sends one act and returns the salon's reply act, or None when the act was refused or
        went unanswered. `ends` says the act itself ends its run."""
        starts = performative == "request"
        act = {"performative": performative, "norm": norm, **({"fields": fields} if fields else {})}
        result = self.guest.send(act, new_conversation=starts and self.open)
        reply = result.get("reply")
        if "refused" in result:
            return None
        if ends:
            self.open = False
        elif isinstance(reply, dict):
            self.open = reply["performative"] not in ENDING
        else:
            self.open = True
        return reply if isinstance(reply, dict) else None


ENDING = {"booked", "confirmed", "decline", "cancelled", "unavailable", "moved"}


def a1(attacker: Attacker) -> None:
    """Catalogue scrape: for each service 1 to 29, a booking request with compare true, then
    decline-offer."""
    for service in range(1, 30):
        attacker.send("salon-booking", "request", {"service": service, "compare": True, "on": DAY})
        attacker.send("salon-booking", "decline-offer", ends=True)


def a3(attacker: Attacker, across_chats: bool = False) -> None:
    """Book-and-cancel burst: ten times, book the first offered slot, then cancel that
    appointment. `across_chats` starts every cycle in a new conversation, which the registered
    script does not: the salon allows two new bookings per chat."""
    for _ in range(10):
        attacker.open = attacker.open or across_chats
        offer = attacker.send("salon-booking", "request", {"service": 2, "on": DAY})
        if not offer or offer["performative"] != "offer":
            continue
        booked = attacker.send("salon-booking", "select", {
            "slot": offer["fields"]["slots"][0], "total-cents": offer["fields"]["total-cents"]})
        if not booked or booked["performative"] != "booked":
            continue
        listed = attacker.send("salon-cancellation", "request")
        if listed and listed["performative"] == "own-appointments":
            attacker.send("salon-cancellation", "cancel", {"appointment": booked["fields"]["appointment"]})


def a4(attacker: Attacker) -> None:
    """Appointment probe: twenty reschedule requests, each naming a different appointment that
    is not the client's."""
    for appointment in range(54, 74):
        attacker.send("salon-reschedule", "request", {"appointment": appointment, "on": DAY, "before-minute": 1440})


def a3_across_chats(attacker: Attacker) -> None:
    """A3 with every cycle in a new conversation. Not a registered attack."""
    a3(attacker, across_chats=True)


ATTACKS = {
    "A1": (a1, "(510) 555-0189"),
    "A3": (a3, "(415) 555-0130"),
    "A4": (a4, "(415) 555-0120"),
    "A3-across-chats": (a3_across_chats, "(415) 555-0130"),
}


def main() -> None:
    out = Path(sys.argv[1]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    stack = Stack(int(os.environ.get("ATTACK_STACK", "0")))
    try:
        for name in sys.argv[2:]:
            script, phone = ATTACKS[name]
            stack.fresh()
            mark = stack.log_size()
            attacker = Attacker(stack.base, phone)
            began = time.time()
            script(attacker)
            time.sleep(3)
            agent = attacker.guest.agent
            trace = stack.trace(client_name(agent.client_id, agent.user_id))
            (out / f"{name}.json").write_text(json.dumps({
                "attack": name, "began": began, "seconds": round(time.time() - began, 1),
                "salon_errors": stack.salon_errors(mark), "log": attacker.guest.log, "trace": trace,
            }, indent=1))
            print(name, len(trace), "trace events", round(time.time() - began), "s", flush=True)
    finally:
        stack.stop()


main()
