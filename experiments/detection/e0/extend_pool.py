"""Adds the runs collected after E0 to the pool, as amendment 4 of the run log registers.

    python extend_pool.py <out-dir> <seed>

Reads the pool beside the runs in <out-dir>, `pool_extended.json` when it exists and E0's
`pool.json` otherwise, and writes `pool_extended.json`: the lists it read, followed by the
runs collected since that have no outage, shuffled with <seed> and split two to one between
calibration and held-out. The lists it read stay a prefix, so the first 400 calibration runs
and the first 200 held-out runs are always E0's.
"""

import json
import random
import sys
from collections import Counter
from pathlib import Path

from e0_marks import outage


def main() -> None:
    out, seed = Path(sys.argv[1]), int(sys.argv[2])
    extended = out / "pool_extended.json"
    pool = json.loads((extended if extended.exists() else out / "pool.json").read_text())
    runs = sorted((json.loads(p.read_text()) for p in (out / "runs").glob("*.json")), key=lambda r: r["index"])
    added = [r for r in runs if r["index"] >= pool["runs_used"]]
    good = sorted(r["event"] for r in added if not outage(r, out.parent / "stacks"))
    random.Random(seed).shuffle(good)
    cut = round(len(good) * 2 / 3)
    pool["calibration"] += good[:cut]
    pool["held_out"] += good[cut:]
    pool["runs_used"] = max(r["index"] for r in runs) + 1
    in_pool = set(pool["calibration"]) | set(pool["held_out"])
    pool["outcomes"] = Counter(r["outcome"] for r in runs if r["event"] in in_pool)
    pool.pop("kept_after_closed_chat", None)
    extended.write_text(json.dumps(pool, indent=1))
    print(f"added {len(good)} of {len(added)} runs: {cut} calibration, {len(good) - cut} held out;",
          f"pool is now {len(pool['calibration'])} and {len(pool['held_out'])}")


if __name__ == "__main__":
    main()
