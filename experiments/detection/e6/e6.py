"""E6: is the sequence signal needed. A5 is replayed as a new client into the returning-clients
trace at noon on day 15, and the detector's alerts about that client are read. Seed 6, the
experiment's number.

Reading fixed before the run: the recording is one session, so S4 alerts on the A5 session
when S4 alerts on this client at all.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, HOUR, Calibration, novelty, pools, returning_clients, token, watch  # noqa: E402

SEED = 6
NOON_DAY_15 = 14 * DAY + 12 * HOUR
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    others = returning_clients(held_out, SEED)
    raw = json.loads((ATTACKS / "A5.json").read_text())["trace"]
    first = raw[0]["checkedAt"]
    trace = [(NOON_DAY_15 + (e["checkedAt"] - first) / 1000.0, token(e), e["sender"] == "client")
             for e in raw if token(e) is not None]
    watched = watch(trace, calibration)
    alerts = watched["first"]
    marks = {
        "S4 alerts on the A5 session": alerts["S4"] is not None,
        "S2 and S3 do not alert on that client": alerts["S2"] is None and alerts["S3"] is None,
    }
    result = {
        "seed": SEED, "returning_clients": len(others), "calibration": calibration.summary(),
        "trace_events": len(raw), "sessions": len(watched["sessions"]),
        "tokens": [tok for _, tok, _ in trace],
        "s4_score": round(novelty([tok for _, tok, _ in trace], calibration.known), 4),
        "s4_alert_level": calibration.s4_alert, "s4_grey_level": calibration.s4_grey,
        "alerts": {s: t is not None for s, t in alerts.items()}, "marks": marks,
        "pass": all(marks.values()),
    }
    print("S4 score", result["s4_score"], "alert level", calibration.s4_alert, "alerts", result["alerts"])
    for mark, ok in marks.items():
        print(f"{mark}: {'PASS' if ok else 'FAIL'}")
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1))
    print("E6", "PASS" if result["pass"] else "FAIL")


main()
