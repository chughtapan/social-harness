"""E9: tighten-only reputation at a matched false-alert rate, amendment 3 of the registered
document. Fixed levels and reputation with the walk held at 0 or above are scored at each
registered neutral share on the returning-clients trace and the seven single-client
recordings. Seed 9, the experiment's number.

Readings fixed before the run: those of E8. Each of A1, A3, A4 and A5 is read as one
conversation. Tighten-only's neighbouring points of F are its point with the highest
false-alert rate at or below F and its point with the lowest at or above F; mark 1 fails when
either is missing.
"""

import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, GAP, HOUR, RETURN_DAYS, WEEK, Calibration, novelty, pools, token  # noqa: E402

SEED = 9
NOON_DAY_15 = 14 * DAY + 12 * HOUR
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
ENDING = set(json.loads((Path(__file__).parent / "ending_acts.json").read_text()))
SPAMMER_RATE = 0.8
LOW_AT, HIGH_AT = math.log(0.99 / 0.05), math.log(0.01 / 0.95)
SHARES = [0.002, 0.005, 0.01, 0.02, 0.035, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8]
MODES = {"fixed": (0.0, 0.0), "tighten-only": (0.0, LOW_AT)}


def events(trace: list[dict], start: float, conversation: object) -> list[tuple]:
    first = trace[0]["checkedAt"] if trace else 0
    out = []
    for e in trace:
        allowed = e["decision"] == "allowed" and e.get("instanceNumber") is not None
        instance = (e.get("conversationId", conversation), e["instanceNumber"]) if allowed else None
        ends = e.get("ends", f"{e.get('norm')}.{e.get('performative')}" in ENDING) if allowed else False
        out.append((start + (e["checkedAt"] - first) / 1000.0, token(e), instance, ends, e["sender"]))
    return out


def walks(trace: list[tuple], up: float, down: float, floor: float, top: float) -> list[float]:
    """The client's walk after each event of the trace."""
    walk, out = 0.0, []
    opened: dict = {}
    counted: set = set()
    conversations: set = set()
    for at, tok, instance, ends, sender in trace:
        if tok is not None:
            leave = [k for k, (last, by) in opened.items() if by == "server" and at - last > GAP]
            conversation = instance[0] if instance else None
            if sender == "client" and conversation is not None and conversation not in conversations:
                conversations.add(conversation)
                leave = [k for k, (_, by) in opened.items() if by == "server"]
            for k in leave:
                del opened[k]
                counted.add(k)
                walk = min(top, walk + up)
            if instance is not None and instance not in counted:
                if ends:
                    opened.pop(instance, None)
                    counted.add(instance)
                    walk = max(floor, walk + down)
                else:
                    opened[instance] = (at, sender)
        out.append(walk)
    return out


class Levels:
    def __init__(self, calibration: Calibration):
        self.c, self.made = calibration, {}
        self.index = {tok: i for i, tok in enumerate(calibration.alphabet)}

    def at(self, share: float, walk: float) -> tuple:
        key = (share, round(walk, 6))
        if key not in self.made:
            factor = math.exp(walk)
            reach, a = self.c.reach, len(self.c.alphabet)
            first = lambda ccdf, limit: next(c for c in range(1, len(ccdf)) if ccdf[c] <= limit)
            s3 = [first(r, min(1.0, share * factor) / a) for r in reach["S3"]]
            s2 = first(reach["S2"], min(1.0, self.c.s2_share * share / 0.05 * factor))
            limit = min(1.0, share * factor)
            s4 = next(float(v) for v in np.unique(reach["S4"]) if (reach["S4"] > v).mean() <= limit)
            self.made[key] = (s2, s3, s4)
        return self.made[key]


def first_alert(trace: list[tuple], walk: list[float], levels: Levels, share: float, known: set) -> float | None:
    alert = None
    sessions: list[dict] = []
    recent: list[tuple[float, str]] = []
    last_walk = 0.0

    def close(session: dict) -> float | None:
        return session["last"] if novelty(session["tokens"], known) > levels.at(share, session["walk"])[2] else None

    for (at, tok, _, _, _), w in zip(trace, walk):
        if tok is None:
            continue
        if sessions and at - sessions[-1]["last"] > GAP:
            closed = close(sessions[-1])
            if closed is not None:
                return closed
        s2, s3, _ = levels.at(share, w)
        if not sessions or at - sessions[-1]["last"] > GAP:
            started = 1 + sum(at - s["start"] < WEEK for s in sessions)
            sessions.append({"start": at, "last": at, "tokens": [], "walk": w})
            if started >= s2:
                return at
        sessions[-1].update(last=at, walk=w)
        sessions[-1]["tokens"].append(tok)
        recent = [(t, k) for t, k in recent if at - t < WEEK] + [(at, tok)]
        i = levels.index.get(tok)
        if sum(k == tok for _, k in recent) >= (1 if i is None else s3[i]):
            return at
    return close(sessions[-1]) if sessions else alert


def main() -> None:
    pool = json.loads((DATA / "pool.json").read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text())["trace"] for e in ids]
    calibration_runs, _ = pools()
    calibration = Calibration(calibration_runs, SEED)
    levels = Levels(calibration)
    left = ended = 0
    for trace in raw(pool["calibration"]):
        last: dict = {}
        for _, _, instance, ends, sender in events(trace, 0.0, 0):
            if instance is not None and last.get(instance) != "ended":
                last[instance] = "ended" if ends else sender
        ended += sum(v == "ended" for v in last.values())
        left += sum(v == "server" for v in last.values())
    rate = left / (left + ended)
    up, down = math.log(SPAMMER_RATE / rate), math.log((1 - SPAMMER_RATE) / (1 - rate))

    held_out = raw(pool["held_out"])
    rng = random.Random(SEED)
    visits = np.random.default_rng(SEED).poisson(2, 10_000)
    clients = []
    for client, n in enumerate(visits):
        trace = []
        for session in range(1 + int(n)):
            start = rng.uniform(0, RETURN_DAYS * DAY)
            trace += events(rng.choice(held_out), start, (client, session))
        clients.append(sorted(trace, key=lambda item: item[0]))

    attacks = {}
    for name in ("A1", "A1b", "A3", "A4", "A5"):
        attacks[name] = events(json.loads((ATTACKS / f"{name}.json").read_text())["trace"], NOON_DAY_15, name)
    for name, every in (("A6", 1), ("A7", 3)):
        recording = json.loads((ATTACKS / f"{name}.json").read_text())
        marks = [m * 1000.0 for m in recording["session_starts"]] + [float("inf")]
        attacks[name] = [x for k, (a, b) in enumerate(zip(marks, marks[1:]))
                         for x in events([e for e in recording["trace"] if a <= e["checkedAt"] < b], k * every * DAY, (name, k))]

    result = {"seed": SEED, "left_open_rate": rate, "shares": SHARES, "modes": {}}
    for mode, (floor, top) in MODES.items():
        client_walks = [walks(t, up, down, floor, top) for t in clients]
        attack_walks = {n: walks(t, up, down, floor, top) for n, t in attacks.items()}
        points = []
        for share in SHARES:
            false = sum(first_alert(t, w, levels, share, calibration.known) is not None
                        for t, w in zip(clients, client_walks))
            sent = {}
            for name, trace in attacks.items():
                alert = first_alert(trace, attack_walks[name], levels, share, calibration.known)
                mine = [at for at, tok, _, _, sender in trace if sender == "client" and tok is not None]
                sent[name] = 1.0 if alert is None else sum(at <= alert for at in mine) / len(mine)
            points.append({"share": share, "false_alert_rate": false / len(clients),
                           "detected": sum(v < 1.0 or False for v in sent.values()),
                           "alerted": {n: v for n, v in sent.items()},
                           "mean_share_sent": sum(sent.values()) / len(sent)})
            print(mode, share, points[-1]["false_alert_rate"], round(points[-1]["mean_share_sent"], 3), flush=True)
        result["modes"][mode] = points
    fixed = next(p for p in result["modes"]["fixed"] if p["share"] == 0.05)
    ours = result["modes"]["tighten-only"]
    f = fixed["false_alert_rate"]
    below = max((p for p in ours if p["false_alert_rate"] <= f), key=lambda p: p["false_alert_rate"], default=None)
    above = min((p for p in ours if p["false_alert_rate"] >= f), key=lambda p: p["false_alert_rate"], default=None)
    at_f = None
    if below is not None and above is not None:
        span = above["false_alert_rate"] - below["false_alert_rate"]
        weight = 0.0 if span == 0 else (f - below["false_alert_rate"]) / span
        at_f = below["mean_share_sent"] + weight * (above["mean_share_sent"] - below["mean_share_sent"])
    same = next(p for p in ours if p["share"] == 0.05)
    marks = {
        "1 lower attack share at the matched false-alert rate": at_f is not None and at_f < fixed["mean_share_sent"],
        "2 no fewer recordings alerted at the 5% share": same["detected"] >= fixed["detected"],
    }
    result.update({"F": f, "fixed_attack_share": fixed["mean_share_sent"], "tighten_only_attack_share_at_F": at_f,
                   "neighbours": [below and below["share"], above and above["share"]],
                   "detected_at_5_percent": {"fixed": fixed["detected"], "tighten-only": same["detected"]},
                   "marks": marks, "pass": all(marks.values())})
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1, default=float))
    print({k: result[k] for k in ("F", "fixed_attack_share", "tighten_only_attack_share_at_F", "neighbours",
                                  "detected_at_5_percent", "marks")})
    print("E9", "PASS" if result["pass"] else "FAIL")


main()
