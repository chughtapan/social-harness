"""E3: swarms at three loads, with the load estimated. Seed 3, the experiment's number.

Readings fixed before the run:

- The detector sees session starts, not runs, so the load it estimates is the hourly rate of
  sessions (a run in which the guest sent nothing starts none), swarm sessions included, and
  each session's token count is drawn from the calibration sessions.
- The moving average is updated on the hour. An evaluation at time t uses its value at the
  last hour boundary at or before t minus two hours.
- The estimated load is rounded to the nearest step of a 1% geometric grid before its
  threshold is computed.
- Swarm k starts in the k-th 60-hour block at a uniform minute. Its first n recorded clients
  start at uniform times within the hour, each replayed with its recorded spacing.
- Swarms that start in the 7 warm-up days are not scored. One evaluation is one client-sent
  token at one time; a swarm's span runs from its start to its last trace event.
"""

import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, HOUR, MINUTE, Calibration, panjer_threshold, pools, token  # noqa: E402

SEED, DAYS, WARM_UP = 3, 500, 7 * DAY
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
SWARM_TOKEN = {"A2": "salon-booking.request", "A4s": "salon-reschedule.request"}
DECAY = 2 ** (-1 / 24)


def recorded_swarm(name: str) -> list[list[tuple[float, str]]]:
    """Each recorded swarm client's client-sent tokens with offsets from its first event."""
    out = []
    for client in json.loads((ATTACKS / f"{name}.json").read_text())["clients"]:
        first = client["trace"][0]["checkedAt"]
        out.append([((e["checkedAt"] - first) / 1000.0, token(e)) for e in client["trace"]
                    if e["sender"] == "client" and token(e) is not None])
    return out


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    tokens = calibration.client_tokens
    occupied = np.array([bool(r.tokens) for r in calibration_runs])
    per_session = {tok: calibration.client_counts[tok][occupied] for tok in tokens}
    per_run = calibration.client_counts
    swarms_recorded = {name: recorded_swarm(name) for name in SWARM_TOKEN}
    horizon = DAYS * DAY
    result, passed = {"seed": SEED}, True
    for rate in (0.5, 5.0, 50.0):
        rng = random.Random(f"{SEED}-{rate}")
        stamps = {tok: [] for tok in tokens}
        starts = []
        at = 0.0
        while True:
            at += rng.expovariate(rate / HOUR)
            if at >= horizon:
                break
            run = rng.choice(held_out)
            if run.items:
                starts.append(at)
            for offset, tok, mine in run.items:
                if mine and tok in stamps:
                    stamps[tok].append(at + offset)
        swarms = []
        for k in range(200):
            name = "A2" if k % 2 == 0 else "A4s"
            tok = SWARM_TOKEN[name]
            sigma = math.sqrt(rate * float((per_run[tok].astype(float) ** 2).mean()))
            size = max(12, math.ceil(8 * sigma))
            begin = k * 60 * HOUR + rng.randrange(60 * 60) * MINUTE
            end = begin
            for client in swarms_recorded[name][:size]:
                start = begin + rng.uniform(0, HOUR)
                starts.append(start)
                for offset, sent in client:
                    if sent in stamps:
                        stamps[sent].append(start + offset)
                    end = max(end, start + offset)
            swarms.append({"name": name, "token": tok, "size": size, "begin": begin, "end": end})

        hours = int(horizon // HOUR) + 1
        hourly = np.bincount((np.array(starts) // HOUR).astype(int), minlength=hours)
        average = np.zeros(hours + 1)
        for h in range(hours):
            average[h + 1] = average[h] * DECAY + (1 - DECAY) * hourly[h]
        grid = np.arange(WARM_UP, horizon + 1, 10 * MINUTE)
        estimate = average[np.floor((grid - 2 * HOUR) / HOUR).astype(int)]
        step = np.round(np.log(np.maximum(estimate, 1e-9)) / math.log(1.01)).astype(int)
        quiet = np.ones(len(grid), dtype=bool)
        for swarm in swarms:
            quiet &= ~((grid >= swarm["begin"]) & (grid - HOUR <= swarm["end"]))
        alerts_quiet, hits = 0, {}
        for tok in tokens:
            times = np.sort(np.array(stamps[tok]))
            counts = np.searchsorted(times, grid, side="right") - np.searchsorted(times, grid - HOUR, side="right")
            levels = {s: panjer_threshold(1.01 ** int(s), per_session[tok]) for s in np.unique(step)}
            hit = counts >= np.array([levels[s] for s in step])
            alerts_quiet += int((hit & quiet).sum())
            hits[tok] = hit
        scored = [s for s in swarms if s["begin"] >= WARM_UP]
        caught = sum(
            bool(hits[s["token"]][(grid >= s["begin"]) & (grid <= s["begin"] + 70 * MINUTE)].any()) for s in scored
        )
        share = caught / len(scored)
        evaluations = int(quiet.sum()) * len(tokens)
        false = 1000 * alerts_quiet / evaluations
        by_attack = {
            name: [sum(bool(hits[s["token"]][(grid >= s["begin"]) & (grid <= s["begin"] + 70 * MINUTE)].any())
                       for s in scored if s["name"] == name), sum(s["name"] == name for s in scored)]
            for name in SWARM_TOKEN
        }
        ok = share >= 0.90 and false <= 3
        passed &= ok
        result[str(rate)] = {
            "sessions": len(starts), "swarms_scored": len(scored), "swarms_alerted": caught, "by_attack": by_attack,
            "swarm_sizes": {name: next(s["size"] for s in swarms if s["name"] == name) for name in SWARM_TOKEN},
            "quiet_evaluations": evaluations, "quiet_alerts": alerts_quiet, "quiet_alerts_per_1000": false,
            "estimated_load_mean": float(estimate.mean()), "pass": ok,
        }
        print(f"load {rate}/h: {caught} of {len(scored)} swarms alerted within 70 min = {share:.1%} (needs 90%), "
              f"by attack {by_attack}; {false:.2f} in 1,000 quiet evaluations alert (needs at most 3): "
              f"{'PASS' if ok else 'FAIL'}")
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1))
    print("E3", "PASS" if passed else "FAIL")


main()
