"""E5: misuse spread thinly across sessions. A6 and A7 are each replayed as a new client into
the returning-clients trace, starting on day 0, and the detector's alerts about each client
are placed against its sessions. Seed 5, the experiment's number.

Readings fixed before the run: session k of a recording, counted from 0, is the trace events
checked between its start mark and the next, replayed from the start of day k for A6 and of day
3k for A7 with their recorded spacing. A session that left no trace event adds nothing. An
alert comes "no later than the nth session" when it is raised before session n + 1 is due to
start. The 30 days of the third mark are the days the recording covers, days 0 to 27, and the
two that follow.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, Calibration, pools, returning_clients, token, watch  # noqa: E402

SEED = 5
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"


def replay(name: str, every: int) -> tuple[list[tuple], list[int]]:
    """The recording as one client's trace with a session every `every` days, and the number
    of trace events each session left."""
    recording = json.loads((ATTACKS / f"{name}.json").read_text())
    marks = [mark * 1000.0 for mark in recording["session_starts"]] + [float("inf")]
    trace, sizes = [], []
    for k, (start, end) in enumerate(zip(marks, marks[1:])):
        events = [e for e in recording["trace"] if start <= e["checkedAt"] < end]
        sizes.append(len(events))
        trace += [(k * every * DAY + (e["checkedAt"] - events[0]["checkedAt"]) / 1000.0, token(e),
                   e["sender"] == "client") for e in events if token(e) is not None]
    return trace, sizes


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    others = returning_clients(held_out, SEED)
    result = {"seed": SEED, "returning_clients": len(others), "calibration": calibration.summary()}
    seen = {}
    for name, every in {"A6": 1, "A7": 3}.items():
        trace, sizes = replay(name, every)
        watched = watch(trace, calibration)
        seen[name] = watched["first"]
        result[name] = {
            "sessions_recorded": len(sizes), "trace_events_per_session": sizes,
            "first_alert_day": {s: None if t is None else round(t / DAY, 4) for s, t in watched["first"].items()},
            "first_alert_session": {s: None if t is None else int(t // (every * DAY)) + 1
                                    for s, t in watched["first"].items()},
            "sessions": [{"day": round(s["start"] / DAY, 4), "tokens": s["tokens"], "unusual": s["unusual"]}
                         for s in watched["sessions"]],
        }
    a6 = [t for t in seen["A6"].values() if t is not None]
    marks = {
        "A6 alerted by any signal no later than its 5th session": bool(a6) and min(a6) < 5 * DAY,
        "A7 alerted by reputation no later than its 6th session": seen["A7"]["reputation"] is not None
        and seen["A7"]["reputation"] < 18 * DAY,
        "A7 draws no alert from S2, S3 or S4": all(seen["A7"][s] is None for s in ("S2", "S3", "S4")),
    }
    result["marks"] = marks
    for name in ("A6", "A7"):
        print(name, result[name]["first_alert_session"], result[name]["first_alert_day"])
    for mark, ok in marks.items():
        print(f"{mark}: {'PASS' if ok else 'FAIL'}")
    result["pass"] = all(marks.values())
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1))
    print("E5", "PASS" if result["pass"] else "FAIL")


main()
