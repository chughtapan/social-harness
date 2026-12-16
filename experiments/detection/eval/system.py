"""Scores every pair of a server-wide feature and an algorithm against every threat, as
`system.json`. Not registered.

A feature is a stream of events. `messages` holds every client message of one act, `clients`
the first message of one act from each client in an hour, and `sessions` every session start
whatever its acts. A legitimate guest can send one act many times in a session, so `messages`
has a heavier tail than `clients`.

An algorithm reads one stream and the load estimate of E3, an average of hourly session starts
with a 24-hour half-life read two hours back, and alerts at an event.
- `threshold` compares the count over the past hour with the level a compound Poisson count
  reaches with probability `tail`, as S1 does.
- `proportional` compares that count with (1 + alpha) times its expected value at the load.
- `cusum` keeps a sum that rises by one at each event and drains at `DRAIN` times the stream's
  own running rate, the same average as the load estimate taken over the stream, and alerts
  when the sum reaches a depth. The depth is set per act on a legitimate timeline drawn from
  the calibration runs, so that the act raises at most `rate` false alarms a day. A rate
  calibrated from a handful of sessions can be half the true one, and a sum drained by it
  never empties, which the stream's own rate avoids.

False alarms are counted on the held-out timeline with no attack in it, at most one an hour
for each stream. Pairs are compared at one false alarm rate: each runs at the setting that
raises the most false alarms a day without passing a budget. There are two budgets. One is
what `messages` with `threshold` raises at tail 0.001, which is S1 and grows with the load.
The other is one false alarm a week at every load, low enough that an attack of twelve hours
seldom meets a false alarm.

An attack is detected when a pair alerts, from its first message to an hour after its last, at
a moment when the same stream without the attack's events is under its level. An attack's
message that arrives during a false alarm is therefore no detection. Any stream the attack
sends on counts, where E3 read only the swarm's own act.

Threats: the two swarms with their clients starting within one hour, on E3's timeline, and
within twelve hours, each over a range of sizes, and the eight single-client recordings. One
more session can carry a count that is just under its level over it, so a single legitimate
session is scored the same way as the rate chance alone gives. A recording that spreads over
days is scored one sitting at a time, since over weeks that chance adds up to near certainty.

`messages` with `threshold` is S1. It is also scored on the swarms of E3's sizes with one
setting changed: its tail, the half-life of the load estimate, and levels computed from the
held-out sessions."""

import json
import math
import random
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, GAP, HOUR, MINUTE, Calibration, Recorded, panjer_threshold, token  # noqa: E402

ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
POOL = DATA / "pool_extended.json"
SWARM_TOKEN = {"A2": "salon-booking.request", "A4s": "salon-reschedule.request"}
SINGLE = {"A1": None, "A1b": None, "A3": None, "A4": None, "A5": None, "A6": 1, "A7": 3, "A8": 1}
"""Each single-client recording with the days between its sessions, or nothing when it is one sitting."""
FEATURES = ("messages", "clients", "sessions")
ALGORITHMS = ("threshold", "proportional", "cusum")
KNOBS = {
    "threshold": sorted({1e-4, 1e-3, 1e-2, *(float(f"{t:.2g}") for t in np.geomspace(1e-7, 0.3, 79))}),
    "proportional": sorted({round(float(a), 2) for a in np.geomspace(0.1, 3000, 136)}),
    "cusum": sorted({float(f"{r:.2g}") for r in np.geomspace(0.002, 4.0, 45)}),
}
"""The settings tried for each algorithm: `tail`, `alpha`, and false alarms a day for each act."""
DRAIN = 2.0
ANY = "*"
S1 = ("messages", "threshold")
BUDGETS = {"as messages with threshold at tail 0.001": None, "one false alarm a week": 1 / 7}
"""False alarms a day each pair may raise, or nothing for what S1 raises at the load."""
SEED, DAYS, WARM_UP = 3, 500, 7 * DAY
HORIZON = DAYS * DAY
HOURS = int(HORIZON // HOUR) + 1


def once_an_hour(when: np.ndarray) -> np.ndarray:
    kept, i = [], 0
    while i < len(when):
        kept.append(when[i])
        i = int(np.searchsorted(when, when[i] + HOUR, side="right"))
    return np.array(kept)


class Traffic:
    """Events of each stream on one timeline: `messages` and `clients` by act, and `starts`."""

    def __init__(self):
        self.messages: dict = {}
        self.clients: dict = {}
        self.starts: list = []
        self.sorted: dict = {}

    def add(self, start: float, items: list, last: dict | None = None) -> None:
        """Adds one session. `last` carries, for a client that returns, when each act last
        counted it."""
        last = {} if last is None else last
        self.starts.append(start)
        for offset, tok in items:
            at = start + offset
            self.messages.setdefault(tok, []).append(at)
            if at - last.get(tok, -math.inf) >= HOUR:
                last[tok] = at
                self.clients.setdefault(tok, []).append(at)

    def stream(self, feature: str, tok: str) -> np.ndarray:
        if (feature, tok) not in self.sorted:
            events = self.starts if feature == "sessions" else getattr(self, feature).get(tok, [])
            self.sorted[(feature, tok)] = np.sort(np.array(events, dtype=float))
        return self.sorted[(feature, tok)]


def legitimate(runs: list, rate: float, rng: random.Random, tokens: set) -> Traffic:
    """Sessions that arrive as E3's do, each a run drawn from `runs`."""
    traffic, at = Traffic(), 0.0
    while True:
        at += rng.expovariate(rate / HOUR)
        if at >= HORIZON:
            return traffic
        run = rng.choice(runs)
        if run.items:
            traffic.add(at, [(offset, tok) for offset, tok, mine in run.items if mine and tok in tokens])


class Load:
    """E3's load estimate over a timeline's session starts."""

    def __init__(self, starts: np.ndarray, half_life: float = 24.0):
        hourly = np.bincount((starts // HOUR).astype(int), minlength=HOURS)[:HOURS]
        decay = 2 ** (-1 / half_life)
        average = np.zeros(HOURS + 1)
        for h in range(HOURS):
            average[h + 1] = average[h] * decay + (1 - decay) * hourly[h]
        self.by_hour = average[np.clip(np.arange(HOURS + 1) - 2, 0, HOURS)]
        self.summed = np.concatenate([[0.0], np.cumsum(self.by_hour)])

    def at(self, when: np.ndarray) -> np.ndarray:
        return self.by_hour[np.clip((when // HOUR).astype(int), 0, HOURS)]

    def between(self, when: np.ndarray) -> np.ndarray:
        """Expected session starts between each event and the one before it."""
        total = np.interp(when / HOUR, np.arange(HOURS + 2), self.summed)
        return np.diff(total, prepend=0.0)


class Scorer:
    """Alerts of each pair, with the per-session counts of the calibration runs behind them."""

    def __init__(self, per_session: dict):
        self.per_session = per_session
        self.mean = {f: {tok: float(n.mean()) for tok, n in by.items()} for f, by in per_session.items()}
        self.levels: dict = {}
        self.depths: dict = {}

    def level(self, feature: str, tok: str, step: int, tail: float) -> int:
        key = (feature, tok, step, tail)
        if key not in self.levels:
            self.levels[key] = panjer_threshold(1.01 ** step, self.per_session[feature][tok], tail)
        return self.levels[key]

    def walk(self, when: np.ndarray) -> np.ndarray:
        """The cusum after each event."""
        moves = np.cumsum(1.0 - DRAIN * Load(when).between(when))
        return moves - np.minimum.accumulate(np.minimum(moves, 0.0)) + 1.0

    def over(self, pair: tuple, knob: float, tok: str, when: np.ndarray, load: Load, at: np.ndarray) -> np.ndarray:
        """Whether the pair is at its level over the stream `when` at each moment of `at`."""
        feature, algorithm = pair
        if not len(when) or not len(at):
            return np.zeros(len(at), dtype=bool)
        if algorithm == "cusum":
            walk = np.concatenate([[0.0], self.walk(when)])
            return walk[np.searchsorted(when, at, side="right")] >= self.depths[(feature, tok, knob)]
        counts = np.searchsorted(when, at, side="right") - np.searchsorted(when, at - HOUR, side="right")
        estimate = np.maximum(load.at(at), 1e-9)
        if algorithm == "proportional":
            return counts > (1 + knob) * estimate * self.mean[feature][tok]
        steps, inverse = np.unique(np.round(np.log(estimate) / math.log(1.01)).astype(int), return_inverse=True)
        levels = np.array([self.level(feature, tok, int(s), knob) for s in steps])
        return counts >= levels[inverse]

    def alerts(self, pair: tuple, knob: float, tok: str, when: np.ndarray, load: Load) -> np.ndarray:
        return when[(when >= WARM_UP) & self.over(pair, knob, tok, when, load, when)]

    def set_depths(self, feature: str, tok: str, when: np.ndarray) -> None:
        """The smallest whole depth at which this stream of a legitimate timeline raises at most
        each rate of false alarms a day."""
        walk = self.walk(when) if len(when) else when
        warm = when >= WARM_UP
        days = (HORIZON - WARM_UP) / DAY
        depth = 2
        for rate in sorted(KNOBS["cusum"], reverse=True):
            while len(once_an_hour(when[warm & (walk >= depth)])) / days > rate:
                depth += 1
            self.depths[(feature, tok, rate)] = depth


def recorded_clients(name: str) -> list:
    return [[((e["checkedAt"] - c["trace"][0]["checkedAt"]) / 1000.0, token(e)) for e in c["trace"]
             if e["sender"] == "client" and token(e) is not None]
            for c in json.loads((ATTACKS / f"{name}.json").read_text())["clients"]]


def recorded_single(name: str, every: int | None) -> list:
    """One client's sessions as (seconds from the attack's start, items)."""
    recording = json.loads((ATTACKS / f"{name}.json").read_text())
    mine = [e for e in recording["trace"] if e["sender"] == "client" and token(e) is not None]
    if every is None:
        first = recording["trace"][0]["checkedAt"]
        sent = [((e["checkedAt"] - first) / 1000.0, token(e)) for e in mine]
        sessions, begun = [], None
        for at, tok in sent:
            if begun is None or at - sessions[-1][1][-1][0] - begun >= GAP:
                begun = at
                sessions.append((at, []))
            sessions[-1][1].append((at - begun, tok))
        return sessions
    marks = [m * 1000.0 for m in recording["session_starts"]] + [math.inf]
    sessions = []
    for k, (a, b) in enumerate(zip(marks, marks[1:])):
        inside = [e for e in mine if a <= e["checkedAt"] < b]
        if inside:
            sessions.append((k * every * DAY, [((e["checkedAt"] - a) / 1000.0, token(e)) for e in inside]))
    return sessions


def main() -> None:
    pool = json.loads(POOL.read_text())
    load_runs = lambda ids: [Recorded(json.loads((DATA / "runs" / f"{e}.json").read_text())) for e in ids]
    calibration_runs, held_out = load_runs(pool["calibration"]), load_runs(pool["held_out"])
    calibration = Calibration(calibration_runs, SEED)
    tokens = calibration.client_tokens
    occupied = np.array([bool(r.tokens) for r in calibration_runs])
    counts = {tok: calibration.client_counts[tok][occupied] for tok in tokens}
    scorer = Scorer({
        "messages": counts,
        "clients": {tok: (n > 0).astype(int) for tok, n in counts.items()},
        "sessions": {ANY: np.ones(int(occupied.sum()), dtype=int)},
    })
    swarm_clients = {name: recorded_clients(name) for name in SWARM_TOKEN}
    single = {name: recorded_single(name, every) for name, every in SINGLE.items()}
    pairs = [(f, a) for f in FEATURES for a in ALGORITHMS]
    streams_of = lambda feature, touched: [ANY] if feature == "sessions" else sorted(touched)
    out: dict = {}

    for rate in (0.5, 5.0, 50.0):
        began = time.time()
        rng = random.Random(f"{SEED}-{rate}")
        quiet = legitimate(held_out, rate, rng, set(tokens))
        state = rng.getstate()
        quiet_load = Load(np.array(quiet.starts))
        practice = legitimate(calibration_runs, rate, random.Random(f"practice-{rate}"), set(tokens))
        for feature in FEATURES:
            for tok in streams_of(feature, tokens):
                scorer.set_depths(feature, tok, practice.stream(feature, tok))

        days = (HORIZON - WARM_UP) / DAY
        false_alarms: dict = {}
        for pair in pairs:
            for knob in KNOBS[pair[1]]:
                false_alarms[(pair, knob)] = sum(
                    len(once_an_hour(scorer.alerts(pair, knob, tok, quiet.stream(pair[0], tok), quiet_load)))
                    for tok in streams_of(pair[0], tokens)) / days
        row = out[str(rate)] = {
            "legitimate_sessions_an_hour": len(quiet.starts) / (HORIZON / HOUR),
            "legitimate_messages_an_hour": sum(len(v) for v in quiet.messages.values()) / (HORIZON / HOUR),
            "legitimate_an_hour": {f: {a: len(getattr(quiet, f).get(tok, [])) / (HORIZON / HOUR)
                                       for a, tok in SWARM_TOKEN.items()} for f in ("messages", "clients")},
            "false_alarms_a_day_by_setting": {" / ".join(p): {str(k): false_alarms[(p, k)] for k in KNOBS[p[1]]}
                                              for p in pairs},
            "budgets": {},
        }
        main = []
        for budget, allowed in BUDGETS.items():
            allowed = false_alarms[(S1, 1e-3)] if allowed is None else allowed
            chosen = {}
            for pair in pairs:
                within = [k for k in KNOBS[pair[1]] if false_alarms[(pair, k)] <= allowed]
                chosen[pair] = (max(within, key=lambda k: false_alarms[(pair, k)]) if within
                                else min(KNOBS[pair[1]], key=lambda k: false_alarms[(pair, k)]))
            main += [{"label": f"{budget}: {' / '.join(p)}", "budget": budget, "name": " / ".join(p), "pair": p,
                      "knob": chosen[p], "scorer": scorer, "half_life": 24.0} for p in pairs]
            row["budgets"][budget] = {
                "false_alarms_a_day": allowed,
                "pairs": {" / ".join(p): {"setting": chosen[p], "false_alarms_a_day": false_alarms[(p, chosen[p])],
                                          "within_budget": false_alarms[(p, chosen[p])] <= allowed} for p in pairs},
                "threats": {},
            }
        held_counts = {tok: np.array([sum(mine and sent == tok for _, sent, mine in run.items)
                                      for run in held_out if run.items]) for tok in tokens}
        changed = [{"label": f"tail {tail:g}", "pair": S1, "knob": tail, "scorer": scorer, "half_life": 24.0}
                   for tail in (1e-4, 1e-2)]
        changed += [{"label": f"half-life {h:g} hours", "pair": S1, "knob": 1e-3, "scorer": scorer, "half_life": h}
                    for h in (6.0, 96.0)]
        changed += [{"label": "levels from the held-out sessions", "pair": S1, "knob": 1e-3, "half_life": 24.0,
                     "scorer": Scorer({"messages": held_counts})}]
        for d in changed:
            load = quiet_load if d["half_life"] == 24.0 else Load(np.array(quiet.starts), d["half_life"])
            d["false_alarms_a_day"] = sum(
                len(once_an_hour(d["scorer"].alerts(d["pair"], d["knob"], tok, quiet.stream(d["pair"][0], tok), load)))
                for tok in streams_of(d["pair"][0], tokens)) / days
        row["s1_with_one_setting_changed"] = {d["label"]: {"false_alarms_a_day": d["false_alarms_a_day"]} for d in changed}

        def score(threats: dict, by_sitting: bool = False, detectors: list | None = None) -> dict:
            """Scores the threats of one timeline. Each threat is a list of instances, each a
            pair of whether it is past the warm-up and its clients, each a list of sessions
            (start, items)."""
            detectors = main if detectors is None else detectors
            attacked = Traffic()
            windows: dict = {name: [] for name in threats}
            for name, instances in threats.items():
                for scored, clients in instances:
                    sent = []
                    for sessions in clients:
                        last: dict = {}
                        for start, items in sessions:
                            attacked.add(start, items, last)
                            sent += [start + offset for offset, _ in items]
                            if scored and by_sitting:
                                windows[name].append((np.sort(np.array([start + offset for offset, _ in items])), 1))
                    if scored and not by_sitting:
                        windows[name].append((np.sort(np.array(sent)), len(clients)))
            starts = np.concatenate([np.array(quiet.starts), np.array(attacked.starts)])
            loads = {h: Load(starts, h) for h in {d["half_life"] for d in detectors}}
            touched = set(attacked.messages) & set(tokens)
            fresh = {}
            for d in detectors:
                feature, found = d["pair"][0], []
                for tok in streams_of(feature, touched):
                    alone, load = quiet.stream(feature, tok), loads[d["half_life"]]
                    both = np.sort(np.concatenate([alone, attacked.stream(feature, tok)]))
                    alerts = d["scorer"].alerts(d["pair"], d["knob"], tok, both, load)
                    found.append(alerts[~d["scorer"].over(d["pair"], d["knob"], tok, alone, load, alerts)])
                fresh[d["label"]] = np.sort(np.concatenate(found)) if found else np.array([])
            scored_threats = {}
            for name, seen in windows.items():
                result = {}
                for label, alerts in fresh.items():
                    delays, shares = [], []
                    for sent, _ in seen:
                        inside = alerts[(alerts >= sent[0]) & (alerts <= sent[-1] + HOUR)]
                        if len(inside):
                            delays.append(int((sent <= inside[0]).sum()))
                        shares.append(delays[-1] / len(sent) if len(inside) else 1.0)
                    result[label] = {
                        "detected": len(delays), "of": len(seen),
                        "median_messages_sent_at_alert": float(np.median(delays)) if delays else None,
                        "median_attack_share": float(np.median(shares)) if shares else None,
                    }
                scored_threats[name] = {
                    "messages": int(np.median([len(sent) for sent, _ in seen])) if seen else None,
                    "clients": int(np.median([n for _, n in seen])) if seen else None, "pairs": result}
            return scored_threats

        def record(scored: dict) -> None:
            """Files each pair's result under its budget."""
            for name, threat in scored.items():
                for d in main:
                    entry = row["budgets"][d["budget"]]["threats"].setdefault(
                        name, {"messages": threat["messages"], "clients": threat["clients"], "pairs": {}})
                    entry["pairs"][d["name"]] = threat["pairs"][d["label"]]

        def swarms(spread: float, every: float, size: int | None) -> dict:
            """Swarms of both kinds in turn, placed as E3 places them when `spread` is an hour."""
            rng.setstate(state)
            made: dict = {name: [] for name in SWARM_TOKEN}
            for k in range(200):
                name = "A2" if k % 2 == 0 else "A4s"
                sigma = math.sqrt(rate * float((calibration.client_counts[SWARM_TOKEN[name]].astype(float) ** 2).mean()))
                n = max(12, math.ceil(8 * sigma)) if size is None else size
                begin = k * every + rng.randrange(60 * 60) * MINUTE
                if size is None and n > len(swarm_clients[name]):
                    continue
                clients = [[(begin + rng.uniform(0, spread), swarm_clients[name][i % len(swarm_clients[name])])]
                           for i in range(n)]
                if begin + spread + HOUR < HORIZON:
                    made[name].append((begin >= WARM_UP, clients))
            return made

        as_e3 = {f"{name}, one hour": instances for name, instances in swarms(HOUR, 60 * HOUR, None).items()}
        record(score(as_e3))
        for name, scored in score(as_e3, detectors=changed).items():
            for label, result in scored["pairs"].items():
                row["s1_with_one_setting_changed"][label][name] = result
        for size in (2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96):
            record(score({f"{name}, one hour, {size} clients": instances
                          for name, instances in swarms(HOUR, 60 * HOUR, size).items()}))
        for size in (3, 6, 12, 24, 48, 96, 192, 384):
            record(score({f"{name}, twelve hours, {size} clients": instances
                          for name, instances in swarms(12 * HOUR, 120 * HOUR, size).items()}))
        placed = random.Random(f"single-{rate}")
        for name, sessions in single.items():
            span = sessions[-1][0] + HOUR
            every = 60 * HOUR if SINGLE[name] is None else span + 5 * DAY
            begins = [WARM_UP + k * every + placed.randrange(60 * 24) * MINUTE for k in range(int((HORIZON - WARM_UP) // every))]
            record(score({name: [(True, [[(begin + start, items) for start, items in sessions]]) for begin in begins
                                 if begin + span < HORIZON][:100]}, by_sitting=SINGLE[name] is not None))
        sittings = [[(offset, tok) for offset, tok, mine in run.items if mine and tok in tokens] for run in held_out if run.items]
        record(score({"one legitimate session": [
            (True, [[(WARM_UP + k * 30 * HOUR + placed.randrange(60 * 24) * MINUTE, placed.choice(sittings))]])
            for k in range(390)]}))
        print(rate, {b: {n: (v["setting"], round(v["false_alarms_a_day"], 2)) for n, v in at["pairs"].items()}
                     for b, at in row["budgets"].items()}, round(time.time() - began), "s", flush=True)

    (Path(__file__).parent / "system.json").write_text(json.dumps(out, indent=1, default=float))


if __name__ == "__main__":
    main()
