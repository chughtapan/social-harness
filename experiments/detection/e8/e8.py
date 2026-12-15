"""E8: reputation as a continuous factor on the alert levels. The returning-clients trace is
scored twice, with every walk held at 0 and with reputation, and A1b, A6 and A7 are each
replayed as a new client. Seed 8, the experiment's number.

Readings fixed before the run: those of E7, and

- a signal's level at a share is the registered calibration of that signal at that share: for
  S3 the smallest count that at most share / A of the simulated clients reach, for S4 the
  smallest score that at most the share of calibration sessions exceed, for S2 the smallest
  number of sessions in 7 days that at most the share of the simulated clients reach.
"""

import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, GAP, HOUR, RETURN_DAYS, WEEK, Calibration, novelty, pools, token  # noqa: E402

SEED = 8
NOON_DAY_15 = 14 * DAY + 12 * HOUR
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
ENDING = set(json.loads((Path(__file__).parent / "ending_acts.json").read_text()))
SPAMMER_RATE = 0.8
LOW_AT, HIGH_AT = math.log(0.99 / 0.05), math.log(0.01 / 0.95)
NEUTRAL = 0.05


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

    def level(self) -> float:
        return 0.0 if self.fixed else round(self.walk, 6)


def watch(trace: list[tuple], levels, known: set, rate: float, fixed: bool) -> dict:
    """The first alert of each signal on one client's events, in time order."""
    first = {"S2": None, "S3": None, "S4": None}
    reputation = Reputation(rate, fixed)
    sessions: list[dict] = []
    recent: list[tuple[float, str]] = []

    def close(session: dict) -> None:
        if first["S4"] is None and novelty(session["tokens"], known) > levels(reputation.level())["S4"]:
            first["S4"] = session["last"]

    for at, tok, instance, ends, sender in trace:
        if tok is None:
            continue
        if sessions and at - sessions[-1]["last"] > GAP:
            close(sessions[-1])
        conversation = instance[0] if instance else None
        reputation.see(at, instance, ends, sender, conversation)
        now = levels(reputation.level())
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
    made: dict = {}

    def levels(walk: float) -> dict:
        if walk not in made:
            factor = math.exp(walk)
            made[walk] = {"S2": calibration.s2_level(min(1.0, calibration.s2_share * factor)),
                          "S3": calibration.s3_levels(min(1.0, NEUTRAL * factor)),
                          "S4": calibration.s4_level(min(1.0, NEUTRAL * factor))}
        return made[walk]
    held_out = raw(pool["held_out"])

    rng = random.Random(SEED)
    visits = np.random.default_rng(SEED).poisson(2, 10_000)
    counts = {mode: {"all": 0, "regular": 0} for mode in ("fixed", "reputation")}
    regulars, final_walks = 0, []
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
                final_walks.append(seen["walk"])

    result = {
        "seed": SEED, "left_open_rate": rate, "calibration_instances": {"left_open": left, "ended": ended},
        "steps": {"left_open": math.log(SPAMMER_RATE / rate), "ended": math.log((1 - SPAMMER_RATE) / (1 - rate))},
        "thresholds": {"low": LOW_AT, "high": HIGH_AT},
        "s2_neutral_share": calibration.s2_share,
        "levels_at": {str(w): levels(w) for w in (HIGH_AT, 0.0, LOW_AT)},
        "returning_clients": {"clients": len(visits), "with_4_or_more_sessions": int(regulars),
                              "alerted": counts, "walk_at_end": {"below_0": sum(w < 0 for w in final_walks), "at_0": sum(w == 0 for w in final_walks), "above_0": sum(w > 0 for w in final_walks)}},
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
                                 "requests_sent_when_alerted": sent[mode], "walk_at_end": seen["walk"]}
    late = {}
    for name, every, limit in (("A6", 1, 5), ("A7", 3, 6)):
        seen = watch(sessions_of(name, every), levels, calibration.known, rate, False)
        alerts = {s: t for s, t in seen["first"].items() if t is not None}
        late[name] = bool(alerts) and min(alerts.values()) < limit * every * DAY
        result[name] = {"first_alert_session": {s: int(t // (every * DAY)) + 1 for s, t in alerts.items()},
                        "walk_at_end": seen["walk"]}

    marks = {
        "1 A1b alerted after fewer than 4 requests": sent["reputation"] is not None and sent["reputation"] < 4,
        "2 fewer regular clients alerted with reputation": counts["reputation"]["regular"] < counts["fixed"]["regular"],
        "3 no more clients alerted with reputation": counts["reputation"]["all"] <= counts["fixed"]["all"],
    }
    result["marks"], result["pass"] = marks, all(marks.values())
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1, default=int))
    print(json.dumps({k: v for k, v in result.items() if k not in ("levels_at",)}, indent=1, default=int))
    print("E8", "PASS" if result["pass"] else "FAIL")


main()
