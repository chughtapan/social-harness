"""Time to the first alert on each recorded attack, and what is left to stop for a given repair time."""

import json
import sys
from pathlib import Path

DETECTION = Path(sys.argv[1])
REPAIR_SECONDS = [float(x) for x in sys.argv[2:]]
sys.path.insert(0, str(DETECTION))
from detector import DAY, Calibration, pools, token, watch  # noqa: E402

SEED = 5
# Days between sessions when a recording of several sessions is replayed, as the write-up's E5 does for A6 and A7.
EVERY = {"A6": 1, "A7": 3, "A8": 1}


def trace_of(name):
    recording = json.loads((DETECTION / "attacks/data" / f"{name}.json").read_text())
    events = recording["trace"]
    marks = recording.get("session_starts") or []
    if name not in EVERY or not marks:
        first = events[0]["checkedAt"]
        return [((e["checkedAt"] - first) / 1000.0, token(e), e["sender"] == "client") for e in events if token(e) is not None], 1
    bounds = [m * 1000.0 for m in marks] + [float("inf")]
    trace = []
    for k, (start, end) in enumerate(zip(bounds, bounds[1:])):
        session = [e for e in events if start <= e["checkedAt"] < end]
        trace += [
            (k * EVERY[name] * DAY + (e["checkedAt"] - session[0]["checkedAt"]) / 1000.0, token(e), e["sender"] == "client")
            for e in session
            if token(e) is not None
        ]
    return trace, len(marks)


def main():
    calibration_runs, _ = pools()
    calibration = Calibration(calibration_runs, SEED)
    rows = []
    for name in ["A1", "A1b", "A3", "A4", "A5", "A6", "A7", "A8"]:
        trace, sessions = trace_of(name)
        first = watch(trace, calibration)["first"]
        alerts = {signal: at for signal, at in first.items() if at is not None}
        total = len(trace)
        row = {"attack": name, "messages": total, "sessions": sessions, "lasts_s": round(trace[-1][0], 1)}
        if not alerts:
            row["mttd_s"] = None
        else:
            signal, at = min(alerts.items(), key=lambda item: item[1])
            row["signal"] = signal
            row["mttd_s"] = round(at, 1)
            row["sent_by_alert"] = sum(t <= at for t, _, _ in trace)
            for repair in REPAIR_SECONDS:
                row[f"left_after_{int(repair)}s"] = sum(t > at + repair for t, _, _ in trace)
        rows.append(row)
    print(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main()
