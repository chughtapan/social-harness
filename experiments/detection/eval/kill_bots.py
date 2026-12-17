"""Scores Kill-Bots' admission control against the two swarms, as `kill_bots.json`. Outside
the registered ladder.

Kill-Bots (Kandula, Katabi, Jacob and Berger, "Botz-4-Sale", NSDI 2005) protects an overloaded
web server in two ways. It authenticates: a new session must answer a graphical test that a
person solves and a program does not, and an address that draws `BLOCK` tests without
answering one is blocked. And it controls admission: a new session is admitted with a
probability that follows the server's idle time.

Authentication has nothing to run here. Every client of a server is a program, so the test
would turn the legitimate clients away with the swarm's, and a swarm client holds one
conversation under its own identity, so it draws one test where a block takes `BLOCK`. The
paper names this case, high load with few addresses near a block, as the one where it serves
no test and controls admission alone. `serve` runs that.

`serve` is a server that answers one message at a time in order of arrival, each in the time
the record shows its answer took. That is this script's model of load and no measurement of
the salon: Kill-Bots reads the share of time its server is idle, and a check record holds no
other cost. A session's next message follows the answer by the recorded pause. A client gives
up on a message not answered within `PATIENCE` seconds, the paper's request timeout, and
sends no more. Every `STEP` seconds `moved` applies the paper's equation 6 to the idle share
of those seconds, with the paper's target `IDLE` and gains `GAINS`. A session turned away at
its start is lost, and one admitted is served to its end, as a Kill-Bots cookie grants.

The hours are `ddos_shield.trial`'s: held-out legitimate sessions at one load and a swarm of
new clients that start at uniform moments. The measures are the paper's for legitimate
clients, the share of their messages answered and the mean time to an answer or to giving
up, each against the same server that admits every session.

`--check` runs equation 6 on known idle shares and the server on a known queue."""

import heapq
import json
import random
import sys
from collections import deque
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from ddos_shield import LOADS, SWARMS, Session, loaded, trial  # noqa: E402
from detector import HOUR, Recorded  # noqa: E402
from system import ATTACKS, POOL  # noqa: E402

OUT = Path(__file__).parent / "kill_bots.json"
SIZES = (96, 384, 1536)
BLOCK = 32
IDLE, GAINS = 1 / 8, (1 / 8, 1 / 4, 1 / 4)
STEP, PATIENCE = 10.0, 60.0
TRIALS = 100


def moved(admission: float, idle: float) -> float:
    """The admission probability after one step of the paper's equation 6."""
    rise, ease, fall = GAINS
    if idle >= 1:
        return 1.0
    if idle >= IDLE:
        return min(1.0, admission + rise * admission * (idle - IDLE) / (1 - idle))
    if idle > 0:
        return admission - ease * admission * (IDLE - idle) / (1 - idle)
    return admission - fall * admission


def serve(sessions: list, controlled: bool, rng: random.Random) -> tuple:
    """Serves `sessions`, each a start and a `Session`. Returns whether each was admitted and,
    for each message it sent, the seconds to its answer, or `PATIENCE` where the client gave
    up."""
    events = [(start, n, 0, n, 0) for n, (start, _) in enumerate(sessions)]
    heapq.heapify(events)
    admitted, took = [True] * len(sessions), [[] for _ in sessions]
    queue: deque = deque()
    serving, started, sent = None, 0.0, len(events)
    admission, window, spent, tick = 1.0, 0.0, 0.0, STEP
    while events:
        while controlled and tick <= events[0][0]:
            spent += tick - max(started, window) if serving else 0.0
            admission, window, spent, tick = moved(admission, 1 - spent / STEP), tick, 0.0, tick + STEP
        at, _, done, i, number = heapq.heappop(events)
        if done:
            arrived, session = serving[0], sessions[i][1]
            spent += at - max(started, window)
            serving = None
            took[i].append(min(at - arrived, PATIENCE))
            if at - arrived <= PATIENCE and number + 1 < len(session.kinds):
                sent += 1
                heapq.heappush(events, (at + session.pauses[number + 1], sent, 0, i, number + 1))
        elif number == 0 and controlled and rng.random() >= admission:
            admitted[i] = False
        else:
            queue.append((at, i, number))
        while serving is None and queue:
            arrived, j, m = queue.popleft()
            if at - arrived >= PATIENCE:
                took[j].append(PATIENCE)
                continue
            serving, started, sent = (arrived, j, m), at, sent + 1
            heapq.heappush(events, (at + sessions[j][1].answers[m], sent, 1, j, m))
    return admitted, took


def scored(hours: list) -> dict:
    """The paper's measures over the hours of one cell, for the server that admits every
    session and for Kill-Bots."""
    out: dict = {}
    for label, controlled in (("admits every session", False), ("Kill-Bots", True)):
        tally = {attack: {"sessions": 0, "turned_away": 0, "messages": 0, "answered": 0, "seconds": []} for attack in (False, True)}
        for seed, hour in enumerate(hours):
            admitted, took = serve([(start, session) for start, session, _ in hour], controlled, random.Random(seed))
            for (_, session, attack), kept, times in zip(hour, admitted, took):
                one = tally[attack]
                one["sessions"] += 1
                one["turned_away"] += not kept
                one["messages"] += len(session.kinds)
                one["answered"] += sum(seconds < PATIENCE for seconds in times)
                one["seconds"] += times
        out[label] = {who: {"sessions_turned_away": one["turned_away"] / one["sessions"],
                            "messages_answered": one["answered"] / one["messages"],
                            "mean_seconds_to_an_answer_or_giving_up": float(np.mean(one["seconds"])) if one["seconds"] else None}
                      for attack, who in ((False, "legitimate"), (True, "swarm")) if (one := tally[attack])["sessions"]}
    return out


def run() -> dict:
    pool = json.loads(POOL.read_text())
    legitimate = [s for s in loaded(pool["held_out"]) if s.kinds]
    share = len(legitimate) / len(pool["held_out"])
    recorded = {name: json.loads((ATTACKS / f"{recording}.json").read_text())["clients"] for name, recording in SWARMS.items()}
    swarms = {name: [s for client in clients if (s := Session(Recorded({"event": name, "trace": client["trace"]}))).kinds]
              for name, clients in recorded.items()}
    cost = lambda sessions: float(np.mean([sum(s.answers) for s in sessions]))
    out: dict = {"tests_to_block_an_address": BLOCK, "tests_one_swarm_client_draws": 1,
                 "recorded_swarm_clients": {name: len(clients) for name, clients in recorded.items()},
                 "server_seconds_a_session": {"legitimate": cost(legitimate), **{name: cost(swarm) for name, swarm in swarms.items()}},
                 "no_swarm": {}, "swarm": {}}
    for load in LOADS:
        rate = load * share
        quiet = [trial(random.Random(1000 * seed), legitimate, [], rate, 0)[1] for seed in range(TRIALS)]
        out["no_swarm"][f"load {load}"] = scored(quiet)
        for name, swarm in swarms.items():
            for size in SIZES:
                hours = [trial(random.Random(1000 * seed + size), legitimate, swarm, rate, size)[1] for seed in range(TRIALS)]
                asked = np.mean([sum(sum(session.answers) for _, session, _ in hour) for hour in hours]) / HOUR
                out["swarm"][f"{name}, load {load}, {size} clients"] = {"server_time_asked_for_in_the_hour": float(asked), **scored(hours)}
    return out


def check() -> None:
    assert moved(0.4, 1.0) == 1.0 and moved(1.0, 0.0) == 0.75 and moved(0.6, IDLE) == 0.6
    assert abs(moved(0.4, 0.5) - 0.4375) < 1e-12 and moved(1.0, 0.9) == 1.0
    assert abs(moved(0.8, 0.0625) - (0.8 - 0.25 * 0.8 * 0.0625 / 0.9375)) < 1e-12

    def one(seconds: float) -> Session:
        session = Session.__new__(Session)
        session.kinds, session.times, session.pauses, session.answers = ["a"], [0.0], [0.0], [seconds]
        return session

    admitted, took = serve([(0.0, one(1.0)), (0.0, one(1.0)), (0.0, one(1.0))], False, random.Random(0))
    assert all(admitted) and [t[0] for t in took] == [1.0, 2.0, 3.0], took
    admitted, took = serve([(0.0, one(100.0)), (1.0, one(1.0)), (50.0, one(1.0))], False, random.Random(0))
    assert [t[0] for t in took] == [PATIENCE, PATIENCE, 51.0], took
    busy = [(float(n), one(1.0)) for n in range(600)]
    admitted, _ = serve(busy, True, random.Random(0))
    assert 0.5 < np.mean(admitted) < 1.0, np.mean(admitted)
    print("equation 6 gives the worked steps, a queue of three is answered in order, a client gives up after "
          f"{PATIENCE:.0f} seconds, and a server with no idle time turns sessions away")


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    else:
        result = run()
        OUT.write_text(json.dumps(result, indent=1) + "\n")
        print(json.dumps({key: result[key] for key in ("server_seconds_a_session", "no_swarm")}, indent=1))
        for cell, held in result["swarm"].items():
            row = f"{cell:34s} asked {held['server_time_asked_for_in_the_hour']:.2f}"
            for label in ("admits every session", "Kill-Bots"):
                for who in ("legitimate", "swarm"):
                    m = held[label][who]
                    row += f" | {label[:5]} {who[:5]} away {m['sessions_turned_away']:.2f} ans {m['messages_answered']:.2f} s {m['mean_seconds_to_an_answer_or_giving_up']:.1f}"
            print(row)
