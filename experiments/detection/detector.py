"""The detector of the registered document: tokens, calibration of the four signals and of
reputation from the calibration sessions, the synthesized traffic of W3, and the detector's
pass over one client's trace. No model runs here.

Readings fixed before E1 ran, where the registered text leaves room:

- A session is trace events, so a run in which the guest sent nothing leaves no session. Such
  runs stay in the pools that sessions are drawn from: a draw of one adds no events.
- S3 counts a token over the client's trace events of the trailing 7 days. Its baseline takes,
  per simulated client, the largest such count the client ever reaches.
- S4 raises an alert when a session's score exceeds the alert level, and reaches grey when it
  exceeds the grey level.
- One S1 evaluation is one client-sent token at one evaluation time.
"""

from __future__ import annotations

import json
import math
import random
from collections import Counter
from pathlib import Path

import numpy as np

DATA = Path(__file__).parent / "e0" / "data"
MINUTE, HOUR, DAY = 60.0, 3600.0, 86400.0
GAP = 30 * MINUTE
WEEK = 7 * DAY
RETURN_DAYS = 30
S2_ALERT, S2_GREY = 4, 3
THETA1, P_DETECT, P_FALSE = 0.8, 0.99, 0.05
BOUND = math.log(P_DETECT / P_FALSE)
START, END = "^", "$"


def token(event: dict) -> str | None:
    """`norm.performative` for an allowed act of either side, `refused` for a client message
    the firewall refused, and nothing for a refused server message."""
    if event["decision"] == "allowed":
        return f"{event.get('norm')}.{event.get('performative')}"
    return "refused" if event["sender"] == "client" else None


class Recorded:
    """One collected run as replayed: each token with its offset in seconds from the run's
    first trace event and whether the client sent it."""

    def __init__(self, run: dict):
        self.event = run["event"]
        first = run["trace"][0]["checkedAt"] if run["trace"] else 0
        self.items = [
            ((e["checkedAt"] - first) / 1000.0, token(e), e["sender"] == "client")
            for e in run["trace"]
            if token(e) is not None
        ]
        self.tokens = [tok for _, tok, _ in self.items]


def pools() -> tuple[list[Recorded], list[Recorded]]:
    """The calibration and held-out runs of W1, in the order of the registered split."""
    pool = json.loads((DATA / "pool.json").read_text())
    load = lambda ids: [Recorded(json.loads((DATA / "runs" / f"{e}.json").read_text())) for e in ids]
    return load(pool["calibration"]), load(pool["held_out"])


def trigrams(tokens: list[str]) -> list[tuple[str, str, str]]:
    padded = [START, *tokens, END]
    return [tuple(padded[i : i + 3]) for i in range(len(padded) - 2)]


def novelty(tokens: list[str], known: set) -> float:
    grams = trigrams(tokens)
    return sum(g not in known for g in grams) / len(grams)


def smallest_level(values: np.ndarray, share: float) -> float:
    """The smallest of `values` that at most `share` of them exceed."""
    for level in np.unique(values):
        if (values > level).mean() <= share:
            return float(level)
    raise AssertionError


def panjer_threshold(rate: float, counts: np.ndarray, tail: float = 1e-3) -> int:
    """The smallest c with P(N >= c) <= tail, for N compound Poisson: sessions start at `rate`
    an hour and each adds a draw from `counts`, the token's count per calibration run."""
    f = np.bincount(counts) / len(counts)
    p = [math.exp(-rate * (1 - f[0]))]
    below, c = p[0], 1
    while 1 - below > tail:
        n = len(p)
        p.append(rate / n * sum(k * f[k] * p[n - k] for k in range(1, min(n, len(f) - 1) + 1)))
        below += p[-1]
        c += 1
    return c


class Calibration:
    """Every threshold, computed from the calibration runs alone."""

    def __init__(self, calibration: list[Recorded], seed: int, clients: int = 1_000_000, window_days: float = 7):
        self.runs = calibration
        sessions = [r for r in calibration if r.tokens]
        self.alphabet = sorted({tok for r in sessions for tok in r.tokens})
        self.client_tokens = sorted({tok for r in sessions for _, tok, mine in r.items if mine})
        index = {tok: i for i, tok in enumerate(self.alphabet)}
        self.counts = np.zeros((len(calibration), len(self.alphabet)), dtype=np.int32)
        for row, run in enumerate(calibration):
            for tok, n in Counter(run.tokens).items():
                self.counts[row, index[tok]] = n
        self.client_counts = {
            tok: np.array([sum(1 for _, t, mine in r.items if mine and t == tok) for r in calibration])
            for tok in self.client_tokens
        }

        grams = [set(trigrams(r.tokens)) for r in sessions]
        seen = Counter(g for s in grams for g in s)
        self.known = set(seen)
        own = np.array([
            sum(seen[g] == 1 for g in trigrams(r.tokens)) / len(trigrams(r.tokens)) for r in sessions
        ])
        self.s4_alert = smallest_level(own, 0.05)
        self.s4_grey = smallest_level(own, 0.15)
        s4_grey_run = np.zeros(len(calibration), dtype=bool)
        s4_grey_run[[i for i, r in enumerate(calibration) if r.tokens]] = own > self.s4_grey

        rng = np.random.default_rng(seed)
        occupied = self.counts.sum(axis=1) > 0
        visits = 1 + rng.poisson(2, clients)
        peak = np.zeros((clients, len(self.alphabet)), dtype=np.int32)
        most_starts = np.zeros(clients, dtype=np.int32)
        kept = []
        for k in np.unique(visits):
            who = np.flatnonzero(visits == k)
            times = np.sort(rng.uniform(0, RETURN_DAYS, (len(who), k)), axis=1)
            draws = rng.integers(0, len(calibration), (len(who), k))
            seen_session = occupied[draws]
            sums = np.zeros((len(who), k, len(self.alphabet)), dtype=np.int32)
            starts = np.zeros((len(who), k), dtype=np.int32)
            for last in range(k):
                inside = (times <= times[:, [last]]) & (times > times[:, [last]] - window_days)
                sums[:, last] = (self.counts[draws] * inside[:, :, None]).sum(axis=1)
                starts[:, last] = (inside & seen_session).sum(axis=1)
            peak[who] = sums.max(axis=1)
            most_starts[who] = starts.max(axis=1)
            kept.append((sums, starts, seen_session, s4_grey_run[draws]))
        tail = lambda share: np.array([
            next(c for c in range(1, 10_000) if (peak[:, i] >= c).mean() <= share / len(self.alphabet))
            for i in range(len(self.alphabet))
        ])
        self.s3_levels = lambda share: dict(zip(self.alphabet, tail(share).tolist()))
        self.s4_level = lambda share: smallest_level(own, share)
        self.s2_share = float((most_starts >= S2_ALERT).mean())
        self.reach = {
            "S3": [np.array([(peak[:, i] >= c).mean() for c in range(int(peak[:, i].max()) + 2)])
                   for i in range(len(self.alphabet))],
            "S2": np.array([(most_starts >= c).mean() for c in range(int(most_starts.max()) + 2)]),
            "S4": own,
        }
        self.s2_level = lambda share: next(c for c in range(1, 10_000) if (most_starts >= c).mean() <= share)
        self.s3_alert = dict(zip(self.alphabet, tail(0.05).tolist()))
        self.s3_grey = dict(zip(self.alphabet, tail(0.15).tolist()))
        grey = np.array([self.s3_grey[tok] for tok in self.alphabet])
        unusual = total = 0
        for sums, starts, seen_session, s4 in kept:
            flagged = (starts >= S2_GREY) | (sums >= grey).any(axis=2) | s4
            unusual += int((flagged & seen_session).sum())
            total += int(seen_session.sum())
        self.theta0 = unusual / total
        self.step_unusual = math.log(THETA1 / self.theta0)
        self.step_ordinary = math.log((1 - THETA1) / (1 - self.theta0))

    def s1_threshold(self, tok: str, rate: float) -> int:
        return panjer_threshold(rate, self.client_counts[tok])

    def summary(self) -> dict:
        return {
            "tokens": len(self.alphabet), "client_tokens": len(self.client_tokens),
            "s3_alert": self.s3_alert, "s3_grey": self.s3_grey,
            "s4_alert": self.s4_alert, "s4_grey": self.s4_grey,
            "theta0": self.theta0, "step_unusual": self.step_unusual,
            "step_ordinary": self.step_ordinary, "bound": BOUND,
        }


def returning_clients(held_out: list[Recorded], seed: int, clients: int = 10_000) -> list[list[tuple]]:
    """W3's returning clients: for each, its trace as (time, token, sent by the client), from
    1 + Poisson(2) held-out runs replayed at independent uniform times in 30 days."""
    rng = random.Random(seed)
    poisson = np.random.default_rng(seed).poisson(2, clients)
    out = []
    for n in poisson:
        trace = []
        for _ in range(1 + int(n)):
            start = rng.uniform(0, RETURN_DAYS * DAY)
            run = rng.choice(held_out)
            trace += [(start + offset, tok, mine) for offset, tok, mine in run.items]
        out.append(sorted(trace, key=lambda item: item[0]))
    return out


def watch(trace: list[tuple], calibration: Calibration) -> dict:
    """The detector's pass over one client's trace, in time order. Returns the time of the
    first alert of each of S2, S3 and reputation (None when it never alerts), and the client's
    sessions as (start, tokens, unusual)."""
    first = {"S2": None, "S3": None, "S4": None, "reputation": None}
    sessions: list[dict] = []
    walk = 0.0

    def close(session: dict) -> None:
        nonlocal walk
        score = novelty(session["tokens"], calibration.known)
        if score > calibration.s4_alert and first["S4"] is None:
            first["S4"] = session["last"]
        session["unusual"] = session["grey"] or score > calibration.s4_grey
        walk = max(0.0, walk + (calibration.step_unusual if session["unusual"] else calibration.step_ordinary))
        if walk >= BOUND and first["reputation"] is None:
            first["reputation"] = session["last"]

    recent: list[tuple[float, str]] = []
    for at, tok, _ in trace:
        if not sessions or at - sessions[-1]["last"] > GAP:
            if sessions:
                close(sessions[-1])
            started = 1 + sum(at - s["start"] < WEEK for s in sessions)
            sessions.append({"start": at, "last": at, "tokens": [], "grey": started >= S2_GREY})
            if started >= S2_ALERT and first["S2"] is None:
                first["S2"] = at
        session = sessions[-1]
        session["last"] = at
        session["tokens"].append(tok)
        recent = [(t, k) for t, k in recent if at - t < WEEK] + [(at, tok)]
        count = sum(k == tok for _, k in recent)
        if count >= calibration.s3_alert.get(tok, 1) and first["S3"] is None:
            first["S3"] = at
        if count >= calibration.s3_grey.get(tok, 1):
            session["grey"] = True
    if sessions:
        close(sessions[-1])
    return {"first": first, "sessions": sessions}
