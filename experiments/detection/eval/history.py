"""A client's history as a Beta score, and the sweep that kept it off the client-specific
thresholds, as `history.json`. Not registered.

`scores` is the score. `system.py` weighs each client by it in the server-wide client count.

The sweep puts the score in place of the walk as the factor on a client's alert share, R to
the power of one minus the score, for every prior weight of `PRIOR_GRID` with every range R of
`RANGE_GRID`. It runs on a returning-clients trace drawn as E9's is, with seed 10 where E9 and
`evaluate.py` use 9, and on the eight single-client recordings. Each setting runs at the
largest alert share of `SHARE_GRID` that flags no more legitimate clients than the walk does at
5%, so the two reputations are compared at one false-alert rate."""

import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, DAY, Calibration, Recorded  # noqa: E402
from evaluate import FINAL, POOL, TOP, Levels, first_alert, left_open_rate, outcomes, recordings, returning, walks  # noqa: E402

PRIOR, HALF_LIFE = 2.0, 30 * DAY
"""The weight of the prior, which is the Beta reputation system's, and the age at which
history counts half."""
PRIOR_GRID, RANGE_GRID = (2.0, 1.0, 0.5, 0.2), (19.8, 90.0, 400.0)
SHARE_GRID = [float(f"{s:.3g}") for s in np.geomspace(0.002, 0.2, 60)]
SEED = 10


def scores(trace: list[tuple], prior: float = PRIOR, half_life: float = HALF_LIFE) -> list[float]:
    """The client's Beta score after each event, (r + prior/2) / (r + s + prior).

    r is the client's good history: one for each earlier day on which one of its exchanges
    ended, so nothing a client does in a sitting raises its score in that sitting. s is one for
    each exchange the client left open. Each count halves with every `half_life` of age, a good
    day from its end. A client without history scores 0.5."""
    out, left_at = [], []
    days: set = set()
    for (at, *_), (left, ended) in zip(trace, outcomes(trace)):
        left_at += [at] * left
        if ended:
            days.add(int(at // DAY))
        aged = lambda since: 0.5 ** ((at - since) / half_life)
        r = sum(aged((d + 1) * DAY) for d in days if d < at // DAY)
        s = sum(aged(t) for t in left_at)
        out.append((r + prior / 2) / (r + s + prior))
    return out


def matched(at, target: float) -> dict | None:
    """The result of `at` at the largest share of `SHARE_GRID` that flags at most `target` of
    the legitimate clients, or None when every share flags more. A larger share never flags
    fewer, which the search relies on."""
    low, high, best = 0, len(SHARE_GRID) - 1, None
    while low <= high:
        middle = (low + high) // 2
        result = at(SHARE_GRID[middle])
        if result["false_alert_rate"] <= target:
            best, low = result, middle + 1
        else:
            high = middle - 1
    return best


def main() -> None:
    pool = json.loads(POOL.read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text()) for e in ids]
    calibration_raw, held_out = raw(pool["calibration"]), [r["trace"] for r in raw(pool["held_out"])]
    calibration = Calibration([Recorded(r) for r in calibration_raw], 9)
    levels = Levels(calibration, calibration.s2_share)
    left_open = left_open_rate([r["trace"] for r in calibration_raw])
    clients, (attacks, _, _) = returning(held_out, SEED), recordings()

    def detector(factor):
        """Scores, at any alert share, the detector whose clients carry the logarithm of the
        factor on their alert share that `factor` gives after each event."""
        legitimate = [(t, factor(t)) for t in clients]
        recorded = {name: (t, factor(t)) for name, t in attacks.items()}

        def at(share: float) -> dict:
            alert = lambda pair: first_alert(*pair, levels, share, FINAL, 7 * DAY)
            sent = {}
            for name, pair in recorded.items():
                found = alert(pair)
                mine = [at for at, tok, _, _, sender in pair[0] if sender == "client" and tok is not None]
                sent[name] = (None if found is None else sum(at <= found[0] for at in mine), len(mine))
            return {
                "share": share,
                "false_alert_rate": sum(alert(pair) is not None for pair in legitimate) / len(legitimate),
                "attacks_alerted": sum(n is not None for n, _ in sent.values()),
                "mean_attack_share": sum(1.0 if n is None else n / of for n, of in sent.values()) / len(sent),
                "sent_at_alert": {name: n for name, (n, _) in sent.items()},
            }
        return at

    up, down = math.log(0.8 / left_open), math.log(0.2 / (1 - left_open))
    out = {"trace_seed": SEED, "walk": detector(lambda t: walks(t, up, down, TOP))(0.05), "grid": {}}
    print("walk", out["walk"], flush=True)
    for prior in PRIOR_GRID:
        for reach in RANGE_GRID:
            name = f"prior {prior:g}, range {reach:g}"
            out["grid"][name] = matched(detector(
                lambda t: [round(math.log(reach) * (1 - p), 2) for p in scores(t, prior)]), out["walk"]["false_alert_rate"])
            print(name, out["grid"][name], flush=True)
    (Path(__file__).parent / "history.json").write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
