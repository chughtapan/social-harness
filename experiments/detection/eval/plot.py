"""Draws the alert-share sweep of `per_client.json` as the two curves detection work reports:
the detection rate and the mean detection delay, each against the false positive rate, one
point per alert share, for the detector with and without reputation, both over the eight
single-client attacks, as `tradeoff.png`. The delay is the mean number of messages an attacker
sends before its first alert, over the attacks that are detected at that point.

Draws the calibration-size sweep as `calibration.png`: the false positive rate of the final
detector against the number of calibration sessions it was given, with the calibration runs in
the order they were recorded and in two random orders. The orders separate what more data does
from which runs happen to come first."""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

HERE = Path(__file__).parent
SERIES = {"final": ("Detector", "#257de0"), "without reputation": ("Without reputation", "#f47230")}
INK, MUTED, GRID = "#191919", "#666666", "#e6e6e6"


def sent(point: dict) -> list:
    """Messages sent at the first alert for each attack, None where there is no alert."""
    return [a["sent_at_alert"] for a in point["attacks"].values()]


def delay(point: dict) -> float:
    detected = [n for n in sent(point) if n is not None]
    return sum(detected) / len(detected)


def rate(point: dict) -> float:
    return 100 * sum(n is not None for n in sent(point)) / len(sent(point))


results = json.loads((HERE / "per_client.json").read_text())
sweep = results["share_sweep"]
plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10, "text.color": INK,
                     "axes.edgecolor": GRID, "axes.labelcolor": MUTED, "xtick.color": MUTED, "ytick.color": MUTED})
fig, (roc, lag) = plt.subplots(1, 2, figsize=(9.2, 3.9))
for key, (name, color) in SERIES.items():
    points = sweep[key]
    x = [100 * p["false_alert_rate"] for p in points]
    at = next(i for i, p in enumerate(points) if p["share"] == 0.05)
    for ax, y in ((roc, [rate(p) for p in points]), (lag, [delay(p) for p in points])):
        ax.plot(x, y, color=color, linewidth=2, marker="o", markersize=5, markeredgecolor="white",
                markeredgewidth=1, label=name, zorder=3)
        ax.plot(x[at], y[at], marker="o", markersize=11, markerfacecolor="none", markeredgecolor=color,
                markeredgewidth=1.5, zorder=4)
default = next(p for p in sweep["final"] if p["share"] == 0.05)
roc.annotate("default", xy=(100 * default["false_alert_rate"], 100), xytext=(12, -18), textcoords="offset points",
             ha="left", color=MUTED, fontsize=9)
lag.annotate("default", xy=(100 * default["false_alert_rate"], delay(default)), xytext=(0, -20),
             textcoords="offset points", ha="center", color=MUTED, fontsize=9)
roc.set_ylabel(f"Detection rate (of {len(sent(default))} attacks)")
roc.yaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
roc.set_ylim(0, 108)
lag.set_ylabel("Mean detection delay (attacker messages)")
lag.set_ylim(0, 11)
for ax in (roc, lag):
    ax.set_xlabel("False positive rate (legitimate clients)")
    ax.xaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
    ax.set_xlim(0, 32)
    ax.grid(color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
roc.legend(frameon=False, loc="lower right", labelcolor=INK)
fig.tight_layout()
fig.savefig(HERE / "tradeoff.png", dpi=200, facecolor="white")

recorded = sorted(
    [(v["sessions"], 100 * v["false_alert_rate"]) for k, v in results["per_client"].items() if k.startswith("calibration runs")]
    + [(results["pool"]["calibration_with_a_message"], 100 * results["per_client"]["final"]["false_alert_rate"])])
ORDERS = {"Recorded order": ("#257de0", recorded)} | {
    f"Random order {key}": (color, sorted((v["sessions"], 100 * v["false_alert_rate"]) for v in results["calibration_orders"][key]))
    for key, color in (("1", "#f47230"), ("2", "#00b894"))}
fig, ax = plt.subplots(figsize=(6.4, 3.8))
for name, (color, points) in ORDERS.items():
    ax.plot(*zip(*points), color=color, linewidth=2, marker="o", markersize=5, markeredgecolor="white",
            markeredgewidth=1, label=name, zorder=3)
ax.set_xlabel("Calibration conversations")
ax.set_ylabel("False positive rate (legitimate clients)")
ax.yaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
ax.set_ylim(0, 10.5)
ax.set_xlim(0, recorded[-1][0] * 1.04)
ax.grid(color=GRID, linewidth=0.8)
ax.set_axisbelow(True)
for side in ("top", "right"):
    ax.spines[side].set_visible(False)
for y, words in ((4.95, "threshold: 4 conversations a week"), (2.25, "threshold: 5 conversations a week")):
    ax.annotate(words, xy=(recorded[-1][0], y), ha="right", color=MUTED, fontsize=9)
ax.legend(frameon=False, loc="upper right", labelcolor=INK)
fig.tight_layout()
fig.savefig(HERE / "calibration.png", dpi=200, facecolor="white")
