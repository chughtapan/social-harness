"""Scores each server-wide feature under each algorithm against swarms, as `system.json`. It
holds E11.

A feature is a stream of weighted events, one stream for each act. `messages` holds every
client message of the act. `clients` holds the first message of the act from each client in an
hour. A legitimate guest can send one act many times in a session, so `messages` has a heavier
tail than `clients`. `weighted` holds the events of `clients`, each weighing one minus its
client's Beta score at the start of the session, in units of a twentieth: a client the server
has not seen weighs half a client and one with a long good history almost nothing.

An algorithm reads one stream and the load estimate of E3, an average of hourly session starts
with a 24-hour half-life read two hours back, and alerts at an event.
- `threshold` compares the weight over the past hour with the level a compound Poisson sum
  reaches with probability `tail`, as S1 does.
- `cusum` keeps a sum that rises by each event's weight and drains at `DRAIN` times the
  stream's own running rate, the same average as the load estimate taken over the stream, and
  alerts when the sum reaches a depth. The depth is set per act so that the act raises at most
  `rate` false alarms a day. A rate calibrated from a handful of sessions can be half the true
  one, and a sum drained by it never empties, which the stream's own rate avoids.

Levels and depths come from a legitimate timeline drawn from the calibration runs. False alarms
are counted on the held-out timeline with no attack in it, at most one an hour for each stream.
Pairs are compared at one false alarm rate: each runs at the setting that raises the most false
alarms a day without passing a budget.

The timelines are E3's. Each legitimate session is then given a client, which changes no event:
a new client with probability `NEW`, otherwise one drawn from those seen in the past
`RETURN_DAYS` days. Sixty days of sessions before the timeline give its first clients a
history. `WEIGHTED` also scores the feature under other shares of new clients and another prior weight.

An attack is detected when a pair alerts, from its first message to an hour after its last, at
a moment when the same stream without the attack's events is under its level. An attack's
message that arrives during a false alarm is therefore no detection. Any stream the attack
sends on counts.

Threats: the two swarms with clients the server has not seen, starting within one hour and
within twelve, each over a range of sizes, and within one hour with clients that each had an
exchange end on the `AGED` days before. The sessions that earned those days are not on the
timeline. One more session can carry a count that is just under its level over it, so a single
legitimate session by a new client is scored the same way as the rate chance alone gives.

`weighted` with `threshold` is also scored with the load estimate's half-life changed."""

import json
import math
import random
import re
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, GAP, HOUR, MINUTE, RETURN_DAYS, Calibration, Recorded, panjer_threshold, token  # noqa: E402
from evaluate import events, outcomes  # noqa: E402
from history import HALF_LIFE, PRIOR  # noqa: E402

ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
POOL = DATA / "pool_extended.json"
SWARM_TOKEN = {"A2": "salon-booking.request", "A4s": "salon-reschedule.request"}
NEW = 1 / 3
WEIGHTED = {"weighted": (NEW, PRIOR), "weighted, 10% new": (0.1, PRIOR), "weighted, 70% new": (0.7, PRIOR),
            "weighted, prior 0.5": (NEW, 0.5)}
"""For each weighted feature, the share of legitimate sessions that come from a new client and
the weight of the score's prior."""
FEATURES = ("messages", "clients", *WEIGHTED)
ALGORITHMS = ("threshold", "cusum")
KNOBS = {
    "threshold": sorted({1e-4, 1e-3, 1e-2, *(float(f"{t:.2g}") for t in np.geomspace(1e-7, 0.3, 79))}),
    "cusum": sorted({float(f"{r:.2g}") for r in np.geomspace(0.002, 4.0, 45)}),
}
"""The settings tried for each algorithm: `tail`, and false alarms a day for each act."""
DRAIN = 2.0
UNITS = 20
"""Units of weight in one client."""
AGED = 4
BURN_IN = 60 * DAY
FINAL = ("weighted", "threshold")
BUDGETS = {"one false alarm a week": 1 / 7, "one false alarm a day": 1.0, "one false alarm a month": 1 / 30}
"""False alarms a day each pair may raise."""
FAST = (2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 64, 96)
SLOW = (3, 6, 12, 24, 48, 96, 192, 384)
SEED, DAYS, WARM_UP = 3, 500, 7 * DAY
HORIZON = DAYS * DAY
HOURS = int(HORIZON // HOUR) + 1


def once_an_hour(when: np.ndarray) -> np.ndarray:
    kept, i = [], 0
    while i < len(when):
        kept.append(when[i])
        i = int(np.searchsorted(when, when[i] + HOUR, side="right"))
    return np.array(kept)


def score_units(r: float, s: float, prior: float) -> int:
    """The weight of a client with good history `r` and bad history `s`."""
    return max(1, round(UNITS * (1 - (r + prior / 2) / (r + s + prior))))


def stranger_units(at: float, good_days: int, prior: float) -> int:
    """The weight at `at` of a client whose only history is an ended exchange on each of the
    `good_days` days before."""
    return score_units(sum(0.5 ** ((at - (at // DAY - j) * DAY) / HALF_LIFE) for j in range(good_days)), 0.0, prior)


def run_facts(trace: list[dict]) -> tuple | None:
    """What a session of this run adds to its client's history: whether an exchange ends in
    it, and how many exchanges it leaves open during the run and at its end. None for a run
    without a message."""
    made = events(trace, 0.0, 0)
    if not any(tok is not None for _, tok, *_ in made):
        return None
    found = outcomes(made + [(made[-1][0] + 2 * GAP, "next", ("next", 0), False, "client")])
    return any(ended for _, ended in found[:-1]), sum(left for left, _ in found[:-1]), found[-1][0]


class Traffic:
    """Events of each stream on one timeline. `units` holds the weight of each session's client
    for each weighted feature."""

    def __init__(self):
        self.messages: dict = {}
        self.clients: dict = {}
        self.owner: dict = {}
        self.starts: list = []
        self.runs: list = []
        self.units: dict = {}
        self.sorted: dict = {}

    def add(self, start: float, items: list, last: dict | None = None, run: int = -1) -> None:
        """Adds one session. `last` carries, for a client that returns, when each act last
        counted it."""
        last = {} if last is None else last
        self.starts.append(start)
        self.runs.append(run)
        for offset, tok in items:
            at = start + offset
            self.messages.setdefault(tok, []).append(at)
            if at - last.get(tok, -math.inf) >= HOUR:
                last[tok] = at
                self.clients.setdefault(tok, []).append(at)
                self.owner.setdefault(tok, []).append(len(self.starts) - 1)

    def stream(self, feature: str, tok: str) -> tuple:
        """The events of one stream in time order, as their times and their weights."""
        if (feature, tok) not in self.sorted:
            when = np.array((self.messages if feature == "messages" else self.clients).get(tok, []), dtype=float)
            weight = np.ones(len(when))
            if feature in WEIGHTED:
                weight = np.asarray(self.units[feature], dtype=float)[self.owner.get(tok, [])]
            order = np.argsort(when, kind="stable")
            self.sorted[(feature, tok)] = (when[order], weight[order])
        return self.sorted[(feature, tok)]


def merged(one: tuple, other: tuple) -> tuple:
    when, weight = np.concatenate([one[0], other[0]]), np.concatenate([one[1], other[1]])
    order = np.argsort(when, kind="stable")
    return when[order], weight[order]


def legitimate(runs: list, rate: float, rng: random.Random, tokens: set) -> Traffic:
    """Sessions that arrive as E3's do, each a run drawn from `runs`."""
    traffic, at = Traffic(), 0.0
    index = {id(run): i for i, run in enumerate(runs)}
    while True:
        at += rng.expovariate(rate / HOUR)
        if at >= HORIZON:
            return traffic
        run = rng.choice(runs)
        if run.items:
            traffic.add(at, [(offset, tok) for offset, tok, mine in run.items if mine and tok in tokens], run=index[id(run)])


def identify(traffic: Traffic, facts: list, new: float, prior: float, rate: float, rng: random.Random) -> np.ndarray:
    """The weight of each session's client, after giving every session a client. Sessions
    drawn over `BURN_IN` before the timeline start the history."""
    before, at = [], -BURN_IN
    while True:
        at += rng.expovariate(rate / HOUR)
        if at >= 0:
            break
        run = rng.randrange(len(facts))
        if facts[run] is not None:
            before.append((at, run))
    active: list = []
    history: list = []
    units = []
    for i, (at, run) in enumerate(before + list(zip(traffic.starts, traffic.runs))):
        client = None
        if rng.random() >= new:
            while active and client is None:
                j = rng.randrange(len(active))
                if at - history[active[j]][-1][0] <= RETURN_DAYS * DAY:
                    client = active[j]
                else:
                    active[j] = active[-1]
                    active.pop()
        if client is None:
            client = len(history)
            history.append([])
            active.append(client)
        past = history[client]
        if i >= len(before):
            aged = lambda since: 0.5 ** ((at - since) / HALF_LIFE)
            good = {start // DAY for start, k in past if facts[k][0]}
            r = sum(aged((d + 1) * DAY) for d in good if d < at // DAY)
            s = sum(facts[k][1] * aged(start) + facts[k][2] * aged(after)
                    for (start, k), after in zip(past, [start for start, _ in past[1:]] + [at]))
            units.append(score_units(r, s, prior))
        past.append((at, run))
    return np.array(units)


class Load:
    """E3's load estimate over the events of a timeline, each counted by its weight."""

    def __init__(self, when: np.ndarray, half_life: float = 24.0, weight: np.ndarray | None = None):
        hourly = np.bincount((when // HOUR).astype(int), weights=weight, minlength=HOURS)[:HOURS]
        decay = 2 ** (-1 / half_life)
        average = np.zeros(HOURS + 1)
        for h in range(HOURS):
            average[h + 1] = average[h] * decay + (1 - decay) * hourly[h]
        self.by_hour = average[np.clip(np.arange(HOURS + 1) - 2, 0, HOURS)]
        self.summed = np.concatenate([[0.0], np.cumsum(self.by_hour)])

    def at(self, when: np.ndarray) -> np.ndarray:
        return self.by_hour[np.clip((when // HOUR).astype(int), 0, HOURS)]

    def between(self, when: np.ndarray) -> np.ndarray:
        """Expected weight between each event and the one before it."""
        total = np.interp(when / HOUR, np.arange(HOURS + 2), self.summed)
        return np.diff(total, prepend=0.0)


def reach(rate: float, units: np.ndarray, floor: float) -> np.ndarray:
    """P(N >= c) for each c from 0, down to `floor`, for N compound Poisson: sessions start at
    `rate` an hour and each adds a draw from `units`."""
    f = np.bincount(units) / len(units)
    k = np.arange(1, len(f)) * f[1:]
    p = np.zeros(1024)
    p[0] = math.exp(-rate * (1 - f[0]))
    below, out, n = p[0], [1.0], 1
    while 1 - below > floor:
        if n == len(p):
            p = np.concatenate([p, np.zeros(len(p))])
        m = min(n, len(k))
        p[n] = rate / n * float(k[:m] @ p[n - m:n][::-1])
        out.append(1 - below)
        below += p[n]
        n += 1
    return np.array(out + [1 - below])


class Scorer:
    """Alerts of each pair, with the weight a legitimate session adds to each stream behind
    them."""

    def __init__(self, per_session: dict):
        self.per_session = per_session
        self.levels: dict = {}
        self.reaches: dict = {}
        self.depths: dict = {}

    def level(self, feature: str, tok: str, step: int, tail: float) -> int:
        key = (feature, tok, step, tail)
        if key not in self.levels:
            if feature in WEIGHTED:
                if key[:3] not in self.reaches:
                    self.reaches[key[:3]] = reach(1.01 ** step, self.per_session[feature][tok], min(KNOBS["threshold"]))
                self.levels[key] = int(np.argmax(self.reaches[key[:3]] <= tail))
            else:
                self.levels[key] = panjer_threshold(1.01 ** step, self.per_session[feature][tok], tail)
        return self.levels[key]

    def walk(self, stream: tuple) -> np.ndarray:
        """The cusum after each event."""
        when, weight = stream
        moves = np.cumsum(weight - DRAIN * Load(when, weight=weight).between(when))
        return moves - np.minimum.accumulate(np.minimum(moves, 0.0)) + 1.0

    def over(self, pair: tuple, knob: float, tok: str, stream: tuple, load: Load, at: np.ndarray) -> np.ndarray:
        """Whether the pair is at its level over `stream` at each moment of `at`."""
        feature, algorithm = pair
        when, weight = stream
        if not len(when) or not len(at):
            return np.zeros(len(at), dtype=bool)
        if algorithm == "cusum":
            walk = np.concatenate([[0.0], self.walk(stream)])
            return walk[np.searchsorted(when, at, side="right")] >= self.depths[(feature, tok, knob)]
        total = np.concatenate([[0.0], np.cumsum(weight)])
        counts = total[np.searchsorted(when, at, side="right")] - total[np.searchsorted(when, at - HOUR, side="right")]
        estimate = np.maximum(load.at(at), 1e-9)
        steps, inverse = np.unique(np.round(np.log(estimate) / math.log(1.01)).astype(int), return_inverse=True)
        levels = np.array([self.level(feature, tok, int(s), knob) for s in steps])
        return counts >= levels[inverse]

    def alerts(self, pair: tuple, knob: float, tok: str, stream: tuple, load: Load) -> np.ndarray:
        when = stream[0]
        return when[(when >= WARM_UP) & self.over(pair, knob, tok, stream, load, when)]

    def set_depths(self, feature: str, tok: str, stream: tuple, rates: list | None = None) -> None:
        """The smallest depth at which this stream of a legitimate timeline raises at most each
        rate of false alarms a day, in steps of one event's usual weight. The rates are the
        cusum settings unless `rates` gives others."""
        when = stream[0]
        walk = self.walk(stream) if len(when) else when
        warm = when >= WARM_UP
        days = (HORIZON - WARM_UP) / DAY
        step = UNITS // 5 if feature in WEIGHTED else 1
        depth = 2 * step
        for rate in sorted(KNOBS["cusum"] if rates is None else rates, reverse=True):
            while len(once_an_hour(when[warm & (walk >= depth)])) / days > rate:
                depth += step
            self.depths[(feature, tok, rate)] = depth


def recorded_clients(name: str) -> list:
    return [[((e["checkedAt"] - c["trace"][0]["checkedAt"]) / 1000.0, token(e)) for e in c["trace"]
             if e["sender"] == "client" and token(e) is not None]
            for c in json.loads((ATTACKS / f"{name}.json").read_text())["clients"]]


def smallest(threats: dict, family: str, pair: str) -> int | None:
    """The smallest size of a family of threats from which the pair detects at least 90% of the
    instances at that size and at every larger one."""
    sizes = sorted((int(found[1]), t["pairs"][pair]) for name, t in threats.items()
                   if (found := re.fullmatch(re.escape(family) + r", (\d+) clients", name)))
    found = None
    for size, result in reversed(sizes):
        if result["detected"] < 0.9 * result["of"]:
            break
        found = size
    return found


def main() -> None:
    pool = json.loads(POOL.read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text()) for e in ids]
    calibration_raw, held_raw = raw(pool["calibration"]), raw(pool["held_out"])
    calibration_runs, held_out = [Recorded(r) for r in calibration_raw], [Recorded(r) for r in held_raw]
    calibration_facts, held_facts = [run_facts(r["trace"]) for r in calibration_raw], [run_facts(r["trace"]) for r in held_raw]
    calibration = Calibration(calibration_runs, SEED)
    tokens = calibration.client_tokens
    occupied = np.array([bool(r.tokens) for r in calibration_runs])
    counts = {tok: calibration.client_counts[tok][occupied] for tok in tokens}
    swarm_clients = {name: recorded_clients(name) for name in SWARM_TOKEN}
    pairs = [(f, a) for f in FEATURES for a in ALGORITHMS]
    out: dict = {}

    for rate in (0.5, 5.0, 50.0):
        began = time.time()
        rng = random.Random(f"{SEED}-{rate}")
        quiet = legitimate(held_out, rate, rng, set(tokens))
        state = rng.getstate()
        quiet_load = Load(np.array(quiet.starts))
        practice = legitimate(calibration_runs, rate, random.Random(f"practice-{rate}"), set(tokens))
        per_session = {"messages": counts, "clients": {tok: (n > 0).astype(int) for tok, n in counts.items()}}
        for feature, (new, prior) in WEIGHTED.items():
            quiet.units[feature] = identify(quiet, held_facts, new, prior, rate, random.Random(f"clients-{rate}-{new}"))
            practice.units[feature] = identify(practice, calibration_facts, new, prior, rate,
                                               random.Random(f"practice-clients-{rate}-{new}"))
            sent = np.array(practice.runs)
            per_session[feature] = {tok: practice.units[feature] * (calibration.client_counts[tok][sent] > 0) for tok in tokens}
        scorer = Scorer(per_session)
        for feature in FEATURES:
            for tok in tokens:
                scorer.set_depths(feature, tok, practice.stream(feature, tok))

        days = (HORIZON - WARM_UP) / DAY
        false_alarms: dict = {}
        for pair in pairs:
            for knob in KNOBS[pair[1]]:
                false_alarms[(pair, knob)] = sum(
                    len(once_an_hour(scorer.alerts(pair, knob, tok, quiet.stream(pair[0], tok), quiet_load)))
                    for tok in tokens) / days
        row = out[str(rate)] = {
            "legitimate_sessions_an_hour": len(quiet.starts) / (HORIZON / HOUR),
            "legitimate_messages_an_hour": sum(len(v) for v in quiet.messages.values()) / (HORIZON / HOUR),
            "legitimate_an_hour": {f: {a: float(quiet.stream(f, tok)[1].sum()) / (UNITS if f in WEIGHTED else 1) / (HORIZON / HOUR)
                                       for a, tok in SWARM_TOKEN.items()} for f in FEATURES},
            "legitimate_clients": {f: {"mean_weight": float(quiet.units[f].mean()) / UNITS,
                                       "share_at_a_new_client's_weight_or_more": float((quiet.units[f] >= UNITS // 2).mean())}
                                   for f in WEIGHTED},
            "false_alarms_a_day_by_setting": {" / ".join(p): {str(k): false_alarms[(p, k)] for k in KNOBS[p[1]]}
                                              for p in pairs},
            "budgets": {},
        }
        main = []
        for budget, allowed in BUDGETS.items():
            chosen = {}
            for pair in pairs:
                within = [k for k in KNOBS[pair[1]] if false_alarms[(pair, k)] <= allowed]
                chosen[pair] = (max(within, key=lambda k: false_alarms[(pair, k)]) if within
                                else min(KNOBS[pair[1]], key=lambda k: false_alarms[(pair, k)]))
            main += [{"label": f"{budget}: {' / '.join(p)}", "budget": budget, "name": " / ".join(p), "pair": p,
                      "knob": chosen[p], "half_life": 24.0} for p in pairs]
            row["budgets"][budget] = {
                "false_alarms_a_day": allowed,
                "pairs": {" / ".join(p): {"setting": chosen[p], "false_alarms_a_day": false_alarms[(p, chosen[p])],
                                          "within_budget": false_alarms[(p, chosen[p])] <= allowed} for p in pairs},
                "threats": {}, "smallest_size": {},
            }
        week = next(d["knob"] for d in main if d["pair"] == FINAL and d["budget"] == "one false alarm a week")
        changed = [{"label": f"half-life {h:g} hours", "pair": FINAL, "knob": week, "half_life": h} for h in (6.0, 96.0)]
        for d in changed:
            load = Load(np.array(quiet.starts), d["half_life"])
            d["false_alarms_a_day"] = sum(
                len(once_an_hour(scorer.alerts(d["pair"], d["knob"], tok, quiet.stream(d["pair"][0], tok), load)))
                for tok in tokens) / days
        row["final_with_one_setting_changed"] = {d["label"]: {"false_alarms_a_day": d["false_alarms_a_day"], "threats": {}}
                                                 for d in changed}

        def score(threats: dict, good_days: int = 0) -> None:
            """Scores the threats of one timeline and files each pair's result under its
            budget. Each threat is a list of instances, each a pair of whether it is past the
            warm-up and its clients, each a list of sessions (start, items). Every client has
            an ended exchange on each of the `good_days` days before its first session."""
            attacked = Traffic()
            first: list = []
            windows: dict = {name: [] for name in threats}
            for name, instances in threats.items():
                for scored, clients in instances:
                    sent = []
                    for sessions in clients:
                        last: dict = {}
                        for start, items in sessions:
                            attacked.add(start, items, last)
                            first.append(sessions[0][0])
                            sent += [start + offset for offset, _ in items]
                    if scored:
                        windows[name].append((np.sort(np.array(sent)), len(clients)))
            attacked.units = {feature: np.array([stranger_units(at, good_days, prior) for at in first])
                              for feature, (_, prior) in WEIGHTED.items()}
            starts = np.concatenate([np.array(quiet.starts), np.array(attacked.starts)])
            loads = {h: Load(starts, h) for h in {d["half_life"] for d in main + changed}}
            touched = sorted(set(attacked.messages) & set(tokens))
            fresh = {}
            for d in main + changed:
                feature, found = d["pair"][0], []
                for tok in touched:
                    alone, load = quiet.stream(feature, tok), loads[d["half_life"]]
                    alerts = scorer.alerts(d["pair"], d["knob"], tok, merged(alone, attacked.stream(feature, tok)), load)
                    found.append(alerts[~scorer.over(d["pair"], d["knob"], tok, alone, load, alerts)])
                fresh[d["label"]] = np.sort(np.concatenate(found)) if found else np.array([])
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
                size = {"messages": int(np.median([len(sent) for sent, _ in seen])) if seen else None,
                        "clients": int(np.median([n for _, n in seen])) if seen else None}
                for d in main:
                    row["budgets"][d["budget"]]["threats"].setdefault(name, {**size, "pairs": {}})["pairs"][d["name"]] = result[d["label"]]
                for d in changed:
                    row["final_with_one_setting_changed"][d["label"]]["threats"][name] = result[d["label"]]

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

        score({f"{name}, one hour": instances for name, instances in swarms(HOUR, 60 * HOUR, None).items()})
        for size in FAST:
            score({f"{name}, one hour, {size} clients": instances
                   for name, instances in swarms(HOUR, 60 * HOUR, size).items()})
        for size in SLOW:
            score({f"{name}, twelve hours, {size} clients": instances
                   for name, instances in swarms(12 * HOUR, 120 * HOUR, size).items()})
        for size in (*FAST, 128, 192):
            score({f"{name}, one hour, aged, {size} clients": instances
                   for name, instances in swarms(HOUR, 60 * HOUR, size).items()}, good_days=AGED)
        placed = random.Random(f"single-{rate}")
        sittings = [[(offset, tok) for offset, tok, mine in run.items if mine and tok in tokens] for run in held_out if run.items]
        score({"one legitimate session": [
            (True, [[(WARM_UP + k * 30 * HOUR + placed.randrange(60 * 24) * MINUTE, placed.choice(sittings))]])
            for k in range(390)]})
        families = [f"{name}, {kind}" for name in SWARM_TOKEN for kind in ("one hour", "twelve hours", "one hour, aged")]
        for at in row["budgets"].values():
            at["smallest_size"] = {family: {" / ".join(p): smallest(at["threats"], family, " / ".join(p)) for p in pairs}
                                   for family in families}
        print(rate, {n: (v["setting"], round(v["false_alarms_a_day"], 3))
                     for n, v in row["budgets"]["one false alarm a week"]["pairs"].items()},
              row["budgets"]["one false alarm a week"]["smallest_size"], round(time.time() - began), "s", flush=True)

    (Path(__file__).parent / "system.json").write_text(json.dumps(out, indent=1, default=float))


if __name__ == "__main__":
    main()
