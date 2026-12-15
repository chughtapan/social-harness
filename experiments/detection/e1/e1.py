"""E1: false alarms on legitimate traffic. Prints each pass mark's measured value and writes
result.json beside this file. Seed 1 throughout, the experiment's number."""

import json
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, HOUR, MINUTE, Calibration, novelty, pools, returning_clients, watch  # noqa: E402

SEED, RATE, DAYS = 1, 5.0, 500


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    result = {"seed": SEED, "calibration": calibration.summary()}

    rng = random.Random(SEED)
    horizon = DAYS * DAY
    times = {tok: [] for tok in calibration.client_tokens}
    unknown, at, sessions = 0, 0.0, 0
    while True:
        at += rng.expovariate(RATE / HOUR)
        if at >= horizon:
            break
        sessions += 1
        for offset, tok, mine in rng.choice(held_out).items:
            if mine:
                if tok in times:
                    times[tok].append(at + offset)
                else:
                    unknown += 1
    grid = np.arange(HOUR, horizon + 1, 10 * MINUTE)
    alerts, per_token = 0, {}
    any_alert = np.zeros(len(grid), dtype=bool)
    for tok, stamps in times.items():
        stamps = np.sort(np.array(stamps))
        counts = np.searchsorted(stamps, grid, side="right") - np.searchsorted(stamps, grid - HOUR, side="right")
        threshold = calibration.s1_threshold(tok, RATE)
        hit = counts >= threshold
        any_alert |= hit
        alerts += int(hit.sum())
        per_token[tok] = {"threshold": threshold, "alerts": int(hit.sum())}
    evaluations = len(grid) * len(times)
    s1 = 1000 * alerts / evaluations
    result["S1"] = {"sessions": sessions, "evaluations": evaluations, "alerts": alerts, "per_1000": s1,
                    "times_with_any_alert_per_1000": 1000 * float(any_alert.mean()),
                    "client_tokens_unseen_in_calibration": unknown, "per_token": per_token}
    print(f"S1: {alerts} of {evaluations} evaluations alert = {s1:.2f} in 1,000; needs at most 2: "
          f"{'PASS' if s1 <= 2 else 'FAIL'}")

    clients = returning_clients(held_out, SEED)
    seen = [watch(trace, calibration) for trace in clients]
    share = lambda signal: sum(w["first"][signal] is not None for w in seen) / len(clients)
    for signal, most in (("S2", 0.08), ("S3", 0.25)):
        print(f"{signal}: {share(signal):.2%} of clients ever alert; needs at most {most:.0%}: "
              f"{'PASS' if share(signal) <= most else 'FAIL'}")
    s4 = sum(bool(r.tokens) and novelty(r.tokens, calibration.known) > calibration.s4_alert for r in held_out)
    print(f"S4: {s4} of {len(held_out)} held-out sessions alert; needs at most 18: {'PASS' if s4 <= 18 else 'FAIL'}")
    print(f"Reputation: {share('reputation'):.2%} of clients ever alert; needs at most 12%: "
          f"{'PASS' if share('reputation') <= 0.12 else 'FAIL'}")
    all_sessions = [s for w in seen for s in w["sessions"]]
    result.update({
        "S2": share("S2"), "S3": share("S3"), "S4": s4, "reputation": share("reputation"),
        "returning": {"clients": len(clients), "clients_with_a_session": sum(bool(w["sessions"]) for w in seen),
                      "sessions": len(all_sessions),
                      "unusual_share": sum(s["unusual"] for s in all_sessions) / len(all_sessions),
                      "S4_in_trace": share("S4")},
    })
    print("theta0", round(calibration.theta0, 4), "| unusual share in the trace",
          round(result["returning"]["unusual_share"], 4), "| S4 levels", calibration.s4_alert, calibration.s4_grey)
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1))


main()
