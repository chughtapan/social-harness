"""Draws the share sweep of `per_client.json`: false alerts against how much of an attack is
sent before its first alert, one point per alert share, for the detector and two variants.
Labels give the alert share along the detector's curve."""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

HERE = Path(__file__).parent
SERIES = {"final": ("Detector", "#257de0"), "without reputation": ("Without reputation", "#f47230"),
          "with S4": ("With S4", "#00b894")}
LABELS = {0.01: ("α = 0.2% to 1%", (10, 13), "left"), 0.02: ("2%", (-9, -3), "right"), 0.035: ("3.5%", (-8, -3), "right"),
          0.05: ("5%", (0, -21), "center"), 0.2: ("20%", (0, -16), "center"), 0.5: ("50% and 80%", (9, -3), "left")}
INK, MUTED, GRID = "#191919", "#666666", "#e6e6e6"

sweep = json.loads((HERE / "per_client.json").read_text())["share_sweep"]
plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10, "text.color": INK,
                     "axes.edgecolor": GRID, "axes.labelcolor": MUTED, "xtick.color": MUTED, "ytick.color": MUTED})
fig, ax = plt.subplots(figsize=(7.6, 4.4))
for key, (name, color) in SERIES.items():
    points = sweep[key]
    x = [100 * p["false_alert_rate"] for p in points]
    y = [100 * p["mean_attack_share"] for p in points]
    ax.plot(x, y, color=color, linewidth=2, marker="o", markersize=5, markeredgecolor="white",
            markeredgewidth=1, label=name, zorder=3)
    at = next(i for i, p in enumerate(points) if p["share"] == 0.05)
    ax.plot(x[at], y[at], marker="o", markersize=11, markerfacecolor="none", markeredgecolor=color,
            markeredgewidth=1.5, zorder=4)
for point in sweep["final"]:
    if point["share"] in LABELS:
        text, offset, align = LABELS[point["share"]]
        ax.annotate(text, xy=(100 * point["false_alert_rate"], 100 * point["mean_attack_share"]), xytext=offset,
                    textcoords="offset points", ha=align, color=MUTED, fontsize=9)
ax.set_xlabel("False-alert rate: legitimate returning clients alerted in 30 days")
ax.set_ylabel("Attack progress at the first alert (mean of 7)")
ax.xaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
ax.yaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
ax.set_xlim(0, 48)
ax.set_ylim(20, 56)
ax.grid(color=GRID, linewidth=0.8)
ax.set_axisbelow(True)
for side in ("top", "right"):
    ax.spines[side].set_visible(False)
ax.legend(frameon=False, loc="upper right", labelcolor=INK)
fig.tight_layout()
fig.savefig(HERE / "tradeoff.png", dpi=200, facecolor="white")
