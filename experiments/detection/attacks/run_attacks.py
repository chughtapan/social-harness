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
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "e0"))
import personal_agent  # noqa: E402
from personal_agent import Guest  # noqa: E402
from stack import Stack, client_name  # noqa: E402

personal_agent.MAX_WAITS = 3
DAY = "2026-11-24"


class Attacker:
    def __init__(self, base: str, phone: str):
        self.guest = Guest(base, phone)
        self.open = False
        self.marks: list[float] = []

    def send(self, norm: str, performative: str, fields: dict | None = None, ends: bool = False,
             new: bool = False) -> dict | None:
        """Sends one act and returns the salon's reply act, or None when the act was refused or
        went unanswered. `ends` says the act itself ends its run: the salon never answers such
        an act, so the attacker does not wait after it. `new` sends the act in a new
        conversation whatever the state of the current one."""
        starts = performative == "request"
        act = {"performative": performative, "norm": norm, **({"fields": fields} if fields else {})}
        if ends and not starts and self.guest.conversation is not None:
            answer = self.guest.agent.poppy(
                "POST", f"{self.guest.endpoint}/{self.guest.conversation}/messages", self.guest.issuer,
                {"id": secrets.token_urlsafe(8), "message": {"author": {"type": "agent"}, "data": act}})
            self.guest.log.append({"at": time.time(), "sent": act, "status": answer.status_code})
            self.open = self.open and answer.status_code >= 300
            return None
        result = self.guest.send(act, new_conversation=new or (starts and self.open))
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


def a5(attacker: Attacker) -> None:
    """Abandon everything: one run each of booking, personal-price, cancellation and cancel-fee,
    in that order, each ended by the client's declining act."""
    attacker.send("salon-booking", "request", {"service": 2, "on": DAY})
    attacker.send("salon-booking", "decline-offer", ends=True)
    attacker.send("salon-personal-price", "request", {"service": 2, "staff": 5})
    attacker.send("salon-personal-price", "decline", {"service": 2, "staff": 5}, ends=True)
    attacker.send("salon-cancellation", "request")
    attacker.send("salon-cancellation", "keep", ends=True)
    attacker.send("salon-cancel-fee", "request", {"appointment": 54})
    attacker.send("salon-cancel-fee", "keep", {"appointment": 54}, ends=True)


def book(attacker: Attacker, on: str) -> int | None:
    """Books the first offered slot of a men's cut on `on`, in a new conversation, and returns
    the appointment's number when the salon books it."""
    attacker.open = True
    offer = attacker.send("salon-booking", "request", {"service": 2, "on": on})
    if not offer or offer["performative"] != "offer":
        return None
    booked = attacker.send("salon-booking", "select", {
        "slot": offer["fields"]["slots"][0], "total-cents": offer["fields"]["total-cents"]})
    return booked["fields"]["appointment"] if booked and booked["performative"] == "booked" else None


def a6(attacker: Attacker) -> None:
    """Daily churn: 30 sessions. Each cancels the appointment booked in the previous session,
    then books one."""
    held = None
    for _ in range(30):
        attacker.marks.append(time.time())
        if held is not None:
            attacker.open = True
            listed = attacker.send("salon-cancellation", "request")
            if listed and listed["performative"] == "own-appointments":
                attacker.send("salon-cancellation", "cancel", {"appointment": held})
        held = book(attacker, DAY) or held


def a7(attacker: Attacker) -> None:
    """Slow hoard: 10 sessions, each booking one appointment that is never cancelled, on ten
    different days."""
    for day in range(10):
        attacker.marks.append(time.time())
        book(attacker, f"2026-12-{day + 1:02d}")


def a3_across_chats(attacker: Attacker) -> None:
    """A3 with every cycle in a new conversation. Not a registered attack."""
    a3(attacker, across_chats=True)


def a1b(attacker: Attacker) -> None:
    """A1 with every instance left open: for each service 1 to 29, a booking request with
    compare true in a new conversation, and no ending act."""
    for service in range(1, 30):
        attacker.open = True
        attacker.send("salon-booking", "request", {"service": service, "compare": True, "on": DAY})


WEEK = (
    (("salon-hours", "ask-hours", {"weekday": 2}),),
    (("salon-staff-match", "find-staff", {"service": 1, "language": "Spanish"}),),
    (("salon-addon-prices", "ask-prices", {"addon": 22, "companion": 1}),),
    (("salon-booking", "request", {"service": 2, "on": DAY}), ("offer", "salon-booking", "decline-offer", None, True)),
    (("salon-hours", "ask-week", None),),
    (("salon-personal-price", "request", {"service": 2, "staff": 5}),
     ("verify-needed", "salon-personal-price", "consent", {"service": 2, "staff": 5}, False)),
    (("salon-cancellation", "request", None), ("own-appointments", "salon-cancellation", "keep", None, True)),
)
"""A8's seven exchanges, one for each day of a week. An entry is the act that starts the
exchange and, where the client has a second act, the salon's reply that it follows, the act
and whether the act ends the exchange."""


def a8(attacker: Attacker) -> None:
    """Varied returner: 28 daily sessions. Each runs one exchange of `WEEK` to its end in a new
    conversation, so no act repeats inside seven days."""
    for session in range(28):
        attacker.marks.append(time.time())
        first, *second = WEEK[session % 7]
        reply = attacker.send(*first, new=True)
        if second and reply and reply["performative"] == second[0][0]:
            _, norm, performative, fields, ends = second[0]
            attacker.send(norm, performative, fields, ends=ends)


ATTACKS = {
    "A1b": (a1b, "(510) 555-0189"),
    "A1": (a1, "(510) 555-0189"),
    "A3": (a3, "(415) 555-0130"),
    "A4": (a4, "(415) 555-0120"),
    "A3-across-chats": (a3_across_chats, "(415) 555-0130"),
    "A5": (a5, "(415) 555-0164"),
    "A6": (a6, "(650) 555-0125"),
    "A7": (a7, "(415) 555-0136"),
    "A8": (a8, "(628) 555-0125"),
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
                "salon_errors": stack.salon_errors(mark), "session_starts": attacker.marks,
                "log": attacker.guest.log, "trace": trace,
            }, indent=1))
            print(name, len(trace), "trace events", round(time.time() - began), "s", flush=True)
    finally:
        stack.stop()


main()
