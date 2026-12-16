"""Scores the client count beside the count weighted by reputation against slow swarms, as
`slow.json`. It holds E12.

A system is a set of `system.py`'s features, each read by its cusum, that alerts when any of
them does. Every system may raise `BUDGET` false alarms a day in total, and each of its
features runs at the setting that raises the most false alarms without passing its share.
`plain` is the client count, the detector's pair for slow swarms. `with history` adds the
weighted count and halves the budget between the two, so the weighted count has to earn its
half.

Timelines, identities and swarm placements are drawn as `system.py` draws them, under the seeds
of `SEEDS`, and instances are pooled over the timelines. A swarm's clients start within
`SPREAD`, one swarm every `EVERY`, the two recordings in turn. Its clients are new to the
server, or each had an exchange end on the `AGED` days before. An attack is detected as in
`system.py`: by an alert, from its first message to an hour after its last, at a moment when
the same stream without the attack's events is under its depth."""

import json
import random
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, HOUR, MINUTE, Calibration, Recorded  # noqa: E402
from system import (  # noqa: E402
    AGED, HORIZON, POOL, SWARM_TOKEN, WARM_UP, WEIGHTED, Scorer, Traffic, identify, legitimate, merged, once_an_hour,
    recorded_clients, run_facts, stranger_units,
)

SEEDS = (12, 13)
BUDGET = 1 / 7
RATES = sorted({float(f"{r:.3g}") for r in np.geomspace(0.0005, 4.0, 200)})
"""The cusum settings tried: false alarms a day for each act."""
SIZES = (3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512)
SPREAD, EVERY = 12 * HOUR, 120 * HOUR
SYSTEMS = {
    "plain": (("clients", 1.0),),
    "with history": (("clients", 0.5), ("weighted", 0.5)),
    "history alone": (("weighted", 1.0),),
    "with history, 10% new": (("clients", 0.5), ("weighted, 10% new", 0.5)),
    "with history, 70% new": (("clients", 0.5), ("weighted, 70% new", 0.5)),
}
"""Each system's features and the share of the budget each may raise."""
FAMILIES = {"new": 0, "aged": AGED}
"""The days of good history a swarm's clients have, for each family of swarms."""
FEATURES = sorted({feature for parts in SYSTEMS.values() for feature, _ in parts})


def at_depth(when: np.ndarray, walk: np.ndarray, at: np.ndarray, depth: float) -> np.ndarray:
    """Whether a stream's cusum is at `depth` at each moment of `at`."""
    return np.concatenate([[0.0], walk])[np.searchsorted(when, at, side="right")] >= depth


def swarms(seed: int, rate: float, size: int, recordings: dict) -> list:
    """The swarms of one timeline, the same places for every size: whether each is past the
    warm-up, its recording's name, and each client's start and messages."""
    rng, made = random.Random(f"swarms-{seed}-{rate}"), []
    for k in range(int(HORIZON // EVERY)):
        name = list(SWARM_TOKEN)[k % len(SWARM_TOKEN)]
        begin = k * EVERY + rng.randrange(60 * 60) * MINUTE
        starts = [begin + rng.uniform(0, SPREAD) for _ in range(max(SIZES))][:size]
        if begin + SPREAD + HOUR < HORIZON:
            made.append((begin >= WARM_UP, name,
                         [(start, recordings[name][i % len(recordings[name])]) for i, start in enumerate(starts)]))
    return made


def smallest(by_size: dict, system: str) -> int | None:
    """The smallest size from which the system detects at least 90% of the instances at that
    size and at every larger one."""
    found = None
    for size in sorted(by_size, reverse=True):
        if by_size[size][system] < 0.9 * by_size[size]["of"]:
            break
        found = size
    return found


def main() -> None:
    pool = json.loads(POOL.read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text()) for e in ids]
    calibration_raw, held_raw = raw(pool["calibration"]), raw(pool["held_out"])
    calibration_runs, held_out = [Recorded(r) for r in calibration_raw], [Recorded(r) for r in held_raw]
    calibration_facts, held_facts = [run_facts(r["trace"]) for r in calibration_raw], [run_facts(r["trace"]) for r in held_raw]
    tokens = Calibration(calibration_runs, SEEDS[0]).client_tokens
    recordings = {name: recorded_clients(name) for name in SWARM_TOKEN}
    days = (HORIZON - WARM_UP) / DAY
    out: dict = {}

    for rate in (0.5, 5.0, 50.0):
        began = time.time()
        row = out[str(rate)] = {"timelines": {}, "detected": {
            family: {name: {size: dict.fromkeys([*SYSTEMS, "of"], 0) for size in SIZES} for name in SWARM_TOKEN}
            for family in FAMILIES}}
        for seed in SEEDS:
            quiet = legitimate(held_out, rate, random.Random(f"{seed}-{rate}"), set(tokens))
            practice = legitimate(calibration_runs, rate, random.Random(f"practice-{seed}-{rate}"), set(tokens))
            for feature in FEATURES:
                if feature in WEIGHTED:
                    new, prior = WEIGHTED[feature]
                    quiet.units[feature] = identify(quiet, held_facts, new, prior, rate,
                                                    random.Random(f"clients-{seed}-{rate}-{new}"))
                    practice.units[feature] = identify(practice, calibration_facts, new, prior, rate,
                                                       random.Random(f"practice-clients-{seed}-{rate}-{new}"))
            scorer = Scorer({})
            alone: dict = {}
            raised = {feature: dict.fromkeys(RATES, 0.0) for feature in FEATURES}
            for feature in FEATURES:
                for tok in tokens:
                    scorer.set_depths(feature, tok, practice.stream(feature, tok), RATES)
                    when = quiet.stream(feature, tok)[0]
                    walk = alone[(feature, tok)] = scorer.walk(quiet.stream(feature, tok)) if len(when) else when
                    by_depth: dict = {}
                    for knob in RATES:
                        depth = scorer.depths[(feature, tok, knob)]
                        if depth not in by_depth:
                            warm = when[when >= WARM_UP]
                            by_depth[depth] = len(once_an_hour(warm[at_depth(when, walk, warm, depth)])) / days
                        raised[feature][knob] += by_depth[depth]

            def setting(feature: str, share: float) -> float:
                within = [k for k in RATES if raised[feature][k] <= share * BUDGET]
                return max(within, key=lambda k: raised[feature][k]) if within else RATES[0]

            parts = {name: [(feature, setting(feature, share)) for feature, share in system]
                     for name, system in SYSTEMS.items()}
            row["timelines"][str(seed)] = {
                "legitimate_sessions_an_hour": len(quiet.starts) / (HORIZON / HOUR),
                "systems": {name: {
                    "false_alarms_a_day": sum(raised[feature][knob] for feature, knob in chosen),
                    "features": {feature: {"setting": knob, "false_alarms_a_day": raised[feature][knob]}
                                 for feature, knob in chosen}} for name, chosen in parts.items()},
            }
            for family, good_days in FAMILIES.items():
                for size in SIZES:
                    attacked, first, windows = Traffic(), [], []
                    for scored, name, clients in swarms(seed, rate, size, recordings):
                        sent = []
                        for start, items in clients:
                            attacked.add(start, items)
                            first.append(start)
                            sent += [start + offset for offset, _ in items]
                        if scored:
                            windows.append((name, min(sent), max(sent)))
                    attacked.units = {feature: np.array([stranger_units(at, good_days, WEIGHTED[feature][1]) for at in first])
                                      for feature in FEATURES if feature in WEIGHTED}
                    fresh: dict = {}
                    for detector in {d for chosen in parts.values() for d in chosen}:
                        feature, knob = detector
                        found = [np.array([])]
                        for tok in sorted(set(attacked.messages) & set(tokens)):
                            legit = quiet.stream(feature, tok)
                            when, weight = both = merged(legit, attacked.stream(feature, tok))
                            depth = scorer.depths[(feature, tok, knob)]
                            warm = when[when >= WARM_UP]
                            alerts = warm[at_depth(when, scorer.walk(both), warm, depth)]
                            found.append(alerts[~at_depth(legit[0], alone[(feature, tok)], alerts, depth)])
                        fresh[detector] = np.concatenate(found)
                    for name, begin, end in windows:
                        cell = row["detected"][family][name][size]
                        cell["of"] += 1
                        for system, chosen in parts.items():
                            alerts = np.concatenate([fresh[d] for d in chosen])
                            cell[system] += bool(((alerts >= begin) & (alerts <= end + HOUR)).any())
            print(rate, seed, {name: round(v["false_alarms_a_day"], 3) for name, v in row["timelines"][str(seed)]["systems"].items()},
                  round(time.time() - began), "s", flush=True)
        row["smallest_size"] = {family: {name: {system: smallest(sizes, system) for system in SYSTEMS}
                                         for name, sizes in kinds.items()} for family, kinds in row["detected"].items()}
        print(rate, row["smallest_size"], flush=True)

    (Path(__file__).parent / "slow.json").write_text(json.dumps(out, indent=1, default=float))


if __name__ == "__main__":
    main()
