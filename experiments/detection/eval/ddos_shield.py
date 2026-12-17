"""Scores DDoS-Shield's suspicion and its scheduler against the two swarms, as
`ddos_shield.json`. Outside the registered ladder.

DDoS-Shield (Ranjan, Swaminathan, Uysal and Knightly, INFOCOM 2006) gives every session a
suspicion between 0 and 1 and lets a scheduler in front of the server forward the requests of
the least suspicious sessions first. A session here is one conversation, a request is one
client message, and the paper's request class is the kind of message, `detector.token`'s act
or `refused`. The paper finds its classes by clustering requests on their processor cost, which
a check record does not hold, and in its bookstore they came out as the kinds of page.

`Profile` is the paper's offline phase over the calibration sessions.
- `arrivals`, the paper's A, holds the times between session starts at one load.
- `gaps`, its X_n, holds for each n the mean time between the requests of each session of
  exactly n requests. A length no calibration session has reads the nearest one that some has.
- `types`, its G_j, are the centres `session_types` finds: sessions as fractions of requests in
  each class, merged from single sessions by nearest centres, with the number of types where
  the index of Calinski and Harabasz, the paper's reference for the stopping rule, is greatest
  among 2 to `MOST_TYPES`.

Suspicion follows the paper's section IV. `Profile.seed` is 1 - P(A <= a) for a session that
starts a seconds after the one before. `Profile.request` is 1 - P(X_n <= m) for a mean gap m
over n requests, and 0 for one request, which has no gap. `Profile.workload` is the paper's
length distance product, n times the least Kullback-Leibler distance from the session to a
type, divided by `ceiling` and capped at 1. The paper asks only for a very large ceiling. Here
it is the greatest finite product among the calibration sessions, and `CEILINGS` scales it.
`net` is equation 8 with the paper's equal weights. The paper's second distance, the residue
factor, is undefined for a session that lacks any class of its type, which every short session
does, so it is not scored.

`shield` is the scheduler of section V with the paper's online rate: every `UPDATE` seconds
the service rate moves to `SMOOTH` of itself plus the rest of the sum, over open sessions
with no request at the server, of one minus suspicion times `Profile.throughput`, the 95th
percentile of a legitimate session's requests a second. Forwards draw on a credit that grows
at the service rate up to one request, a session has one request at the server at a time, and
its next request follows the reply by the recorded pause. The server answers in the recorded
time whatever the load, because the records hold no cost model, so the run measures what the
shield holds back and not what an overloaded server would do. The paper's fixed service rates
are set against its testbed's capacity and are not run.

Each trial is one hour at one load: held-out legitimate sessions arrive as E3's do and a swarm
of fresh clients starts at uniform moments in the hour. A session's final suspicion is scored
against the legitimate sessions of the same hours.

`--check` reproduces the paper's two distances for its Bernoulli example, recovers planted
session types, and runs the scheduler on a queue with a known order."""

import heapq
import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, HOUR, Recorded  # noqa: E402
from spamtracker import separation  # noqa: E402
from system import ATTACKS, POOL  # noqa: E402

OUT = Path(__file__).parent / "ddos_shield.json"
SWARMS = {"booking": "A2", "probe": "A4s"}
LOADS = (0.5, 5.0, 50.0)
SIZES = (6, 24, 96)
BETA = 0.5
MOST_TYPES = 20
TYPE_COUNTS = (2, 3, 4, 6, 8, 12, 20)
CEILINGS = (0.25, 1.0, 4.0)
SMOOTH, UPDATE = 0.3, 10.0
TRIALS, SCHEDULED, LAST = 1000, 200, 3 * HOUR
POLICIES = ("least suspicion first", "first come first served")


class Session:
    """One recorded conversation as DDoS-Shield sees it: the kind and the time of each client
    message, and for the scheduler the pause before each and the time the server took to
    answer it. The pause runs from the server's last message, or from the client's previous
    one where the server sent none between."""

    def __init__(self, run: Recorded):
        self.kinds, self.times, self.pauses, self.answers = [], [], [], []
        free = 0.0
        for at, kind, mine in run.items:
            if mine:
                self.kinds.append(kind)
                self.times.append(at)
                self.pauses.append(at - free)
                self.answers.append(0.0)
                free = at
            elif self.kinds:
                self.answers[-1] = at - self.times[-1]
                free = at


def session_types(rows: np.ndarray) -> tuple:
    """The Calinski-Harabasz index and the centres at each number of types up to `MOST_TYPES`,
    from centroid clustering that starts with every row as its own type."""
    points, counts = np.unique(rows.round(12), axis=0, return_counts=True)
    centres, sizes = points.astype(float), counts.astype(float)
    mean = (sizes[:, None] * centres).sum(axis=0) / sizes.sum()
    total = float((sizes[:, None] * (centres - mean) ** 2).sum())
    index, held = {}, {}
    while len(centres) > 1:
        count = len(centres)
        if count <= MOST_TYPES:
            between = float((sizes[:, None] * (centres - mean) ** 2).sum())
            within = total - between
            index[count] = (between / (count - 1)) / (within / (sizes.sum() - count)) if within > 1e-9 else math.inf
            held[count] = centres.copy()
        square = (centres ** 2).sum(axis=1)
        apart = square[:, None] + square[None, :] - 2 * centres @ centres.T
        np.fill_diagonal(apart, math.inf)
        one, other = np.unravel_index(int(np.argmin(apart)), apart.shape)
        centres[one] = (sizes[one] * centres[one] + sizes[other] * centres[other]) / (sizes[one] + sizes[other])
        sizes[one] += sizes[other]
        centres, sizes = np.delete(centres, other, axis=0), np.delete(sizes, other)
    return index, held


def distance(share: np.ndarray, kind: np.ndarray) -> float:
    """The paper's equation 1, in nats: infinite where the session holds a class its type lacks."""
    held = share > 0
    if np.any(kind[held] <= 0):
        return math.inf
    return float(np.sum(share[held] * np.log(share[held] / kind[held])))


class Profile:
    """Legitimate behaviour as the paper's offline phase takes it from sessions logged with
    no attack."""

    def __init__(self, sessions: list, kinds: list):
        self.columns = {kind: i for i, kind in enumerate(kinds)}
        self.index, self.held = session_types(np.array([self.shares(s.kinds) for s in sessions]))
        self.count = max((n for n in self.index if math.isfinite(self.index[n])), key=lambda n: self.index[n])
        self.types, self.ceiling, self.scale, self.products = self.held[self.count], 1.0, 1.0, {}
        products = [self.product(s.kinds) for s in sessions]
        self.ceiling = max(p for p in products if math.isfinite(p))
        self.gaps: dict = {}
        for s in sessions:
            if len(s.times) > 1:
                self.gaps.setdefault(len(s.times), []).append((s.times[-1] - s.times[0]) / (len(s.times) - 1))
        self.gaps = {n: np.sort(values) for n, values in self.gaps.items()}
        lasted = [(len(s.times), s.times[-1] + s.answers[-1] - s.times[0]) for s in sessions]
        self.throughput = float(np.percentile([n / seconds for n, seconds in lasted if seconds > 0], 95))
        self.arrivals = np.zeros(1)

    def shares(self, kinds: list) -> np.ndarray:
        row = np.zeros(len(self.columns))
        for kind in kinds:
            row[self.columns[kind]] += 1
        return row / len(kinds)

    def product(self, kinds: list) -> float:
        """The paper's equation 7 before it is scaled into 0 to 1."""
        key = (len(self.types), *kinds)
        if key not in self.products:
            share = self.shares(kinds)
            self.products[key] = len(kinds) * min(distance(share, kind) for kind in self.types)
        return self.products[key]

    def workload(self, kinds: list) -> float:
        return min(1.0, self.product(kinds) / (self.ceiling * self.scale))

    def request(self, times: list) -> float:
        if len(times) < 2:
            return 0.0
        known = self.gaps[min(self.gaps, key=lambda n: (abs(n - len(times)), n))]
        mean = (times[-1] - times[0]) / (len(times) - 1)
        return 1.0 - float(np.searchsorted(known, mean, side="right")) / len(known)

    def seed(self, since: float) -> float:
        return 1.0 - float(np.searchsorted(self.arrivals, since, side="right")) / len(self.arrivals)

    def net(self, seed: float, kinds: list, times: list) -> float:
        return seed * (BETA * self.workload(kinds) + (1 - BETA) * self.request(times))


def shield(profile: Profile, sessions: list, policy: str) -> tuple:
    """Runs the scheduler over `sessions`, each a start, a seed suspicion and a `Session`.
    Returns for each session the seconds each of its requests waited, with none for a request
    not forwarded by `LAST`, and the share of forwards made with another request waiting."""
    events = [(start, i, 0) for i, (start, _, _) in enumerate(sessions)]
    heapq.heapify(events)
    waited = [[None] * len(s.kinds) for _, _, s in sessions]
    seen: list = [[] for _ in sessions]
    suspicion, waiting, idle = {}, {}, set()
    clock, rate, credit, boundary, forwards, contested = 0.0, 0.0, 1.0, UPDATE, 0, 0
    while events or waiting:
        ready = clock + (1 - credit) / rate if waiting and rate > 0 else math.inf
        at = min(events[0][0] if events else math.inf, boundary, ready)
        if at > LAST:
            break
        credit, clock = min(1.0, credit + rate * (at - clock)), at
        if waiting and at == ready:
            order = (lambda i: (suspicion[i], waiting[i][0])) if policy == POLICIES[0] else (lambda i: waiting[i][0])
            chosen = min(waiting, key=order)
            arrived, number = waiting.pop(chosen)
            waited[chosen][number] = clock - arrived
            forwards, contested, credit = forwards + 1, contested + bool(waiting), 0.0
            heapq.heappush(events, (clock + sessions[chosen][2].answers[number], chosen, -(number + 1)))
        elif at == boundary:
            rate = SMOOTH * rate + (1 - SMOOTH) * profile.throughput * sum(1 - suspicion[i] for i in idle | set(waiting))
            boundary += UPDATE
        else:
            _, i, step = heapq.heappop(events)
            start, seed, session = sessions[i]
            if step >= 0:
                idle.discard(i)
                seen[i].append(clock)
                suspicion[i] = profile.net(seed, session.kinds[:step + 1], seen[i])
                waiting[i] = (clock, step)
            elif -step < len(session.kinds):
                idle.add(i)
                heapq.heappush(events, (clock + session.pauses[-step], i, -step))
    return waited, contested / max(forwards, 1)


def trial(rng: random.Random, legitimate: list, swarm: list, rate: float, size: int) -> tuple:
    """One hour: when the last session before it started, and each session's start, its
    recorded `Session` and whether it is the swarm's, in order of start."""
    starts, at = [], 0.0
    while True:
        at += rng.expovariate(rate / HOUR)
        if at >= HOUR:
            break
        starts.append((at, rng.choice(legitimate), False))
    order = rng.sample(range(len(swarm)), len(swarm))
    starts += [(rng.uniform(0, HOUR), swarm[order[i % len(order)]], True) for i in range(size)]
    return -rng.expovariate(rate / HOUR), sorted(starts, key=lambda one: one[0])


def seeded(profile: Profile, before: float, hour: list) -> list:
    """Each session of an hour with its seed suspicion, from the time since the session
    before it."""
    out = []
    for start, session, attack in hour:
        out.append((start, profile.seed(start - before), session, attack))
        before = start
    return out


def measures(spam: list, legitimate: list) -> dict:
    spam, legitimate = np.array(spam), np.array(legitimate)
    return {"mean_suspicion_swarm": float(spam.mean()), "mean_suspicion_legitimate": float(legitimate.mean()),
            **separation(spam, legitimate)}


def loaded(ids: list) -> list:
    return [Session(Recorded(json.loads((DATA / "runs" / f"{event}.json").read_text()))) for event in ids]


def run() -> dict:
    pool = json.loads(POOL.read_text())
    calibration, held_out = loaded(pool["calibration"]), loaded(pool["held_out"])
    swarms = {name: [Session(Recorded({"event": name, "trace": client["trace"]}))
                     for client in json.loads((ATTACKS / f"{recording}.json").read_text())["clients"]]
              for name, recording in SWARMS.items()}
    swarms = {name: [s for s in sessions if s.kinds] for name, sessions in swarms.items()}
    everyone = calibration + held_out + [s for sessions in swarms.values() for s in sessions]
    profile = Profile([s for s in calibration if s.kinds], sorted({kind for s in everyone for kind in s.kinds}))
    legitimate = [s for s in held_out if s.kinds]
    out: dict = {
        "calibration_sessions": sum(bool(s.kinds) for s in calibration), "legitimate_sessions": len(legitimate),
        "session_types": profile.count,
        "calinski_harabasz_index": {str(n): (round(v, 2) if math.isfinite(v) else None) for n, v in sorted(profile.index.items())},
        "types": [{kind: round(float(share), 3) for kind, i in profile.columns.items() if (share := centre[i]) >= 0.05}
                  for centre in profile.types],
        "ceiling_nats": profile.ceiling, "throughput_requests_a_second": profile.throughput,
        "calibration_sessions_by_requests": {str(n): len(v) for n, v in sorted(profile.gaps.items())},
        "without_a_timeline": {}, "by_number_of_types": {}, "in_an_hour": {}, "scheduler": {}}
    for name, swarm in swarms.items():
        out["without_a_timeline"][name] = {
            "workload": measures([profile.workload(s.kinds) for s in swarm], [profile.workload(s.kinds) for s in legitimate]),
            "request_arrival": measures([profile.request(s.times) for s in swarm], [profile.request(s.times) for s in legitimate]),
            "swarm_sessions_at_the_cap": float(np.mean([profile.workload(s.kinds) >= 1 for s in swarm])),
            "legitimate_sessions_at_the_cap": float(np.mean([profile.workload(s.kinds) >= 1 for s in legitimate]))}
        chosen = profile.types
        for count in TYPE_COUNTS:
            profile.types = profile.held[count]
            out["by_number_of_types"].setdefault(name, {})[str(count)] = separation(
                np.array([profile.product(s.kinds) for s in swarm]), np.array([profile.product(s.kinds) for s in legitimate]))["auc"]
        profile.types = chosen
    for load in LOADS:
        rng = random.Random(int(load * 10))
        profile.arrivals = np.sort([rng.expovariate(load * out["calibration_sessions"] / len(calibration) / HOUR) for _ in range(20000)])
        rate = load * len(legitimate) / len(held_out)
        for name, swarm in swarms.items():
            for size in SIZES:
                cell: dict = {}
                trials = [trial(random.Random(1000 * seed + size), legitimate, swarm, rate, size) for seed in range(TRIALS)]
                hours = [one for before, hour in trials for one in seeded(profile, before, hour)]
                cell["session_arrival"] = measures([seed for _, seed, _, attack in hours if attack],
                                                   [seed for _, seed, _, attack in hours if not attack])
                for scale in CEILINGS:
                    profile.scale = scale
                    nets = [(profile.net(seed, s.kinds, s.times), attack) for _, seed, s, attack in hours]
                    cell["net" if scale == 1 else f"net, ceiling times {scale}"] = measures(
                        [n for n, attack in nets if attack], [n for n, attack in nets if not attack])
                profile.scale = 1.0
                out["in_an_hour"][f"{name}, load {load}, {size} clients"] = cell
                out["scheduler"][f"{name}, load {load}, {size} clients"] = scheduled(profile, trials[:SCHEDULED])
    return out


def scheduled(profile: Profile, trials: list) -> dict:
    """What the shield does to the hours of `trials`: the mean seconds a request waits and the
    share never forwarded, for legitimate and swarm requests under each policy, and for the
    same legitimate sessions with no swarm."""
    cell: dict = {}
    for label, policy, attacked in [("no swarm", POLICIES[0], False), *[(p, p, True) for p in POLICIES]]:
        waits: dict = {False: [], True: []}
        shares = []
        for before, hour in trials:
            kept = seeded(profile, before, [one for one in hour if attacked or not one[2]])
            waited, share = shield(profile, [(start, seed, s) for start, seed, s, _ in kept], policy)
            shares.append(share)
            for (_, _, _, attack), row in zip(kept, waited):
                waits[attack] += row
        cell[label] = {"forwards_with_another_request_waiting": float(np.mean(shares))}
        for attack, who in ((False, "legitimate"), (True, "swarm")):
            if waits[attack]:
                done = [w for w in waits[attack] if w is not None]
                cell[label][who] = {"mean_wait_seconds": float(np.mean(done)) if done else None,
                                    "median_wait_seconds": float(np.median(done)) if done else None,
                                    "never_forwarded": 1 - len(done) / len(waits[attack])}
    return cell


def check() -> None:
    even = np.array([0.5, 0.5])
    assert round(distance(np.array([0.8, 0.2]), even), 3) == 0.193
    assert round(distance(np.array([0.9, 0.1]), even), 3) == 0.368
    assert distance(even, even) == 0.0
    rng = np.random.default_rng(0)
    planted = [np.array(p) for p in ([0.6, 0.2, 0.1, 0.05, 0.05], [0.05, 0.1, 0.6, 0.2, 0.05], [0.1, 0.05, 0.05, 0.2, 0.6])]
    rows = np.array([rng.multinomial(40, planted[i % 3]) / 40 for i in range(300)])
    index, held = session_types(rows)
    count = max(index, key=lambda n: index[n])
    assert count == 3, index
    assert all(min(np.abs(centre - p).max() for centre in held[3]) < 0.05 for p in planted)

    class Fixed:
        throughput = 1.0

        def net(self, seed, kinds, times):
            return seed

    calm, wild = Session.__new__(Session), Session.__new__(Session)
    for one in (calm, wild):
        one.kinds, one.times, one.pauses, one.answers = ["a"], [0.0], [0.0], [1.0]
    order = shield(Fixed(), [(0.0, 0.9, wild), (0.0, 0.1, calm), (0.0, 0.5, calm)], POLICIES[0])[0]
    assert order[1][0] < order[2][0] < order[0][0], order
    print("the paper's Bernoulli distances are 0.193 and 0.368, three planted session types come back as three, "
          "and least suspicion first forwards three waiting requests in order of suspicion")


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    else:
        result = run()
        OUT.write_text(json.dumps(result, indent=1) + "\n")
        print(json.dumps({key: result[key] for key in ("session_types", "calinski_harabasz_index", "ceiling_nats",
                                                         "throughput_requests_a_second", "without_a_timeline", "by_number_of_types")}, indent=1))
