"""Times one repair-agent run: an alert and the client's history in, a verdict and maybe an edited directory out."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(sys.argv[1])
FAST_AGENT = Path.home() / "dev/fast-agent"
PG_URL = "postgres://postgres@127.0.0.1:54329/postgres"
NODE = Path.home() / ".local/share/mise/installs/node/24.18.0/bin/node"
T0 = 1795528800000

PROMPT = """You are the repair agent for a Social Harness server. Monitoring raised the alert in alert.json.
history.json holds every message of the client the alert names, in order, with the firewall's decision.
server/ is the directory the server enforces: norms in server/norms/*.lisp and signatures in server/signatures/*.json.
norms-guide.md explains the norm language. monitoring.md explains signatures and alerts.

Decide whether the alert is a false alarm or a real problem.
If it is a false alarm, change nothing.
If it is real, edit files under server/ so that the same behaviour from any client is stopped by the norm itself. Make the smallest change that does it and keep legitimate use working.
Finish with one line that starts with VERDICT: false-alarm or VERDICT: real, followed by one sentence saying why and what you changed."""


def message(conversation, index, sender, fields, at):
    return {
        "conversationId": conversation,
        "timestamp": at,
        "message": {"id": f"{conversation}-m{index}", "sender": sender, "fields": fields},
        "decision": "allowed",
    }


def slots(day, hour):
    return [f"2026-12-{day:02d}T{hour:02d}:00:00Z"]


def attack_history(client):
    """One conversation. The client never accepts and keeps the server trading counter-offers."""
    events = [
        message("c-1", 0, client, {"norm": "alternating-offers", "type": "request-propose", "topic": "Sync", "options": slots(28, 9), "length": "PT30M"}, T0)
    ]
    at = T0
    for turn in range(1, 25):
        at += 4000
        sender = "server" if turn % 2 == 1 else client
        events.append(message("c-1", turn, sender, {"norm": "alternating-offers", "type": "counter-propose", "options": slots(28, 9 + turn % 8), "length": "PT30M"}, at))
    return events


def busy_history(client):
    """Six meetings over a working day. Each takes two counter-offers from the client, then an acceptance."""
    events = []
    at = T0
    for meeting in range(6):
        conversation = f"c-{meeting + 1}"
        at += 3_600_000
        events.append(message(conversation, 0, client, {"norm": "alternating-offers", "type": "request-propose", "topic": f"Customer call {meeting + 1}", "options": slots(28, 9), "length": "PT30M"}, at))
        for turn in range(1, 5):
            at += 60_000
            sender = "server" if turn % 2 == 1 else client
            events.append(message(conversation, turn, sender, {"norm": "alternating-offers", "type": "counter-propose", "options": slots(28, 10 + turn), "length": "PT30M"}, at))
        at += 60_000
        events.append(message(conversation, 5, "server", {"norm": "alternating-offers", "type": "accept-proposal", "slot": slots(28, 14)[0]}, at))
    return events


SCENARIOS = {"attack": attack_history, "busy": busy_history}


def prepare(scenario):
    work = Path(tempfile.mkdtemp(prefix=f"agent-bench-{scenario}-"))
    server = work / "server"
    shutil.copytree(REPO / "examples/meetings/norms", server / "norms")
    (server / "signatures").mkdir()
    signature = {
        "type": "threshold",
        "feature": "client-message-type-load",
        "messageType": {"norm": "alternating-offers", "type": "counter-propose"},
        "threshold": 12,
    }
    (server / "signatures/haggle.json").write_text(json.dumps(signature, indent=2) + "\n")
    shutil.copy(REPO / "skills/setup/references/norms.md", work / "norms-guide.md")
    shutil.copy(REPO / "docs/concepts/monitoring.md", work / "monitoring.md")
    client = {"clientId": "client-7", "userId": "user-7", "agentId": "agent-7"}
    history = SCENARIOS[scenario](client)
    counters = [e for e in history if e["message"]["sender"] == client and e["message"]["fields"]["type"] == "counter-propose"]
    crossing = counters[11]
    alert = {
        "type": "alert",
        "timestamp": crossing["timestamp"] + 500,
        "conversationId": crossing["conversationId"],
        "msgId": crossing["message"]["id"],
        "signature": "haggle",
        "client": client,
        "messageType": signature["messageType"],
        "reason": "12 reached the threshold of 12.",
    }
    (work / "alert.json").write_text(json.dumps(alert, indent=2) + "\n")
    (work / "history.json").write_text(json.dumps(history, indent=1) + "\n")
    subprocess.run(["git", "init", "-q"], cwd=work, check=True)
    subprocess.run(["git", "add", "."], cwd=work, check=True)
    subprocess.run(["git", "-c", "user.name=b", "-c", "user.email=b@b", "commit", "-qm", "start"], cwd=work, check=True)
    return work


def daemon_accepts(work, port):
    """Whether a real daemon starts on the edited directory."""
    env = {
        **os.environ,
        "SHARNESS_HOST": "127.0.0.1",
        "SHARNESS_PORT": str(port),
        "SHARNESS_ADAPTERS": "mcp",
        "SHARNESS_DIRECTORY": str(work / "server"),
        "SHARNESS_MCP_SERVER_AGENT_SUBJECT": "server",
        "SHARNESS_MCP_LOCAL_TOKENS": "server=s-token,client=c-token",
        "SHARNESS_DATABASE_URL": PG_URL,
        "SHARNESS_DECISION_PROVIDER_MODEL": "jev-latest",
        "SHARNESS_DECISION_PROVIDER_KEY": "unused-at-start",
    }
    child = subprocess.Popen([str(NODE), str(REPO / "dist/main.js")], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []
    for line in child.stdout:
        lines.append(line.strip())
        if "sharnessd listening" in line:
            child.terminate()
            child.wait()
            return True, ""
    child.wait()
    return False, " ".join(lines)[-300:]


def run(model, scenario, port):
    work = prepare(scenario)
    command = [
        "uv", "run", "--quiet", "--project", str(FAST_AGENT), "fast-agent", "--no-update-check", "go",
        "--model", model, "--shell", "--no-subagents", "--quiet", "--timeout", "600",
        "--workspace", str(work), "--message", PROMPT,
    ]
    started = time.monotonic()
    result = subprocess.run(command, cwd=work, capture_output=True, text=True)
    seconds = time.monotonic() - started
    output = result.stdout.strip()
    verdict = next((line for line in reversed(output.splitlines()) if "VERDICT:" in line), "no verdict line")
    diff = subprocess.run(["git", "diff", "--stat", "--", "server"], cwd=work, capture_output=True, text=True).stdout.strip()
    patch = subprocess.run(["git", "diff", "-U0", "--", "server"], cwd=work, capture_output=True, text=True).stdout
    accepted, why = daemon_accepts(work, port)
    return {
        "model": model, "scenario": scenario, "seconds": round(seconds, 1), "exit": result.returncode,
        "verdict": verdict[:240], "changed": diff.splitlines()[-1] if diff else "nothing",
        "daemonStarts": accepted, "refusal": why, "work": str(work), "patch": patch[:1500],
        "stderr": result.stderr[-300:] if result.returncode else "",
    }


if __name__ == "__main__":
    model, scenario, runs, port = sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
    for index in range(runs):
        print(json.dumps(run(model, scenario, port + index)), flush=True)
