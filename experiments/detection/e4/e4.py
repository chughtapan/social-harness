"""E4: the control for load dependence. Arrivals at 50 sessions an hour with no swarms, S1 on
the booking request alone, with its threshold fixed at the value for 5 sessions an hour. Seed
4, the experiment's number."""

import json
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, HOUR, MINUTE, Calibration, pools  # noqa: E402

SEED, DAYS, TOKEN = 4, 500, "salon-booking.request"


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    threshold = calibration.s1_threshold(TOKEN, 5.0)
    rng = random.Random(SEED)
    horizon, at, stamps = DAYS * DAY, 0.0, []
    while True:
        at += rng.expovariate(50.0 / HOUR)
        if at >= horizon:
            break
        stamps += [at + offset for offset, tok, mine in rng.choice(held_out).items if mine and tok == TOKEN]
    times = np.sort(np.array(stamps))
    grid = np.arange(HOUR, horizon + 1, 10 * MINUTE)
    counts = np.searchsorted(times, grid, side="right") - np.searchsorted(times, grid - HOUR, side="right")
    share = float((counts >= threshold).mean())
    print(f"threshold fixed at {threshold}; {share:.1%} of {len(grid)} evaluations alert; needs more than half: "
          f"{'PASS' if share > 0.5 else 'FAIL'}")
    (Path(__file__).parent / "result.json").write_text(json.dumps(
        {"seed": SEED, "threshold": threshold, "evaluations": len(grid), "alert_share": share,
         "mean_hourly_count": float(counts.mean()), "pass": share > 0.5}, indent=1))


main()
