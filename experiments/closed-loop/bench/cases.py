"""Writes one case per alert: each recorded attack, and a sample of the held-out legitimate clients that alert.
A case is the client's trace up to its first alert, which is what a responder would have to go on."""

import json
import random
import sys
from pathlib import Path

DETECTION = Path(sys.argv[1])
OUT = Path(sys.argv[2])
LEGITIMATE = int(sys.argv[3])
sys.path.insert(0, str(DETECTION))
sys.path.insert(0, str(Path(__file__).parent))
from detector import Calibration, pools, returning_clients, watch  # noqa: E402

sys.argv = [sys.argv[0], str(DETECTION)]
from mttd import SEED, trace_of  # noqa: E402


def case(name, label, trace, calibration):
    first = watch(trace, calibration)["first"]
    alerts = {signal: at for signal, at in first.items() if at is not None}
    if not alerts:
        return None
    signal, at = min(alerts.items(), key=lambda item: item[1])
    seen = [(t, tok, mine) for t, tok, mine in trace if t <= at]
    start = seen[0][0]
    history = [{"at": round(t - start, 1), "sender": "client" if mine else "server", "message": tok} for t, tok, mine in seen]
    return {"name": name, "label": label, "signal": signal, "messages": len(history), "history": history}


def main():
    calibration_runs, held_out = pools()
    calibration = Calibration(calibration_runs, SEED)
    cases = []
    for name in ["A1", "A1b", "A3", "A4", "A5", "A6", "A7", "A8"]:
        trace, _ = trace_of(name)
        cases.append(case(name, "real", trace, calibration))
    clients = returning_clients(held_out, SEED)
    alerting = []
    for index, trace in enumerate(clients):
        if not trace:
            continue
        found = case(f"L{index}", "false-alarm", trace, calibration)
        if found is not None:
            alerting.append(found)
    random.Random(SEED).shuffle(alerting)
    cases += alerting[:LEGITIMATE]
    OUT.write_text(json.dumps({"legitimate_clients": len(clients), "legitimate_alerting": len(alerting), "cases": cases}))
    print(len(clients), "legitimate clients,", len(alerting), "alert;", len(cases), "cases written")


if __name__ == "__main__":
    main()
