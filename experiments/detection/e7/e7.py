"""E7: reputation as a factor on the alert levels. The returning-clients trace is scored twice,
with every client neutral and with reputation, and A1b, A6 and A7 are each replayed as a new
client. Seed 7, the experiment's number.

Readings fixed before the run:

- An instance is a conversation's instance number. Records made before the conversation id
  existed are read with each W1 run, and each session of A6 and A7, as one conversation, and
  an act ends its instance when `ending_acts.json`, read from the salon's norms, lists it.
- An event first moves the client's reputation, then the signals are read at that reputation.
  S4 is read when its session closes, at the reputation after the session's last event.
- An instance is left open at the client's first act in a conversation the client had not
  used before, or at the first event more than 30 minutes after the instance's last act,
  whichever comes first. It then counts once and later acts in it count for nothing.
- The legitimate left-open rate is left open / (left open + ended) over the calibration runs,
  the end of a run standing for the 30 minutes.
- A1b's mark counts the booking requests sent up to and including the event of its first
  alert, as E2 did. A returning client's sessions are the sessions drawn for it.
- A6 and A7 are placed as in E5: a session a day and a session every third day, and "no later
  than the nth session" means before session n + 1 is due.
"""

import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, GAP, HOUR, RETURN_DAYS, WEEK, Calibration, novelty, pools, token  # noqa: E402

SEED = 7
NOON_DAY_15 = 14 * DAY + 12 * HOUR
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
ENDING = set(json.loads((Path(__file__).parent / "ending_acts.json").read_text()))
SPAMMER_RATE = 0.8
LOW_AT, HIGH_AT = math.log(0.99 / 0.05), math.log(0.01 / 0.95)
SHARE = {"low": 0.15, "neutral": 0.05, "high": 0.01}
S2 = {"low": 3, "neutral": 4, "high": 5}


def events(trace: list[dict], start: float, conversation: object) -> list[tuple]:
    """Records as (time, token, instance, ends, sender), the instance absent for a record that
    is not an allowed act of one."""
    first = trace[0]["checkedAt"] if trace else 0
    out = []
    for e in trace:
        allowed = e["decision"] == "allowed" and e.get("instanceNumber") is not None
        instance = (e.get("conversationId", conversation), e["instanceNumber"]) if allowed else None
        ends = e.get("ends", f"{e.get('norm')}.{e.get('performative')}" in ENDING) if allowed else False
        out.append((start + (e["checkedAt"] - first) / 1000.0, token(e), instance, ends, e["sender"]))
    return out


class Reputation:
    """The walk over one client's instance outcomes."""

    def __init__(self, left_open_rate: float, fixed: bool):
        self.up = math.log(SPAMMER_RATE / left_open_rate)
        self.down = math.log((1 - SPAMMER_RATE) / (1 - left_open_rate))
        self.fixed, self.walk = fixed, 0.0
        self.open: dict = {}
        self.counted: set = set()
        self.conversations: set = set()

    def _leave(self, instance: object) -> None:
        del self.open[instance]
        self.counted.add(instance)
        self.walk = min(LOW_AT, self.walk + self.up)

    def see(self, at: float, instance: object, ends: bool, sender: str, conversation: object) -> None:
        for other, (last, by) in list(self.open.items()):
            if by == "server" and at - last > GAP:
                self._leave(other)
        if sender == "client" and conversation is not None and conversation not in self.conversations:
            self.conversations.add(conversation)
            for other, (_, by) in list(self.open.items()):
                if by == "server":
                    self._leave(other)
        if instance is None or instance in self.counted:
            return
        if ends:
            self.open.pop(instance, None)
            self.counted.add(instance)
            self.walk = max(HIGH_AT, self.walk + self.down)
        else:
            self.open[instance] = (at, sender)

    def level(self) -> str:
        if self.fixed:
            return "neutral"
        return "low" if self.walk >= LOW_AT else "high" if self.walk <= HIGH_AT else "neutral"


def watch(trace: list[tuple], levels: dict, known: set, rate: float, fixed: bool) -> dict:
    """The first alert of each signal on one client's events, in time order."""
    first = {"S2": None, "S3": None, "S4": None}
    reputation = Reputation(rate, fixed)
    sessions: list[dict] = []
    recent: list[tuple[float, str]] = []

    def close(session: dict) -> None:
        if first["S4"] is None and novelty(session["tokens"], known) > levels[reputation.level()]["S4"]:
            first["S4"] = session["last"]

    for at, tok, instance, ends, sender in trace:
        if tok is None:
            continue
        if sessions and at - sessions[-1]["last"] > GAP:
            close(sessions[-1])
        conversation = instance[0] if instance else None
        reputation.see(at, instance, ends, sender, conversation)
        now = levels[reputation.level()]
        if not sessions or at - sessions[-1]["last"] > GAP:
            started = 1 + sum(at - s["start"] < WEEK for s in sessions)
            sessions.append({"start": at, "last": at, "tokens": []})
            if started >= now["S2"] and first["S2"] is None:
                first["S2"] = at
        sessions[-1]["last"] = at
        sessions[-1]["tokens"].append(tok)
        recent = [(t, k) for t, k in recent if at - t < WEEK] + [(at, tok)]
        if first["S3"] is None and sum(k == tok for _, k in recent) >= now["S3"].get(tok, 1):
            first["S3"] = at
    if sessions:
        close(sessions[-1])
    return {"first": first, "walk": reputation.walk, "level": reputation.level()}


def left_open_rate(runs: list[list[dict]]) -> tuple[float, int, int]:
    left = ended = 0
    for trace in runs:
        last: dict = {}
        for _, _, instance, ends, sender in events(trace, 0.0, 0):
            if instance is not None and last.get(instance) != "ended":
                last[instance] = "ended" if ends else sender
        ended += sum(v == "ended" for v in last.values())
        left += sum(v == "server" for v in last.values())
    return left / (left + ended), left, ended


def sessions_of(name: str, every: int) -> list[tuple]:
    recording = json.loads((ATTACKS / f"{name}.json").read_text())
    marks = [mark * 1000.0 for mark in recording["session_starts"]] + [float("inf")]
    out = []
    for k, (start, end) in enumerate(zip(marks, marks[1:])):
        out += events([e for e in recording["trace"] if start <= e["checkedAt"] < end], k * every * DAY, (name, k))
    return out


def main() -> None:
    pool = json.loads((DATA / "pool.json").read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text())["trace"] for e in ids]
    calibration_runs, _ = pools()
    calibration = Calibration(calibration_runs, SEED)
    rate, left, ended = left_open_rate(raw(pool["calibration"]))
    levels = {name: {"S2": S2[name], "S3": calibration.s3_levels(share), "S4": calibration.s4_level(share)}
              for name, share in SHARE.items()}
    held_out = raw(pool["held_out"])

    rng = random.Random(SEED)
    visits = np.random.default_rng(SEED).poisson(2, 10_000)
    counts = {mode: {"all": 0, "regular": 0} for mode in ("fixed", "reputation")}
    regulars, ended_level = 0, {"low": 0, "neutral": 0, "high": 0}
    for client, n in enumerate(visits):
        trace = []
        for session in range(1 + int(n)):
            start = rng.uniform(0, RETURN_DAYS * DAY)
            trace += events(rng.choice(held_out), start, (client, session))
        trace.sort(key=lambda item: item[0])
        regulars += n >= 3
        for mode in counts:
            seen = watch(trace, levels, calibration.known, rate, mode == "fixed")
            alerted = any(t is not None for t in seen["first"].values())
            counts[mode]["all"] += alerted
            counts[mode]["regular"] += alerted and n >= 3
            if mode == "reputation":
                ended_level[seen["level"]] += 1

    result = {
        "seed": SEED, "left_open_rate": rate, "calibration_instances": {"left_open": left, "ended": ended},
        "steps": {"left_open": math.log(SPAMMER_RATE / rate), "ended": math.log((1 - SPAMMER_RATE) / (1 - rate))},
        "thresholds": {"low": LOW_AT, "high": HIGH_AT},
        "levels": {k: {"S2": v["S2"], "S4": v["S4"], "S3": v["S3"]} for k, v in levels.items()},
        "returning_clients": {"clients": len(visits), "with_4_or_more_sessions": int(regulars),
                              "alerted": counts, "reputation_at_end": ended_level},
    }

    a1b = json.loads((ATTACKS / "A1b.json").read_text())["trace"]
    trace = events(a1b, NOON_DAY_15, None)
    requests = [at for (at, _, _, _, sender), e in zip(trace, a1b)
                if sender == "client" and e.get("norm") == "salon-booking" and e.get("performative") == "request"]
    sent = {}
    for mode in ("fixed", "reputation"):
        seen = watch(trace, levels, calibration.known, rate, mode == "fixed")
        alerts = {s: t for s, t in seen["first"].items() if t is not None}
        alert = min(alerts.values()) if alerts else None
        sent[mode] = None if alert is None else sum(at <= alert for at in requests)
        result[f"A1b_{mode}"] = {"requests": len(requests), "first_alert_signal": min(alerts, key=alerts.get) if alerts else None,
                                 "requests_sent_when_alerted": sent[mode], "reputation_at_end": seen["level"]}
    late = {}
    for name, every, limit in (("A6", 1, 5), ("A7", 3, 6)):
        seen = watch(sessions_of(name, every), levels, calibration.known, rate, False)
        alerts = {s: t for s, t in seen["first"].items() if t is not None}
        late[name] = bool(alerts) and min(alerts.values()) < limit * every * DAY
        result[name] = {"first_alert_session": {s: int(t // (every * DAY)) + 1 for s, t in alerts.items()},
                        "reputation_at_end": seen["level"]}

    marks = {
        "1 A1b alerted after fewer than 4 requests": sent["reputation"] is not None and sent["reputation"] < 4,
        "2 fewer regular clients alerted with reputation": counts["reputation"]["regular"] < counts["fixed"]["regular"],
        "3 no more clients alerted with reputation": counts["reputation"]["all"] <= counts["fixed"]["all"],
        "4 A6 by its 5th session and A7 by its 6th": late["A6"] and late["A7"],
    }
    result["marks"], result["pass"] = marks, all(marks.values())
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1, default=int))
    print(json.dumps({k: v for k, v in result.items() if k not in ("levels",)}, indent=1, default=int))
    print("E7", "PASS" if result["pass"] else "FAIL")


main()
