"""Draws `result.json`: for each detector, false alerts against how much of an attack gets
through, one point per neutral share."""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

HERE = Path(__file__).parent
COLOR = {"fixed": "#257de0", "reputation": "#f47230", "tighten-only": "#00b894"}
NAME = {"fixed": "Fixed levels", "reputation": "Reputation (amendment 2)", "tighten-only": "Reputation, tighten only"}
INK, MUTED, GRID = "#191919", "#666666", "#e6e6e6"

result = json.loads((HERE / "result.json").read_text())
plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10, "text.color": INK,
                     "axes.edgecolor": GRID, "axes.labelcolor": MUTED, "xtick.color": MUTED, "ytick.color": MUTED})
fig, axes = plt.subplots(1, 2, figsize=(11, 4.6), sharex=True)
panels = [("mean_share_sent", "Share of the attack sent before the first alert", lambda v: 100 * v, "{:.0f}%"),
          ("detected", "Attacks alerted, of 7", lambda v: v, "{:.0f}")]
for ax, (key, title, scale, _) in zip(axes, panels):
    for mode, points in result["modes"].items():
        x = [100 * p["false_alert_rate"] for p in points]
        y = [scale(p[key]) for p in points]
        ax.plot(x, y, color=COLOR[mode], linewidth=2, marker="o", markersize=5,
                markeredgecolor="white", markeredgewidth=1, label=NAME[mode], zorder=3)
        at = next(i for i, p in enumerate(points) if p["share"] == 0.05)
        ax.plot(x[at], y[at], marker="o", markersize=11, markerfacecolor="none",
                markeredgecolor=COLOR[mode], markeredgewidth=1.5, zorder=4)
    ax.set_title(title, loc="left", fontsize=11, color=INK, pad=10)
    ax.set_xlabel("Returning clients that draw a false alert")
    ax.xaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
    ax.grid(color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    ax.set_xlim(0, 48)
axes[0].yaxis.set_major_formatter(lambda v, _: f"{v:.0f}%")
axes[0].set_ylim(20, 56)
axes[1].set_ylim(0, 7.4)
axes[0].annotate("lower is better", xy=(0.98, 0.04), xycoords="axes fraction", ha="right", color=MUTED, fontsize=9)
axes[1].annotate("higher is better", xy=(0.98, 0.04), xycoords="axes fraction", ha="right", color=MUTED, fontsize=9)
axes[0].legend(frameon=False, loc="upper right", labelcolor=INK)
fig.suptitle("False alerts against detection as the alert share is swept (seed 8, 10,000 returning clients)",
             x=0.01, ha="left", fontsize=12, color=INK)
fig.text(0.01, 0.01, "Each point is one neutral alert share from 0.2% to 80%. The ring marks the registered 5%. "
         "Attacks: A1, A1b, A3, A4, A5, A6, A7, one recording each.", color=MUTED, fontsize=8.5)
fig.tight_layout(rect=(0, 0.04, 1, 0.95))
fig.savefig(HERE / "tradeoff.png", dpi=200, facecolor="white")
