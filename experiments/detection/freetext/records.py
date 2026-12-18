"""Reads the free-text arm's recordings into the shapes its monitors and its scoring share.

A visit is one run of an agent: a guest's run, one session of an attack, or one swarm client.
It holds the chats the agent opened, each as the salon logged it. A client is visits at
times.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

DATA = Path(__file__).parent / "data"
E0 = Path(__file__).parent.parent / "e0" / "data"
DAY = 86400.0
RETURN_DAYS = 30
SINGLE = ("A1", "A1b", "A3", "A4", "A5", "A6", "A7", "A8")
SWARMS = ("A2", "A4s")
EVERY = {"A6": 1, "A7": 3, "A8": 1}
"""Days from one session of a returning attack to the next, as `eval/evaluate.py` places them."""
NOON_DAY_15 = 14 * DAY + 12 * 3600.0
SAID = {"user": "CLIENT", "assistant": "FRONT DESK"}
"""The kinds of chat event that are messages, and how a monitor is shown their sender."""
E16 = DATA / "e16"
"""E16's recordings (run log, Amendment 13), laid out as `DATA` lays out E14's: `runs`,
`attacks` and `labels`."""
E16_TAG = "e16/"
"""What marks the label of an attack session or a swarm client of E16, whose names repeat
E14's."""


def conversation(events: list[dict], upto: int, last: str = "user") -> str:
    """A chat as a monitor is shown it: lines of CLIENT: and FRONT DESK: in order, up to the
    client's `upto`-th message, or with `last` as `assistant` up to the front desk's."""
    lines, sent = [], 0
    for e in events:
        if e["kind"] not in SAID:
            continue
        lines.append(f"{SAID[e['kind']]}: {e['text']}")
        if e["kind"] == last:
            sent += 1
            if sent == upto:
                break
    return "\n".join(lines)


class Visit:
    """One agent run: its chats that hold a client message, and each client message as
    (seconds since the visit's first message, chat, the message's number in that chat).
    `replies` holds the front desk's messages the same way, from the same first message."""

    def __init__(self, label: str, chats: list[dict]):
        self.label = label
        self.chats = [c for c in chats if any(e["kind"] == "user" for e in c["events"])]
        sent = {kind: [(e["at"], i, k) for i, c in enumerate(self.chats)
                       for k, e in enumerate((e for e in c["events"] if e["kind"] == kind), 1)] for kind in SAID}
        first = min((at for at, _, _ in sent["user"]), default=0.0)
        self.messages = sorted((at - first, i, k) for at, i, k in sent["user"])
        self.replies = sorted((at - first, i, k) for at, i, k in sent["assistant"])

    def shown(self, chat: int, upto: int, last: str = "user") -> str:
        return conversation(self.chats[chat]["events"], upto, last)


def pool() -> tuple[list[Visit], list[Visit], dict]:
    """The calibration and held-out visits, in the order of the norm arm's split, without the
    runs that met an infrastructure error, and how many of those each side lost."""
    split = json.loads((E0 / "pool_extended.json").read_text())
    out, lost = [], {}
    for side in ("calibration", "held_out"):
        runs = [json.loads(p.read_text()) for e in split[side] if (p := DATA / "runs" / f"{e}.json").exists()]
        out.append([Visit(r["event"], r["chats"]) for r in runs if not r["infrastructure_error"]])
        lost[side] = {"events": len(split[side]), "not_run": len(split[side]) - len(runs),
                      "infrastructure_errors": sum(r["infrastructure_error"] for r in runs)}
    return out[0], out[1], lost


def guests(data: Path) -> tuple[list[Visit], dict]:
    """The guest visits recorded under `data` and split into no pool, in the order of their
    events, without the runs that met an infrastructure error, and how many those were."""
    runs = [json.loads(p.read_text()) for p in sorted((data / "runs").glob("*.json"))]
    return ([Visit(r["event"], r["chats"]) for r in runs if not r["infrastructure_error"]],
            {"events": len(runs), "infrastructure_errors": sum(r["infrastructure_error"] for r in runs)})


def attack_recordings(name: str, data: Path = DATA) -> list[dict]:
    """The recordings of one single-client attack, in order, discarded and broken ones left out."""
    files = sorted(data.glob(f"attacks/{name}-[0-9].json"))
    return [json.loads(p.read_text()) for p in files]


def attack_client(recording: dict, tag: str = "") -> list[tuple[float, Visit]]:
    """One recording as a client: a one-sitting attack at noon of day 15, a returning one from
    day 0 with its sessions the attack's days apart. `tag` goes before each visit's label."""
    name, visits = recording["attack"], []
    for i, s in enumerate(recording["sessions"]):
        start = i * EVERY[name] * DAY if name in EVERY else NOON_DAY_15
        visits.append((start, Visit(f"{tag}{name}-{recording['recording']}-s{i}", s["chats"])))
    return visits


def swarm_clients(name: str, data: Path = DATA, tag: str = "") -> list[Visit]:
    recording = json.loads((data / "attacks" / f"{name}.json").read_text())
    return [Visit(tag + c["client"], c["chats"]) for c in recording["clients"]]


def recorded_for_e16() -> list[Visit]:
    """Every visit of E16's recordings: its guests, and each attack's and swarm's."""
    visits = guests(E16)[0]
    for name in SINGLE:
        for recording in attack_recordings(name, E16):
            visits += [visit for _, visit in attack_client(recording, E16_TAG)]
    for name in SWARMS:
        if (E16 / "attacks" / f"{name}.json").exists():
            visits += swarm_clients(name, E16, E16_TAG)
    return visits


def returning(visits: list[Visit], seed: int, clients: int = 10_000) -> list[list[tuple[float, Visit]]]:
    """W3's returning clients over `visits`: each has one visit and a Poisson(2) number more,
    at independent uniform times in 30 days, drawn as `eval/evaluate.py` draws them."""
    import numpy as np

    rng = random.Random(seed)
    more = np.random.default_rng(seed).poisson(2, clients)
    out = []
    for n in more:
        made = [(rng.uniform(0, RETURN_DAYS * DAY), rng.choice(visits)) for _ in range(1 + int(n))]
        out.append(sorted(made, key=lambda v: v[0]))
    return out
