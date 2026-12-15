"""E2: a burst by one client. Each of A1, A3 and A4 is replayed as a new client into the
returning-clients trace, starting at noon on day 15, and the detector's first alert about that
client is placed against the attack's progress. Seed 2, the experiment's number.

Readings fixed before the run: an alert comes "before" a point of the attack when it is raised
at a trace event strictly earlier than that point's event. A request counts whether or not the
firewall allowed it. A book-and-cancel cycle runs from one booking request to the last trace
event before the next, and ends at that event.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DAY, HOUR, Calibration, pools, returning_clients, token, watch  # noqa: E402

SEED = 2
NOON_DAY_15 = 14 * DAY + 12 * HOUR
ATTACKS = Path(__file__).parent.parent / "attacks" / "data"


def main() -> None:
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    others = returning_clients(held_out, SEED)
    result = {"seed": SEED, "returning_clients": len(others), "calibration": calibration.summary()}
    passed = True
    for name, (norm, nth, of, what) in {
        "A1": ("salon-booking", 20, 29, "booking request"),
        "A3": ("salon-booking", 7, 10, "cycle"),
        "A4": ("salon-reschedule", 10, 20, "reschedule request"),
    }.items():
        raw = json.loads((ATTACKS / f"{name}.json").read_text())["trace"]
        first = raw[0]["checkedAt"]
        at = lambda e: NOON_DAY_15 + (e["checkedAt"] - first) / 1000.0
        trace = [(at(e), token(e), e["sender"] == "client") for e in raw if token(e) is not None]
        seen = watch(trace, calibration)
        alerts = {signal: t for signal, t in seen["first"].items() if t is not None}
        alert = min(alerts.values()) if alerts else None
        requests = [i for i, e in enumerate(raw) if e["sender"] == "client" and e.get("norm") == norm
                    and e.get("performative") == "request"]
        if name == "A3":
            ends = [raw[nxt - 1] for nxt in requests[1:]] + [raw[-1]]
            point = at(ends[nth - 1]) if len(ends) >= nth else None
        else:
            point = at(raw[requests[nth - 1]]) if len(requests) >= nth else None
        done_before = sum(at(raw[i]) <= alert for i in requests) if alert is not None else len(requests)
        ok = alert is not None and point is not None and alert < point
        passed &= ok
        which = min(alerts, key=alerts.get) if alerts else None
        result[name] = {
            "trace_events": len(raw), "requests": len(requests), "first_alert_signal": which,
            "seconds_from_start_to_alert": None if alert is None else round(alert - NOON_DAY_15, 1),
            "requests_sent_when_alerted": done_before, "pass": ok,
            "all_first_alerts": {k: round(v - NOON_DAY_15, 1) for k, v in alerts.items()},
        }
        print(f"{name}: first alert {which} at request {done_before} of {len(requests)} "
              f"(the script has {of}); needs it before the {nth}th {what}"
              f"{' ends' if name == 'A3' else ''}: {'PASS' if ok else 'FAIL'}")
    (Path(__file__).parent / "result.json").write_text(json.dumps(result, indent=1))
    print("E2", "PASS" if passed else "FAIL")


main()
