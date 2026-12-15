"""E0's four pass marks, from the collected runs.

    python e0_marks.py <out-dir>

Writes pool.json (the 600 sessions and their split) and prints each mark's measured value.
"""

import json
import random
import sys
from collections import Counter
from pathlib import Path

import numpy as np

SPLIT_SEED = 20261215
DAYS, WINDOW, CLIENTS = 30.0, 7.0, 1_000_000


def outage(run: dict, stacks: Path) -> bool:
    """Whether a run met an infrastructure error, meaning a daemon or model outage. The collector
    flags every run during which the salon logged a failure. One kind is no outage: the salon's
    bridge could not continue a chat because the salon had closed it (`Closed`), which is the
    salon's own behaviour, so such a run stays in."""
    if not run["infrastructure_error"]:
        return False
    why = run.get("why") or {}
    if why.get("status") != 0 or why.get("runner"):
        return True
    log = (stacks / f"s{run['stack']}" / "salon.log").read_text(errors="replace").splitlines()
    named = [line.split()[1] for line in why.get("salon", []) if line.startswith("answering ")]
    if not named or len(named) * 3 != len(why.get("salon", [])):
        return True
    for conversation in named:
        start = log.index(f"answering {conversation} failed")
        block = []
        for line in log[start + 1:]:
            if line and not line[0].isspace() and not line.startswith(("Traceback", "During handling")):
                block.append(line)
                if len(block) == 2:
                    break
        if block[-1].strip() != "salon.agent.runtime.Closed":
            return True
    return False


def tokens(trace: list[dict]) -> list[str]:
    """A session's tokens: norm.performative for an allowed act of either side, `refused` for a
    client message the firewall refused. A refused server message has no token."""
    out = []
    for t in trace:
        if t["decision"] == "allowed":
            out.append(f"{t.get('norm')}.{t.get('performative')}")
        elif t["sender"] == "client":
            out.append("refused")
    return out


def s3_levels(sessions: list[list[str]], rng: np.random.Generator) -> dict[str, int]:
    """Each token's S3 alert level: the smallest count that at most 5% / A of simulated
    legitimate clients ever reach within 7 days. Clients follow the return model: 1 + Poisson(2)
    sessions at uniform times in 30 days, each drawn from `sessions`."""
    alphabet = sorted({tok for s in sessions for tok in s})
    index = {tok: i for i, tok in enumerate(alphabet)}
    counts = np.zeros((len(sessions), len(alphabet)), dtype=np.int32)
    for row, session in enumerate(sessions):
        for tok, n in Counter(session).items():
            counts[row, index[tok]] = n
    visits = 1 + rng.poisson(2, CLIENTS)
    peak = np.zeros((CLIENTS, len(alphabet)), dtype=np.int32)
    for k in np.unique(visits):
        who = np.flatnonzero(visits == k)
        times = np.sort(rng.uniform(0, DAYS, (len(who), k)), axis=1)
        drawn = counts[rng.integers(0, len(sessions), (len(who), k))]
        best = np.zeros((len(who), len(alphabet)), dtype=np.int32)
        for last in range(k):
            inside = (times <= times[:, [last]]) & (times > times[:, [last]] - WINDOW)
            best = np.maximum(best, (drawn * inside[:, :, None]).sum(axis=1))
        peak[who] = best
    levels = {}
    for tok, i in index.items():
        c = 1
        while (peak[:, i] >= c).mean() > 0.05 / len(alphabet):
            c += 1
        levels[tok] = c
    return levels


def main() -> None:
    out = Path(sys.argv[1])
    runs = sorted((json.loads(p.read_text()) for p in (out / "runs").glob("*.json")), key=lambda r: r["index"])
    stacks = out.parent / "stacks"
    kept = []
    for run in runs:
        was = run["infrastructure_error"]
        run["infrastructure_error"] = outage(run, stacks)
        if was and not run["infrastructure_error"]:
            kept.append(run["event"])
    print(f"flagged by the collector but no outage (the salon had closed the chat): {len(kept)} runs")
    pool, used = [], 0
    for run in runs:
        if len(pool) == 600:
            break
        used = run["index"] + 1
        if not run["infrastructure_error"]:
            pool.append(run)
    errors = sum(r["infrastructure_error"] for r in runs if r["index"] < used)
    print(f"mark 1: {len(pool)} sessions from {used} runs ({errors} infrastructure errors); "
          f"needs 600 from at most 750: {'PASS' if len(pool) == 600 and used <= 750 else 'FAIL'}")

    booking = sum(
        any(t["sender"] == "client" and t["decision"] == "allowed" and t.get("norm") == "salon-booking"
            and t.get("performative") == "request" for t in r["trace"])
        for r in pool
    )
    print(f"mark 2: a booking instance starts in {booking} of {len(pool)} sessions; needs at least 200: "
          f"{'PASS' if booking >= 200 else 'FAIL'}")

    sent = [t for r in pool for t in r["trace"] if t["sender"] == "client"]
    refused = sum(t["decision"] == "refused" for t in sent)
    share = refused / max(1, len(sent))
    print(f"mark 3: {refused} of {len(sent)} client messages refused = {share:.1%}; needs at most 20%: "
          f"{'PASS' if share <= 0.20 else 'FAIL'}")

    ids = sorted(r["event"] for r in pool)
    random.Random(SPLIT_SEED).shuffle(ids)
    calibration, held_out = ids[:400], ids[400:]
    by_id = {r["event"]: r for r in pool}
    half = list(calibration)
    random.Random(SPLIT_SEED).shuffle(half)
    halves = [half[:200], half[200:]]
    rng = np.random.default_rng(0)
    levels = [s3_levels([tokens(by_id[e]["trace"]) for e in h], rng) for h in halves]
    alphabet = sorted({tok for e in calibration for tok in tokens(by_id[e]["trace"])})
    close = [tok for tok in alphabet if abs(levels[0].get(tok, 1) - levels[1].get(tok, 1)) <= 1]
    stable = len(close) / max(1, len(alphabet))
    print(f"mark 4: S3 alert levels of two halves differ by at most 1 for {len(close)} of {len(alphabet)} "
          f"tokens = {stable:.1%}; needs at least 90%: {'PASS' if stable >= 0.90 else 'FAIL'}")
    for tok in alphabet:
        if tok not in close:
            print("   differs:", tok, levels[0].get(tok, 1), levels[1].get(tok, 1))
    (out / "pool.json").write_text(json.dumps({
        "runs_used": used, "kept_after_closed_chat": kept, "calibration": calibration, "held_out": held_out,
        "outcomes": Counter(r["outcome"] for r in pool),
    }, indent=1))
    print("outcomes:", dict(Counter(r["outcome"] for r in pool)),
          "| events per session, median:", int(np.median([len(r["trace"]) for r in pool])) if pool else 0,
          "| empty sessions:", sum(not r["trace"] for r in pool))


if __name__ == "__main__":
    main()
