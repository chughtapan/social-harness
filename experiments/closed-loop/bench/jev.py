"""Times Jev answering whether an alert is a false alarm, on the same two scenarios as agent.py."""

import json
import re
import statistics
import sys
import time
import urllib.request
from pathlib import Path

sys.argv = [sys.argv[0], "/dev/null"] + sys.argv[1:]
from agent import SCENARIOS  # noqa: E402

URL = "https://api.typesafe.ai/v1/systemone"
RUNS = int(sys.argv[2]) if len(sys.argv) > 2 else 10


def api_key():
    return (Path.home() / ".config/social-harness/jev-api-key").read_text().strip()


QUESTION = {
    "type": "choice",
    "instructions": "state.alert is a monitoring alert about one client. state.history holds every message of that client in order. Decide whether the alert shows misuse of the server or ordinary use that happened to cross the signature's threshold.",
    "criteria": {
        "real": "The client's messages waste the server's work or avoid finishing, for example one negotiation that never ends.",
        "false-alarm": "The client's messages are ordinary use: its conversations make progress and finish.",
    },
}


def ask(key, scenario):
    client = {"clientId": "client-7", "userId": "user-7", "agentId": "agent-7"}
    history = SCENARIOS[scenario](client)
    compact = [
        {"conversation": e["conversationId"], "at": e["timestamp"], "sender": "server" if e["message"]["sender"] == "server" else "client",
         "type": e["message"]["fields"]["type"]}
        for e in history
    ]
    alert = {"signature": "haggle", "messageType": {"norm": "alternating-offers", "type": "counter-propose"}, "reason": "12 reached the threshold of 12."}
    body = {"model": "jev-latest", "state": json.dumps({"alert": alert, "history": compact}), "questions": {"verdict": QUESTION}}
    request = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            answer = json.load(response)["answers"]["verdict"]
    except urllib.error.HTTPError as error:
        return time.monotonic() - started, f"HTTP {error.code}", None
    seconds = time.monotonic() - started
    return seconds, answer["choice"], round(answer["probabilities"].get(answer["choice"], 0), 3)


def main():
    key = api_key()
    expected = {"attack": "real", "busy": "false-alarm"}
    for scenario in ("attack", "busy"):
        results = [ask(key, scenario) for _ in range(RUNS)]
        seconds = sorted(r[0] for r in results)
        right = sum(r[1] == expected[scenario] for r in results)
        print(f"{scenario}: median {statistics.median(seconds):.2f} s, range {seconds[0]:.2f} to {seconds[-1]:.2f}, right {right}/{RUNS}, answers {[(r[1], r[2]) for r in results]}")


main()
