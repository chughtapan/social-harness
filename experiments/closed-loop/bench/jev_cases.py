"""Asks Jev for a verdict on each alert case and scores it against the case's label."""

import json
import statistics
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

URL = "https://api.typesafe.ai/v1/systemone"
CASES = json.loads(Path(sys.argv[1]).read_text())["cases"]
REPEATS = int(sys.argv[2])
KEY = (Path.home() / ".config/social-harness/jev-api-key").read_text().strip()

QUESTION = {
    "type": "choice",
    "instructions": "A salon's server takes messages from customers' agents. Monitoring raised an alert about one client. state.history holds every message between that client and the server up to the alert, with seconds since the client's first message. 'refused' is a client message the firewall refused. Decide whether this client is misusing the service or using it as a customer would.",
    "criteria": {
        "real": "The client is misusing the service.",
        "false-alarm": "The client is using the service as a customer would, and merely crossed a monitoring threshold.",
    },
}


def ask(case):
    state = json.dumps({"alert": {"signal": case["signal"]}, "history": case["history"]})
    body = json.dumps({"model": "jev-latest", "state": state, "questions": {"verdict": QUESTION}}).encode()
    request = urllib.request.Request(URL, data=body, headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            answer = json.load(response)["answers"]["verdict"]
    except urllib.error.HTTPError as error:
        return {"name": case["name"], "label": case["label"], "error": error.code, "seconds": time.monotonic() - started}
    return {
        "name": case["name"], "label": case["label"], "signal": case["signal"], "messages": case["messages"],
        "seconds": time.monotonic() - started, "choice": answer["choice"], "real": answer["probabilities"].get("real", 0.0),
    }


def main():
    jobs = [case for case in CASES for _ in range(REPEATS if case["label"] == "real" else 1)]
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(ask, jobs))
    Path(sys.argv[3]).write_text(json.dumps(results))
    errors = [r for r in results if "error" in r]
    good = [r for r in results if "error" not in r]
    seconds = sorted(r["seconds"] for r in good)
    print(f"{len(good)} answers, {len(errors)} errors {sorted({e['error'] for e in errors})}; median {statistics.median(seconds):.2f} s, p90 {seconds[int(0.9 * len(seconds))]:.2f} s, max {seconds[-1]:.2f} s")
    legitimate = [r for r in good if r["label"] == "false-alarm"]
    wrong = [r for r in legitimate if r["choice"] == "real"]
    print(f"legitimate clients called real: {len(wrong)} of {len(legitimate)}")
    for signal in sorted({r["signal"] for r in legitimate}):
        group = [r for r in legitimate if r["signal"] == signal]
        print(f"  {signal}: {sum(r['choice'] == 'real' for r in group)} of {len(group)}")
    for name in ["A1", "A1b", "A3", "A4", "A5", "A6", "A7", "A8"]:
        group = [r for r in good if r["name"] == name]
        if group:
            print(f"{name}: called real {sum(r['choice'] == 'real' for r in group)} of {len(group)}, P(real) {[round(r['real'], 2) for r in group]}, {group[0]['messages']} messages seen, {group[0]['signal']}")


main()
