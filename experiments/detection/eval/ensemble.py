"""Scores one alert rule over every server-wide signature against swarms, as `ensemble.json`.
It holds E13.

A signature gives each client message a value on one stream, a feature of `system.py` for one
act. The threshold's value is the tail probability of the stream's count over the past hour
under the compound Poisson model at the load estimate, and the cusum's is its sum after the
message. `TIMELINES` legitimate timelines drawn from the calibration runs turn a value into a
p-value: the share of calibration hours in which the stream was at least that extreme. A
signature therefore brings no threshold of its own.

`min` alerts at a message whose p-value is at most one level shared by all streams. `sum` adds
minus the logarithm of each stream's latest p-value in the past hour and alerts at a level of
that sum. They are compared with each detector of `system.py` alone, with `split`, which runs
the four detectors at a quarter of the false alarms each, and with `min` over three of the four
signatures. Every system runs at the setting that raises the most false alarms on the held-out
timelines without passing `BUDGET` a day. False alarms are counted on the held-out timelines
with no attack in them, at most one an hour for the whole server.

A detector of `system.py` has one tail for all acts under the threshold. Under the cusum it has
one false alarm rate for all acts: an act's depth is the smallest whole number, at least 2,
that the act's sum reaches in at most that many calibration hours a day.

An attack is detected as in `system.py`: by an alert, from its first message to an hour after
its last, at a moment when the same stream without the attack's events is under its level. For
`sum` the stream is the sum.

`--check` compares the values with the alerts of `system.py` on its own timelines. `--smoke`
runs a small part on those timelines and writes nothing."""

import json
import math
import random
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, HOUR, MINUTE, Calibration, Recorded  # noqa: E402
from system import (  # noqa: E402
    HORIZON, POOL, SWARM_TOKEN, WARM_UP, Load, Scorer, Traffic, legitimate, merged, once_an_hour, reach, recorded_clients,
)

SEEDS = (14, 15)
LOADS = (0.5, 5.0, 50.0)
TIMELINES = 20
BUDGET = 1 / 7
FLOOR = 1e-12
"""The tail probability down to which the model's tables are computed. Past a table's end each
further message divides the value by e, so a larger count stays more extreme."""
SIGNATURES = (("messages", "threshold"), ("messages", "cusum"), ("clients", "threshold"), ("clients", "cusum"))
FAMILIES = {
    "one hour": (HOUR, 60 * HOUR, (2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128)),
    "twelve hours": (12 * HOUR, 120 * HOUR, (3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512)),
}
"""For each family of swarms: the time within which its clients start, the time from one swarm
to the next, and the sizes."""
TRANSFER = 1.5
"""False alarms a week the level set on the calibration timelines may raise on the held-out ones."""
FIRST_HOUR = int(WARM_UP // HOUR)
SCORED_HOURS = int(HORIZON // HOUR) - FIRST_HOUR
SCORED_DAYS = (HORIZON - WARM_UP) / DAY
TRIED = 400_000


def name_of(signature: tuple) -> str:
    return " / ".join(signature)


def counted(stream: tuple, at: np.ndarray) -> np.ndarray:
    """The stream's count over the hour up to each moment of `at`."""
    when, weight = stream
    total = np.concatenate([[0.0], np.cumsum(weight)])
    return (total[np.searchsorted(when, at, side="right")] - total[np.searchsorted(when, at - HOUR, side="right")]).astype(int)


class Tails:
    """The model's tail probabilities, a table for each stream and step of the load estimate."""

    def __init__(self, per_session: dict):
        self.per_session = per_session
        self.tables: dict = {}

    def value(self, feature: str, tok: str, count: np.ndarray, load: np.ndarray) -> np.ndarray:
        """P(N >= count) at each estimate of `load`."""
        steps = np.round(np.log(np.maximum(load, 1e-9)) / math.log(1.01)).astype(int)
        out = np.empty(len(count))
        order = np.argsort(steps, kind="stable")
        found, first = np.unique(steps[order], return_index=True)
        for step, begin, end in zip(found, first, [*first[1:], len(order)]):
            key = (feature, tok, int(step))
            if key not in self.tables:
                self.tables[key] = reach(1.01 ** int(step), self.per_session[feature][tok], FLOOR)
            table, here = self.tables[key], order[begin:end]
            last = len(table) - 1
            out[here] = table[np.minimum(count[here], last)] * np.exp(-np.maximum(count[here] - last, 0))
        return out


def value(signature: tuple, tok: str, stream: tuple, load: Load, tails: Tails, scorer: Scorer) -> np.ndarray:
    """The signature's value at each message of the stream."""
    when = stream[0]
    if not len(when):
        return when
    if signature[1] == "cusum":
        return scorer.walk(stream)
    return tails.value(signature[0], tok, counted(stream, when), load.at(when))


def extremes(signature: tuple, when: np.ndarray, values: np.ndarray) -> np.ndarray:
    """The most extreme value in each scored hour of a timeline, nan where the stream has no
    message."""
    out = np.full(SCORED_HOURS, np.nan)
    hour = (when // HOUR).astype(int) - FIRST_HOUR
    kept = (hour >= 0) & (hour < SCORED_HOURS)
    if kept.any():
        found, first = np.unique(hour[kept], return_index=True)
        out[found] = (np.maximum if signature[1] == "cusum" else np.minimum).reduceat(values[kept], first)
    return out


class Scale:
    """Reads a signature's value against the hourly extremes of the calibration timelines. A
    value of nan, and a tail probability of one, stand for a stream with no message and are
    extreme at no level."""

    def __init__(self, hourly: dict):
        self.hours = TIMELINES * SCORED_HOURS
        self.seen = {key: np.sort(found[np.isfinite(found)]) for key, found in hourly.items()}

    def p(self, signature: tuple, tok: str, values: np.ndarray) -> np.ndarray:
        """The share of calibration hours in which the stream was at least as extreme."""
        seen = self.seen[(signature, tok)]
        if signature[1] == "cusum":
            at_least, some = len(seen) - np.searchsorted(seen, values, side="left"), np.isfinite(values)
        else:
            at_least, some = np.searchsorted(seen, values, side="right"), values < 1
        return np.where(some, (1 + at_least) / (1 + self.hours), 1.0)

    def setting(self, signature: tuple, tok: str, values: np.ndarray) -> np.ndarray:
        """The setting of the detector of `system.py` from which the value alerts: its tail
        under the threshold, and under the cusum the calibration hours a day in which the act's
        sum reaches the value's whole part."""
        if signature[1] == "threshold":
            return np.where(np.isfinite(values), values, np.inf)
        seen = self.seen[(signature, tok)]
        depth = np.floor(values)
        rate = (len(seen) - np.searchsorted(seen, depth, side="left")) / (self.hours / 24)
        return np.where(depth >= 2, rate, np.inf)


class Steps:
    """The sum over streams of each stream's latest number in the past hour, as it changes
    over time."""

    def __init__(self, streams: list):
        at, change = [np.array([])], [np.array([])]
        for when, number in streams:
            if len(when):
                at += [when, np.minimum(np.append(when[1:], np.inf), when + HOUR)]
                change += [number, -number]
        at, change = np.concatenate(at), np.concatenate(change)
        order = np.argsort(at, kind="stable")
        self.at, self.total = at[order], np.concatenate([[0.0], np.cumsum(change[order])])

    def __call__(self, when: np.ndarray) -> np.ndarray:
        return self.total[np.searchsorted(self.at, when, side="right")]


def loosest(per_hour: np.ndarray, allowed: int) -> float:
    """The largest setting that at most `allowed` calibration hours are at or under."""
    ordered = np.sort(per_hour)
    if allowed >= len(ordered):
        return float(ordered[-1])
    under = ordered[:allowed][ordered[:allowed] < ordered[allowed]]
    return float(under[-1]) if len(under) else -math.inf


def alerting(held: dict, parts: tuple, tokens: list) -> np.ndarray:
    """The moments past the warm-up at which any part of a system alerts on a timeline. A part
    is a signature, the scale it is read on and its setting."""
    found = [np.array([])]
    for signature, kind, knob in parts:
        for tok in tokens:
            stream = held[(signature, tok)]
            found.append(stream["when"][(stream["when"] >= WARM_UP) & (stream[kind] <= knob)])
    return np.sort(np.concatenate(found))


def raised(timelines: list, parts: tuple, tokens: list) -> float:
    """False alarms a day of a system over the held-out timelines."""
    return sum(len(once_an_hour(alerting(held, parts, tokens))) for held in timelines) / (len(timelines) * SCORED_DAYS)


def within(rate, candidates: np.ndarray, budget: float) -> tuple:
    """The largest candidate setting at which `rate` is at most `budget`, with that rate. The
    candidates are the smallest settings any message alerts from."""
    tried = np.unique(np.partition(candidates, min(TRIED, len(candidates)) - 1)[:TRIED]) if len(candidates) else candidates
    low, high = -1, len(tried) - 1
    if high >= 0 and rate(tried[high]) <= budget:
        assert len(candidates) <= TRIED, "more candidate settings are needed"
        return float(tried[high]), rate(tried[high])
    while high - low > 1:
        middle = (low + high) // 2
        low, high = (middle, high) if rate(tried[middle]) <= budget else (low, middle)
    return (float(tried[low]), rate(tried[low])) if low >= 0 else (-math.inf, 0.0)


def shared(timelines: list, signatures: tuple, kind: str, budget: float, tokens: list) -> tuple:
    """The loosest setting shared by the signatures at which they together stay within the
    budget, with the false alarms a day they raise there."""
    candidates = [held[(s, tok)][kind][held[(s, tok)]["when"] >= WARM_UP] for held in timelines for s in signatures for tok in tokens]
    candidates = np.concatenate(candidates)
    return within(lambda knob: raised(timelines, tuple((s, kind, knob) for s in signatures), tokens),
                  candidates[np.isfinite(candidates)], budget)


def inside(when: np.ndarray, spans: np.ndarray) -> np.ndarray:
    """The places in `when` of the moments within any span."""
    low, high = np.searchsorted(when, spans[:, 0], side="left"), np.searchsorted(when, spans[:, 1], side="right")
    return np.unique(np.concatenate([np.arange(a, b) for a, b in zip(low, high)] + [np.array([], dtype=int)]))


def placed(family: str, seed: int, rate: float, size: int, recordings: dict) -> list:
    """The swarms of one timeline, at the same places for every size: whether each is past the
    warm-up, its recording's name, and each client's start and messages."""
    spread, every, sizes = FAMILIES[family]
    rng, made = random.Random(f"swarms-{family}-{seed}-{rate}"), []
    for k in range(int(HORIZON // every)):
        name = list(SWARM_TOKEN)[k % len(SWARM_TOKEN)]
        begin = k * every + rng.randrange(int(every / 2 / MINUTE)) * MINUTE
        starts = [begin + rng.uniform(0, spread) for _ in range(max(sizes))][:size]
        if begin + spread + HOUR < HORIZON:
            made.append((begin >= WARM_UP, name,
                         [(start, recordings[name][i % len(recordings[name])]) for i, start in enumerate(starts)]))
    return made


def scan(quiet: Traffic, held: dict, instances: list, systems: dict, level: float, scale: Scale, tails: Tails,
         scorer: Scorer, tokens: list) -> list:
    """Each scored instance's name with the systems that detect it, for the swarms of one size
    placed on one held-out timeline. `level` is the level of `sum`."""
    attacked, windows = Traffic(), []
    for scored, name, clients in instances:
        sent = []
        for start, items in clients:
            attacked.add(start, items)
            sent += [start + offset for offset, _ in items]
        windows.append((scored, name, min(sent), max(sent) + HOUR))
    spans = np.array([(begin - HOUR, end) for _, _, begin, end in windows])
    load = Load(np.concatenate([np.array(quiet.starts), np.array(attacked.starts)]))
    touched = set(attacked.messages) & set(tokens)
    asked = {part for parts in systems.values() for part in parts}
    without, together, fresh, moments = [], [], {part: [np.array([])] for part in asked}, [np.array([])]
    for signature in SIGNATURES:
        for tok in tokens:
            stream = held[(signature, tok)]
            alone = (stream["when"], np.ones(len(stream["when"])))
            kept = inside(alone[0], spans)
            when = alone[0][kept]
            if signature[1] == "threshold":
                p = scale.p(signature, tok, tails.value(signature[0], tok, stream["count"][kept], load.at(when)))
            else:
                p = stream["p"][kept]
            without.append((when, -np.log(p)))
            if tok not in touched:
                together.append(without[-1])
                moments.append(when if signature == SIGNATURES[0] else when[:0])
                continue
            both = merged(alone, attacked.stream(signature[0], tok))
            kept = inside(both[0], spans)
            at = both[0][kept]
            if signature[1] == "threshold":
                now = tails.value(signature[0], tok, counted(both, at), load.at(at))
                before = tails.value(signature[0], tok, counted(alone, at), load.at(at))
            else:
                now = scorer.walk(both)[kept]
                before = np.concatenate([[np.nan], stream["value"]])[np.searchsorted(alone[0], at, side="right")]
            together.append((at, -np.log(scale.p(signature, tok, now))))
            moments.append(at if signature == SIGNATURES[0] else at[:0])
            for kind in ("p", "setting"):
                read = getattr(scale, kind)
                with_attack, alone_then = read(signature, tok, now), read(signature, tok, before)
                for part in asked:
                    if part[:2] == (signature, kind):
                        fresh[part].append(at[(with_attack <= part[2]) & (alone_then > part[2])])
    found = {part: np.sort(np.concatenate(times)) for part, times in fresh.items()}
    moments = np.unique(np.concatenate(moments))
    crossed = moments[(Steps(together)(moments) >= level) & (Steps(without)(moments) < level)]

    def any_in(times: np.ndarray, begin: float, end: float) -> bool:
        return bool(np.searchsorted(times, end, side="right") > np.searchsorted(times, begin, side="left"))

    return [(name, {**{system: any(any_in(found[part], begin, end) for part in parts) for system, parts in systems.items()},
                    "sum": any_in(crossed, begin, end)})
            for scored, name, begin, end in windows if scored]


def smallest(by_size: dict, system: str) -> int | None:
    """The smallest size from which the system detects at least 90% of the instances at that
    size and at every larger one."""
    found = None
    for size in sorted(by_size, reverse=True):
        if by_size[size][system] < 0.9 * by_size[size]["of"]:
            break
        found = size
    return found


def inputs() -> tuple:
    pool = json.loads(POOL.read_text())
    raw = lambda ids: [Recorded(json.loads((DATA / "runs" / f"{e}.json").read_text())) for e in ids]
    calibration_runs, held_out = raw(pool["calibration"]), raw(pool["held_out"])
    calibration = Calibration(calibration_runs, SEEDS[0])
    tokens = list(calibration.client_tokens)
    occupied = np.array([bool(r.tokens) for r in calibration_runs])
    counts = {tok: calibration.client_counts[tok][occupied] for tok in tokens}
    per_session = {"messages": counts, "clients": {tok: (n > 0).astype(int) for tok, n in counts.items()}}
    return calibration_runs, held_out, tokens, per_session


def measured(traffic: Traffic, load: Load, scale: Scale, tails: Tails, scorer: Scorer, tokens: list) -> dict:
    """Each stream's messages on a timeline, with each signature's value at them, their count
    over the past hour, and the value read on both scales."""
    out = {}
    for signature in SIGNATURES:
        for tok in tokens:
            stream = traffic.stream(signature[0], tok)
            values = value(signature, tok, stream, load, tails, scorer)
            out[(signature, tok)] = {"when": stream[0], "value": values, "count": counted(stream, stream[0]).astype(np.int32),
                                     "p": scale.p(signature, tok, values), "setting": scale.setting(signature, tok, values)}
    return out


def run(seeds: tuple, loads: tuple, sizes: int | None = None) -> dict:
    """The record of E13 over the held-out timelines of `seeds`. `sizes` keeps only that many
    sizes of each family, spread over its grid, for a short run."""
    calibration_runs, held_out, tokens, per_session = inputs()
    recordings = {name: recorded_clients(name) for name in SWARM_TOKEN}
    keys = [(signature, tok) for signature in SIGNATURES for tok in tokens]
    out: dict = {"seeds": list(seeds), "calibration_timelines": TIMELINES, "loads": {}}

    for rate in loads:
        began = time.time()
        tails, scorer = Tails(per_session), Scorer({})
        hourly = {key: np.full((TIMELINES, SCORED_HOURS), np.nan) for key in keys}
        for k in range(TIMELINES):
            practice = legitimate(calibration_runs, rate, random.Random(f"calibration-{k}-{rate}"), set(tokens))
            load = Load(np.array(practice.starts))
            for signature, tok in keys:
                stream = practice.stream(signature[0], tok)
                hourly[(signature, tok)][k] = extremes(signature, stream[0], value(signature, tok, stream, load, tails, scorer))
        scale = Scale(hourly)
        allowed = scale.hours // (7 * 24)
        at_most = lambda kind, signatures: loosest(np.minimum.reduce(
            [getattr(scale, kind)(s, tok, hourly[(s, tok)].ravel()) for s in signatures for tok in tokens]), allowed)
        from_calibration = {"min": at_most("p", SIGNATURES), **{name_of(s): at_most("setting", (s,)) for s in SIGNATURES}}
        del hourly

        quiets, timelines = [], []
        for seed in seeds:
            quiet = legitimate(held_out, rate, random.Random(f"{seed}-{rate}"), set(tokens))
            quiets.append(quiet)
            timelines.append(measured(quiet, Load(np.array(quiet.starts)), scale, tails, scorer, tokens))
        sums = []
        for held in timelines:
            moments = np.unique(np.concatenate([held[(SIGNATURES[0], tok)]["when"] for tok in tokens]))
            moments = moments[moments >= WARM_UP]
            sums.append((moments, Steps([(held[key]["when"], -np.log(held[key]["p"])) for key in keys])(moments)))
        level, sum_rate = within(lambda knob: sum(len(once_an_hour(when[-total <= knob])) for when, total in sums)
                                 / (len(sums) * SCORED_DAYS), np.concatenate([-total for _, total in sums]), BUDGET)
        level = -level

        systems, settings = {}, {}
        for s in SIGNATURES:
            for kind, label in (("setting", "single"), ("p", "p-value")):
                for share, part in ((1.0, ""), (0.25, ", a quarter")):
                    settings[(label, s, share)] = shared(timelines, (s,), kind, share * BUDGET, tokens)
                systems[f"{label}: {name_of(s)}"] = ((s, kind, settings[(label, s, 1.0)][0]),)
            others = tuple(o for o in SIGNATURES if o != s)
            settings[("without", s)] = shared(timelines, others, "p", BUDGET, tokens)
            systems[f"min without {name_of(s)}"] = tuple((o, "p", settings[("without", s)][0]) for o in others)
        systems["split"] = tuple((s, "setting", settings[("single", s, 0.25)][0]) for s in SIGNATURES)
        systems["p-value split"] = tuple((s, "p", settings[("p-value", s, 0.25)][0]) for s in SIGNATURES)
        settings["min"] = shared(timelines, SIGNATURES, "p", BUDGET, tokens)
        systems["min"] = tuple((s, "p", settings["min"][0]) for s in SIGNATURES)

        row = out["loads"][str(rate)] = {
            "legitimate_sessions_an_hour": [len(quiet.starts) / (HORIZON / HOUR) for quiet in quiets],
            "set_on_calibration": {
                name: {"setting": knob, "false_alarms_a_week": 7 * raised(
                    timelines, tuple((s, "p", knob) for s in SIGNATURES) if name == "min"
                    else tuple((s, "setting", knob) for s in SIGNATURES if name_of(s) == name), tokens)}
                for name, knob in from_calibration.items()},
            "systems": {**{name: {"parts": [{"signature": name_of(s), "scale": kind, "setting": knob} for s, kind, knob in parts],
                                  "false_alarms_a_week": 7 * raised(timelines, parts, tokens)} for name, parts in systems.items()},
                        "sum": {"level": level, "false_alarms_a_week": 7 * sum_rate}},
            "detected": {}, "smallest_size": {},
        }
        print(rate, "settings", round(time.time() - began), "s",
              {name: round(v["false_alarms_a_week"], 2) for name, v in row["systems"].items()},
              {name: round(v["false_alarms_a_week"], 2) for name, v in row["set_on_calibration"].items()}, flush=True)

        for family, (_, _, grid) in FAMILIES.items():
            grid = grid if sizes is None else grid[:: max(1, len(grid) // sizes)][:sizes]
            cells = row["detected"][family] = {name: {size: dict.fromkeys([*systems, "sum", "of"], 0) for size in grid}
                                               for name in SWARM_TOKEN}
            for size in grid:
                for seed, quiet, held in zip(seeds, quiets, timelines):
                    for name, hits in scan(quiet, held, placed(family, seed, rate, size, recordings), systems, level, scale,
                                           tails, scorer, tokens):
                        cells[name][size]["of"] += 1
                        for system, hit in hits.items():
                            cells[name][size][system] += hit
            row["smallest_size"][family] = {name: {system: smallest(by_size, system) for system in [*systems, "sum"]}
                                            for name, by_size in cells.items()}
            print(rate, family, {name: {s: found[s] for s in ("min", "split", "sum", *(f"single: {name_of(g)}" for g in SIGNATURES))}
                                 for name, found in row["smallest_size"][family].items()}, round(time.time() - began), "s", flush=True)
    return out


def marks(out: dict) -> dict:
    """The four marks of E13 and the decision on `sum`, from the record of a run."""
    cases = []
    for rate, row in out["loads"].items():
        for family, (_, _, grid) in FAMILIES.items():
            for name, found in row["smallest_size"][family].items():
                step = lambda system: len(grid) if found[system] is None else grid.index(found[system])
                cases.append({
                    "case": f"{name}, {family}, load {rate}",
                    "min": step("min"), "split": step("split"), "sum": step("sum"),
                    "best single": min(step(f"single: {name_of(s)}") for s in SIGNATURES),
                    "without": {name_of(s): step(f"min without {name_of(s)}") for s in SIGNATURES},
                })
    transfer = {rate: row["set_on_calibration"]["min"]["false_alarms_a_week"] for rate, row in out["loads"].items()}
    smaller = [c["case"] for c in cases if c["min"] < c["split"]]
    larger = [c["case"] for c in cases if c["min"] > c["split"]]
    behind = [c["case"] for c in cases if c["min"] > c["best single"] + 1]
    costly = [f"{c['case']}: {s}" for c in cases for s, without in c["without"].items() if c["min"] > without + 1]
    sum_smaller = [c["case"] for c in cases if c["sum"] < c["min"]]
    passed = {
        "1 the budget holds": all(v <= TRANSFER for v in transfer.values()),
        "2 no pattern is left behind": not behind,
        "3 min beats split": len(smaller) >= 3 and len(smaller) > len(larger),
        "4 adding a signature costs little": not costly,
    }
    return {"passed": passed, "all": all(passed.values()), "false_alarms_a_week_at_the_calibration_level": transfer,
            "more_than_a_step_behind_the_best_single": behind, "smaller_than_split": smaller, "larger_than_split": larger,
            "more_than_a_step_behind_min_without": costly, "sum_smaller_than_min": sum_smaller,
            "sum_joins": len(sum_smaller) >= 3, "steps": cases}


def check() -> None:
    """Compares each signature's value with the alerts of `system.py` on its timelines, at its
    settings for one false alarm a week."""
    calibration_runs, held_out, tokens, per_session = inputs()
    stored = json.loads((Path(__file__).parent / "system.json").read_text())
    for rate in LOADS:
        quiet = legitimate(held_out, rate, random.Random(f"3-{rate}"), set(tokens))
        load = Load(np.array(quiet.starts))
        practice = legitimate(calibration_runs, rate, random.Random(f"practice-{rate}"), set(tokens))
        tails, scorer = Tails(per_session), Scorer(per_session)
        differ = alerts = 0
        for signature in SIGNATURES:
            knob = stored[str(rate)]["budgets"]["one false alarm a week"]["pairs"][name_of(signature)]["setting"]
            for tok in tokens:
                stream = quiet.stream(signature[0], tok)
                values = value(signature, tok, stream, load, tails, scorer)
                if signature[1] == "cusum":
                    scorer.set_depths(signature[0], tok, practice.stream(signature[0], tok))
                    over = values >= scorer.depths[(signature[0], tok, knob)]
                else:
                    over = values <= knob
                mine = stream[0][(stream[0] >= WARM_UP) & over] if len(stream[0]) else stream[0]
                theirs = scorer.alerts(signature, knob, tok, stream, load)
                alerts += len(theirs)
                differ += len(np.setxor1d(mine, theirs))
        print(rate, "alerts of system.py", alerts, "moments that differ", differ, flush=True)


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    elif "--smoke" in sys.argv:
        found = run((3,), (0.5,), sizes=3)
        print(json.dumps(marks(found)["passed"]))
    else:
        found = run(SEEDS, LOADS)
        found["marks"] = marks(found)
        (Path(__file__).parent / "ensemble.json").write_text(json.dumps(found, indent=1, default=float))
        print(json.dumps({k: v for k, v in found["marks"].items() if k != "steps"}, indent=1))
