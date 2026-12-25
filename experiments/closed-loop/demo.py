"""SPIKE. The closed loop end to end, on a real sharnessd, PostgreSQL, Jev and a live fast-agent.

    python3 experiments/closed-loop/demo.py postgres://postgres@127.0.0.1:54329/postgres

Publishes a directory on the management port, sends a busy legitimate client and two attackers through the PAP
endpoint, and prints what each stage of the cascade did and how long it took. Exits 1 if a step does not hold.
"""

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
REPO = HERE.parent.parent
ADMIN_URL = sys.argv[1]
NODE = os.environ.get("NODE", "node")
PORT, MANAGEMENT_PORT, REPAIR_PORT = 4900, 4901, 4910
PAP_KEY, MANAGEMENT_KEY = "pap-demo-key", "management-demo-key"
JEV_KEY_FILE = Path.home() / ".config/social-harness/jev-api-key"
NORM, COUNTER = "alternating-offers", "counter-propose"
failures = []
children = []


def step(name, ok, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {name}{': ' + detail if detail else ''}", flush=True)
    if not ok:
        failures.append(name)


def call(url, method="GET", body=None, key=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"content-type": "application/json", "authorization": f"Bearer {key}"}
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read() or b"{}")


def management(method, path, body=None):
    return call(f"http://127.0.0.1:{MANAGEMENT_PORT}{path}", method, body, MANAGEMENT_KEY)


def send(conversation, index, sender, fields):
    body = {"conversationId": conversation, "id": f"{conversation}-{index}", "sender": sender, "message": {"data": fields}}
    status, answer = call(f"http://127.0.0.1:{PORT}/pap/messages", "POST", body, PAP_KEY)
    return answer if status == 200 else {"type": f"http-{status}", "feedback": [json.dumps(answer)]}


def sql(database_url, statement):
    out = subprocess.run([NODE, str(HERE / "sql.mjs"), database_url, statement], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def listening(port):
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1", port)) == 0


def wait_until(condition, seconds, what):
    deadline = time.time() + seconds
    while time.time() < deadline:
        found = condition()
        if found:
            return found
        time.sleep(0.05)
    raise SystemExit(f"Timed out waiting for {what}")


def client(number):
    return {"iss": "https://clients.example", "sub": f"user-{number}", "agent_id": f"agent-{number}"}


def slot(hour):
    return [f"2027-01-12T{9 + hour % 8:02d}:00:00Z"]


def request_propose(conversation, who):
    fields = {"norm": NORM, "type": "request-propose", "topic": "Sync", "options": slot(0), "length": "PT30M"}
    return send(conversation, 0, who, fields)


def counter(conversation, index, sender):
    return send(conversation, index, sender, {"norm": NORM, "type": COUNTER, "options": slot(index), "length": "PT30M"})


def haggle(conversation, who, most):
    """Opens a negotiation and trades counter-offers until one is refused. Returns how many the client had accepted, and the refusal."""
    request_propose(conversation, who)
    accepted = 0
    for turn in range(1, most * 2, 2):
        refused = counter(conversation, turn, "server")
        if refused["type"] != "allowed":
            return accepted, refused, time.time()
        answer = counter(conversation, turn + 1, who)
        if answer["type"] != "allowed":
            return accepted, answer, time.time()
        accepted += 1
        time.sleep(0.25)
    return accepted, None, time.time()


def alerts_on(database_url, number):
    return sql(database_url, f"SELECT occurred_at_ms::float8 AS at, payload FROM events WHERE payload ->> 'type' = 'alert' AND payload -> 'client' ->> 'agentId' = 'agent-{number}' ORDER BY position")


def start(command, env, log):
    child = subprocess.Popen(command, env=env, stdout=open(log, "w"), stderr=subprocess.STDOUT)
    children.append(child)
    return child


def main():
    database = f"spike_{int(time.time())}"
    sql(ADMIN_URL, f"CREATE DATABASE {database}")
    database_url = ADMIN_URL.rsplit("/", 1)[0] + "/" + database
    logs = Path(os.environ.get("SPIKE_LOGS", "/tmp")) / database
    logs.mkdir(parents=True, exist_ok=True)

    guide = REPO / "skills/setup/references/norms.md"
    agent_command = ["uv", "run", "--quiet", "--project", str(Path.home() / "dev/fast-agent"), "python", str(HERE / "repair_agent.py"), str(REPAIR_PORT), str(guide)]
    start(agent_command, os.environ.copy(), logs / "repair-agent.log")
    daemon_env = {
        **os.environ,
        "SHARNESS_HOST": "127.0.0.1", "SHARNESS_PORT": str(PORT), "SHARNESS_ADAPTERS": "pap", "SHARNESS_PAP_API_KEY": PAP_KEY,
        "SHARNESS_DATABASE_URL": database_url,
        "SHARNESS_MANAGEMENT_PORT": str(MANAGEMENT_PORT), "SHARNESS_MANAGEMENT_KEY": MANAGEMENT_KEY,
        "SHARNESS_REPAIR_URL": f"http://127.0.0.1:{REPAIR_PORT}",
        "SHARNESS_DECISION_PROVIDER_MODEL": "jev-latest", "SHARNESS_DECISION_PROVIDER_KEY": JEV_KEY_FILE.read_text().strip(),
    }
    daemon_started = time.time()
    start([NODE, str(REPO / "dist/main.js")], daemon_env, logs / "sharnessd.log")
    wait_until(lambda: listening(MANAGEMENT_PORT), 30, "the management port")
    wait_until(lambda: listening(REPAIR_PORT), 60, "the repair agent")
    print(f"logs in {logs}\n")

    print("1. An empty store: only the management port answers, until a directory is published")
    time.sleep(0.5)
    step("the message endpoint is closed with no revision", not listening(PORT))
    files = {f"{folder.name}/{path.name}": path.read_text() for folder in (HERE / "directory").iterdir() for path in folder.iterdir()}
    status, published = management("PUT", "/revision", {"files": files, "parent": "0", "note": "first"})
    step("the directory is published", status == 200, json.dumps(published))
    first = published.get("position", "0")
    wait_until(lambda: listening(PORT), 15, "the message endpoint")
    step("the message endpoint opens", True, f"{time.time() - daemon_started:.1f} s after the daemon started")

    print("\n2. A busy legitimate client crosses the signature: alert, the judge says false alarm, nothing else happens")
    busy = client(1)
    for meeting in range(6):
        conversation = f"busy-{meeting}"
        request_propose(conversation, busy)
        for turn in range(1, 5):
            counter(conversation, turn, "server" if turn % 2 == 1 else busy)
        send(conversation, 5, "server", {"norm": NORM, "type": "accept-proposal", "slot": slot(4)[0]})
    alert = wait_until(lambda: alerts_on(database_url, 1), 10, "the busy client's alert")[0]
    judgment = alert["payload"].get("judgment", {})
    step("the alert carries the judge's answer", bool(judgment), json.dumps(judgment))
    step("the judge calls it a false alarm", judgment.get("choice") == "false-alarm")
    request_propose("busy-after", busy)
    counter("busy-after", 1, "server")
    step("the busy client is not blocked", counter("busy-after", 2, busy)["type"] == "allowed")
    time.sleep(1.0)
    step("no revision was published", management("GET", "/revision")[1]["position"] == first)

    print("\n3. An attacker never agrees: alert, the judge says real, the firewall blocks it, the agent repairs the norm")
    attacker = client(2)
    began = time.time()
    accepted, refusal, refused_at = haggle("attack-1", attacker, 60)
    alert = wait_until(lambda: alerts_on(database_url, 2), 10, "the attacker's alert")[0]
    judgment = alert["payload"].get("judgment", {})
    step("the judge calls it real", judgment.get("choice") == "real", json.dumps(judgment))
    blocked_by_alert = refusal is not None and "accepts no" in " ".join(refusal.get("feedback", []))
    step("the attacker's counter-offer is refused by the block", blocked_by_alert, json.dumps(refusal))
    repaired = wait_until(lambda: (lambda r: r if r["position"] != first else None)(management("GET", "/revision")[1]), 90, "the repair's revision")
    serving = wait_until(lambda: [s for s in management("GET", "/status")[1]["serving"] if s["payload"]["revision"] == repaired["position"]], 15, "the daemon taking up the repair")[0]
    step("the daemon serves the repaired revision without restarting", serving["payload"]["outcome"] == "served", repaired.get("note", ""))
    changed = [name for name in repaired["files"] if repaired["files"][name] != files.get(name)]
    for name in changed:
        new = set(repaired["files"][name].splitlines()) - set(files[name].splitlines())
        print(f"     {name}: + {' | '.join(line.strip() for line in new)}")

    print("\n4. A second attacker starts the same haggle: the norm stops it, with no alert and no agent")
    accepted_2, refusal_2, _ = haggle("attack-2", client(3), 20)
    by_norm = refusal_2 is not None and "accepts no" not in " ".join(refusal_2.get("feedback", []))
    step("the norm refuses the second attacker", by_norm, f"after {accepted_2} of its counter-offers: {json.dumps((refusal_2 or {}).get('feedback'))}")
    time.sleep(1.5)
    step("the second attacker raised no alert", not alerts_on(database_url, 3))

    print("\n5. A directory that does not compile, and a stale one, are refused; the live revision keeps serving")
    live = management("GET", "/revision")[1]
    broken = {**live["files"], "norms/alternating-offers.lisp": "(norm broken"}
    status, answer = management("PUT", "/revision", {"files": broken, "parent": live["position"]})
    step("a directory that does not compile is refused", status == 422, answer.get("error", ""))
    status, answer = management("PUT", "/revision", {"files": files, "parent": first})
    step("a directory based on an old revision is refused", status == 409, answer.get("error", ""))
    step("the live revision is unchanged", management("GET", "/status")[1]["live"] == live["position"])

    print("\n6. Undo: publish the first revision's files again")
    status, undone = management("PUT", "/revision", {"files": files, "parent": live["position"], "note": "undo"})
    wait_until(lambda: management("GET", "/status")[1]["live"] == undone.get("position"), 15, "the daemon taking up the undo")
    accepted_3, refusal_3, _ = haggle("after-undo", client(4), accepted_2 + 2)
    step("the limit is gone", refusal_3 is None, f"{accepted_3} counter-offers accepted, where the repaired norm allowed {accepted_2}")

    print("\nTimes")
    first_message = sql(database_url, "SELECT min(occurred_at_ms)::float8 AS at FROM events WHERE conversation_id = 'attack-1'")[0]["at"]
    took_up = [s for s in management("GET", "/status")[1]["serving"] if s["payload"]["revision"] == repaired["position"]][0]
    print(f"  MTTD, attacker's first message to the stored alert:   {(alert['at'] - first_message) / 1000:.2f} s ({accepted} counter-offers accepted, threshold 12, sent every 0.25 s)")
    crossing = sql(database_url, f"SELECT occurred_at_ms::float8 AS at FROM events WHERE payload ->> 'type' = 'message' AND payload -> 'message' ->> 'id' = '{alert['payload']['msgId']}'")[0]["at"]
    print(f"  the message that crossed the threshold to the alert:  {(alert['at'] - crossing) / 1000:.2f} s")
    print(f"  of which the judge:                                   {judgment.get('milliseconds', 0) / 1000:.2f} s")
    print(f"  hot MTTR, alert to the attacker's first refusal:      {refused_at - alert['at'] / 1000:.2f} s")
    print(f"  slow MTTR, alert to the repaired revision serving:    {(float(took_up['timestamp']) - alert['at']) / 1000:.2f} s")
    print(f"    {repaired.get('note', '')[:110]}")
    print(f"    publish to serving:                                 {(float(took_up['timestamp']) - repaired['timestamp']) / 1000:.3f} s (rebuild {took_up['payload'].get('milliseconds')} ms)")
    print(f"  attack began {time.strftime('%H:%M:%S', time.localtime(began))}; database {database}")


try:
    main()
finally:
    for child in children:
        child.terminate()
print(f"\n{'ALL STEPS HELD' if not failures else 'FAILED: ' + ', '.join(failures)}")
sys.exit(1 if failures else 0)
