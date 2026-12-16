"""The evaluation behind the write-up of the final detector: what each component is worth and
how the results move with each parameter. Not registered.

The per-client parts run on a returning-clients trace drawn as E9's is, with seed 9, and on
the eight single-client recordings; the S1 parts on traffic drawn as E3's is, with seed 3.
Readings are E9's and E3's. Calibration and held-out runs come from `POOL`, which holds more
runs than E0's 600, so the base cases differ from the registered numbers of E9 and E3. A
variant changes one thing from the final detector: S1
with a load-dependent threshold at tail 0.001 and a 24-hour half-life, S2, S3, a 7-day window,
a 5% alert share, and reputation that only tightens. S1 compares an act's count over the past
hour with its level each time that act arrives, where E3 compared them every 10 minutes, and a
false alarm counts at most once an hour per act. The calibration-size sweep also runs with the
calibration runs in two random orders. Two parts are scored as variants and are
out of the final detector: S4, as E6's failure requires, and the rule that alerts on the first
act of a kind calibration never saw, which fires on what the legitimate data happen to lack.
"""

import json
import math
import random
import sys
import time
from collections import Counter
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import (  # noqa: E402
    DATA, DAY, GAP, HOUR, MINUTE, RETURN_DAYS, Calibration, Recorded, novelty, panjer_threshold, token,
)

ATTACKS = Path(__file__).parent.parent / "attacks" / "data"
POOL = DATA / "pool_extended.json"
"""E0's 600 runs followed by the runs added after it, as `e0/extend_pool.py` writes them."""
ENDING = set(json.loads((Path(__file__).parent / "ending_acts.json").read_text()))
NOON_DAY_15 = 14 * DAY + 12 * HOUR
TOP = math.log(0.99 / 0.05)
FINAL = frozenset({"S2", "S3"})
SHARES = [0.002, 0.005, 0.01, 0.02, 0.035, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8]
SWARM_TOKEN = {"A2": "salon-booking.request", "A4s": "salon-reschedule.request"}


def events(trace: list[dict], start: float, conversation: object) -> list[tuple]:
    first = trace[0]["checkedAt"] if trace else 0
    out = []
    for e in trace:
        allowed = e["decision"] == "allowed" and e.get("instanceNumber") is not None
        instance = (e.get("conversationId", conversation), e["instanceNumber"]) if allowed else None
        ends = e.get("ends", f"{e.get('norm')}.{e.get('performative')}" in ENDING) if allowed else False
        out.append((start + (e["checkedAt"] - first) / 1000.0, token(e), instance, ends, e["sender"]))
    return out


def left_open_rate(runs: list[list[dict]]) -> float:
    left = ended = 0
    for trace in runs:
        last: dict = {}
        for _, _, instance, ends, sender in events(trace, 0.0, 0):
            if instance is not None and last.get(instance) != "ended":
                last[instance] = "ended" if ends else sender
        ended += sum(v == "ended" for v in last.values())
        left += sum(v == "server" for v in last.values())
    return left / (left + ended)


def outcomes(trace: list[tuple]) -> list[tuple[int, bool]]:
    """For each event, how many exchanges the client is found at it to have left open, and
    whether one of its exchanges ends at it. An exchange is left open when the server spoke
    last in it and the client then stayed silent for `GAP` or opened another conversation,
    which the client's next message shows."""
    out, opened = [], {}
    counted: set = set()
    conversations: set = set()
    for at, tok, instance, ends, sender in trace:
        left, ended = 0, False
        if tok is not None:
            leave = [k for k, (last, by) in opened.items() if by == "server" and at - last > GAP]
            conversation = instance[0] if instance else None
            if sender == "client" and conversation is not None and conversation not in conversations:
                conversations.add(conversation)
                leave = [k for k, (_, by) in opened.items() if by == "server"]
            for k in leave:
                del opened[k]
                counted.add(k)
            left = len(leave)
            if instance is not None and instance not in counted:
                if ends:
                    opened.pop(instance, None)
                    counted.add(instance)
                    ended = True
                else:
                    opened[instance] = (at, sender)
        out.append((left, ended))
    return out


def walks(trace: list[tuple], up: float, down: float, top: float) -> list[float]:
    """The client's walk after each event, held between 0 and `top`."""
    walk, out = 0.0, []
    for left, ended in outcomes(trace):
        for _ in range(left):
            walk = min(top, walk + up)
        if ended:
            walk = max(0.0, walk + down)
        out.append(walk)
    return out


class Levels:
    def __init__(self, calibration: Calibration, s2_share: float):
        self.c, self.s2_share, self.made = calibration, s2_share, {}
        self.index = {tok: i for i, tok in enumerate(calibration.alphabet)}

    def at(self, share: float, walk: float) -> tuple:
        key = (share, round(walk, 6))
        if key not in self.made:
            factor = math.exp(walk)
            reach, a = self.c.reach, len(self.c.alphabet)
            first = lambda ccdf, limit: next((c for c in range(1, len(ccdf)) if ccdf[c] <= limit), len(ccdf))
            s3 = [first(r, min(1.0, share * factor) / a) for r in reach["S3"]]
            s2 = first(reach["S2"], min(1.0, self.s2_share * share / 0.05 * factor))
            limit = min(1.0, share * factor)
            s4 = next(float(v) for v in np.unique(reach["S4"]) if (reach["S4"] > v).mean() <= limit)
            self.made[key] = (s2, s3, s4)
        return self.made[key]


def first_alert(trace, walk, levels: Levels, share: float, on: frozenset, window: float):
    """The time and the signal of the client's first alert, or None."""
    known = levels.c.known
    sessions: list[dict] = []
    recent: list[tuple[float, str]] = []

    def close(session: dict):
        if "S4" in on and novelty(session["tokens"], known) > levels.at(share, session["walk"])[2]:
            return session["last"], "S4"
        return None

    for (at, tok, _, _, _), w in zip(trace, walk):
        if tok is None:
            continue
        if sessions and at - sessions[-1]["last"] > GAP:
            closed = close(sessions[-1])
            if closed is not None:
                return closed
        s2, s3, _ = levels.at(share, w)
        if not sessions or at - sessions[-1]["last"] > GAP:
            started = 1 + sum(at - s["start"] < window for s in sessions)
            sessions.append({"start": at, "last": at, "tokens": [], "walk": w})
            if "S2" in on and started >= s2:
                return at, "S2"
        sessions[-1].update(last=at, walk=w)
        sessions[-1]["tokens"].append(tok)
        recent = [(t, k) for t, k in recent if at - t < window] + [(at, tok)]
        i = levels.index.get(tok)
        if i is None:
            if "unseen" in on:
                return at, "unseen act"
        elif "S3" in on and sum(k == tok for _, k in recent) >= s3[i]:
            return at, "S3"
    return close(sessions[-1]) if sessions else None


def returning(held_out: list, trace_seed: int) -> list:
    """The traces of 10,000 legitimate clients over `RETURN_DAYS`, each one visit and a Poisson
    number more, every visit a held-out run."""
    rng = random.Random(trace_seed)
    visits = np.random.default_rng(trace_seed).poisson(2, 10_000)
    made_clients = []
    for client, n in enumerate(visits):
        trace = []
        for session in range(1 + int(n)):
            start = rng.uniform(0, RETURN_DAYS * DAY)
            trace += events(rng.choice(held_out), start, (client, session))
        made_clients.append(sorted(trace, key=lambda item: item[0]))
    return made_clients


def recordings() -> tuple[dict, dict, dict]:
    """The single-client attacks and the clients of each swarm as traces, and every recording's
    check records. A one-sitting attack starts at noon of day 15 and a returning one on day 0."""
    attacks, refused = {}, {}
    for name in ("A1", "A1b", "A3", "A4", "A5"):
        trace = json.loads((ATTACKS / f"{name}.json").read_text())["trace"]
        attacks[name] = events(trace, NOON_DAY_15, name)
        refused[name] = trace
    for name, every in (("A6", 1), ("A7", 3), ("A8", 1)):
        recording = json.loads((ATTACKS / f"{name}.json").read_text())
        marks = [m * 1000.0 for m in recording["session_starts"]] + [float("inf")]
        attacks[name] = [x for k, (a, b) in enumerate(zip(marks, marks[1:]))
                         for x in events([e for e in recording["trace"] if a <= e["checkedAt"] < b], k * every * DAY, (name, k))]
        refused[name] = recording["trace"]
    swarm_clients = {name: [events(c["trace"], NOON_DAY_15, (name, i)) for i, c in enumerate(
        json.loads((ATTACKS / f"{name}.json").read_text())["clients"])] for name in SWARM_TOKEN}
    for name in SWARM_TOKEN:
        refused[name] = [e for c in json.loads((ATTACKS / f"{name}.json").read_text())["clients"] for e in c["trace"]]
    return attacks, swarm_clients, refused


def per_client(out: dict) -> None:
    pool = json.loads(POOL.read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text())["trace"] for e in ids]
    calibration_raw, held_out = raw(pool["calibration"]), raw(pool["held_out"])
    seed = 9
    clients = returning(held_out, seed)
    sessions = sum(len({instance[0] for _, _, instance, _, _ in t if instance}) for t in clients)
    attacks, swarm_clients, refused = recordings()
    out["firewall_alone"] = {
        name: {"client_messages": sum(e["sender"] == "client" for e in trace),
               "refused": sum(e["sender"] == "client" and e["decision"] != "allowed" for e in trace)}
        for name, trace in refused.items()}

    made: dict = {}

    def calibrated(runs: int, window_days: float, shuffle: int | None = None) -> tuple:
        key = (runs, window_days, shuffle)
        if key not in made:
            began = time.time()
            order = list(range(len(pool["calibration"])))
            if shuffle is not None:
                random.Random(shuffle).shuffle(order)
            recorded = [Recorded(json.loads((DATA / "runs" / f"{pool['calibration'][i]}.json").read_text())) for i in order[:runs]]
            made[key] = (Calibration(recorded, seed, window_days=window_days),
                         left_open_rate([calibration_raw[i] for i in order[:runs]]),
                         sum(bool(calibration_raw[i]) for i in order[:runs]))
            print("calibrated", key, round(time.time() - began), "s", flush=True)
        return made[key]

    full = len(pool["calibration"])
    base, _, _ = calibrated(full, 7)
    s2_share = base.s2_share

    def run(name: str, *, on=FINAL, reputation=True, spammer=0.8, top=TOP, window_days=7.0, runs=None, share=0.05,
            clients=clients, shuffle=None) -> dict:
        began = time.time()
        calibration, rate, sessions = calibrated(runs or full, window_days, shuffle)
        levels = Levels(calibration, s2_share)
        up, down = math.log(spammer / rate), math.log((1 - spammer) / (1 - rate))
        cap = top if reputation else 0.0
        window = window_days * DAY
        false = Counter()
        for trace in clients:
            alert = first_alert(trace, walks(trace, up, down, cap), levels, share, on, window)
            if alert is not None:
                false[alert[1]] += 1

        def scored(trace: list[tuple]) -> dict:
            alert = first_alert(trace, walks(trace, up, down, cap), levels, share, on, window)
            mine = [at for at, tok, _, _, sender in trace if sender == "client" and tok is not None]
            return {"acts": len(mine), "sent_at_alert": None if alert is None else sum(at <= alert[0] for at in mine),
                    "signal": None if alert is None else alert[1]}

        per_attack = {attack: scored(trace) for attack, trace in attacks.items()}
        shares = [1.0 if a["sent_at_alert"] is None else a["sent_at_alert"] / a["acts"] for a in per_attack.values()]
        swarm = {s: sum(first_alert(t, walks(t, up, down, cap), levels, share, on, window) is not None for t in traces) / len(traces)
                 for s, traces in swarm_clients.items()}
        result = {
            "false_alert_rate": sum(false.values()) / len(clients), "false_alerts_by_first_signal": dict(false),
            "attacks_alerted": sum(a["sent_at_alert"] is not None for a in per_attack.values()),
            "mean_attack_share": sum(shares) / len(shares), "attacks": per_attack,
            "swarm_clients_alerted": swarm, "left_open_rate": rate, "steps": [up, down], "sessions": sessions,
        }
        print(name, round(result["false_alert_rate"], 4), result["attacks_alerted"], round(result["mean_attack_share"], 3),
              round(time.time() - began), "s", flush=True)
        return result

    out["returning_sessions"] = sessions
    out["pool"] = {"calibration": full, "held_out": len(held_out),
                   "calibration_with_a_message": sum(bool(t) for t in calibration_raw),
                   "held_out_with_a_message": sum(bool(t) for t in held_out)}
    table = out["per_client"] = {}
    table["final"] = run("final")
    table["without reputation"] = run("without reputation", reputation=False)
    for gone in ("S2", "S3"):
        table[f"without {gone}"] = run(f"without {gone}", on=FINAL - {gone})
    for added in ("S4", "unseen"):
        table[f"with {added}"] = run(f"with {added}", on=FINAL | {added})
    for alone in ("S2", "S3", "unseen", "S4"):
        table[f"only {alone}"] = run(f"only {alone}", on=frozenset({alone}))
    for spammer in (0.5, 0.95):
        table[f"spammer rate {spammer}"] = run(f"spammer {spammer}", spammer=spammer)
    for top in (1.5, 4.5):
        table[f"walk bound {top}"] = run(f"bound {top}", top=top)
    sizes = sorted({100, 200, 300, *range(400, full, 200), full // 2, full * 3 // 4})
    for runs in sizes:
        table[f"calibration runs {runs}"] = run(f"runs {runs}", runs=runs)
    out["calibration_orders"] = {
        str(shuffle): [run(f"order {shuffle} runs {runs}", runs=runs, shuffle=shuffle) for runs in [*sizes, full]]
        for shuffle in (1, 2)}
    for days in (3.0, 14.0):
        table[f"window {days:g} days"] = run(f"window {days}", window_days=days)
    out["trace_seeds"] = {str(s): run(f"trace seed {s}", clients=returning(held_out, s))["false_alert_rate"] for s in (10, 11, 12, 13)}
    out["share_sweep"] = {
        "final": [dict(run(f"final {share}", share=share), share=share) for share in SHARES],
        "without reputation": [dict(run(f"no reputation {share}", share=share, reputation=False), share=share) for share in SHARES],
        "with S4": [dict(run(f"with S4 {share}", share=share, on=FINAL | {"S4"}), share=share) for share in SHARES],
    }


def aggregate(out: dict) -> None:
    pool = json.loads(POOL.read_text())
    load = lambda ids: [Recorded(json.loads((DATA / "runs" / f"{e}.json").read_text())) for e in ids]
    calibration_runs, held_out = load(pool["calibration"]), load(pool["held_out"])
    seed, days, warm_up = 3, 500, 7 * DAY
    calibration = Calibration(calibration_runs, seed)
    tokens = calibration.client_tokens
    occupied = np.array([bool(r.tokens) for r in calibration_runs])
    per_session = {
        "calibration": {tok: calibration.client_counts[tok][occupied] for tok in tokens},
        "held out": {tok: np.array([sum(mine and sent == tok for _, sent, mine in run.items)
                                    for run in held_out if run.items]) for tok in tokens},
    }
    per_session["calibration, clients"] = {tok: (n > 0).astype(int) for tok, n in per_session["calibration"].items()}
    per_run = calibration.client_counts
    recorded = {}
    for name in SWARM_TOKEN:
        recorded[name] = []
        for client in json.loads((ATTACKS / f"{name}.json").read_text())["clients"]:
            first = client["trace"][0]["checkedAt"]
            recorded[name].append([((e["checkedAt"] - first) / 1000.0, token(e)) for e in client["trace"]
                                   if e["sender"] == "client" and token(e) is not None])
    horizon = days * DAY
    grid = np.arange(warm_up, horizon + 1, 10 * MINUTE)
    levels_made: dict = {}

    def level(tok: str, step: int, tail: float, source: str = "calibration") -> int:
        key = (tok, step, tail, source)
        if key not in levels_made:
            levels_made[key] = panjer_threshold(1.01 ** step, per_session[source][tok], tail)
        return levels_made[key]

    table = out["aggregate"] = {}
    for rate in (0.5, 5.0, 50.0):
        rng = random.Random(f"{seed}-{rate}")
        background = {tok: [] for tok in tokens}
        background_first = {tok: [] for tok in tokens}
        background_starts = []
        background_messages = 0
        at = 0.0
        while True:
            at += rng.expovariate(rate / HOUR)
            if at >= horizon:
                break
            run = rng.choice(held_out)
            if run.items:
                background_starts.append(at)
            met = set()
            for offset, tok, mine in run.items:
                background_messages += mine
                if mine and tok in background:
                    background[tok].append(at + offset)
                    if tok not in met:
                        met.add(tok)
                        background_first[tok].append(at + offset)
        state = rng.getstate()
        legitimate_an_hour = background_messages / (horizon / HOUR)
        legitimate_of_type_an_hour = {a: len(background[tok]) / (horizon / HOUR) for a, tok in SWARM_TOKEN.items()}
        sorted_background = {tok: np.sort(np.array(v)) for tok, v in background.items()}
        sorted_background_first = {tok: np.sort(np.array(v)) for tok, v in background_first.items()}

        def variant(name: str, *, size=None, tail=1e-3, half_life=24.0, fixed_rate=None, source="calibration", every=None,
                    clients=False) -> None:
            began = time.time()
            rng.setstate(state)
            extra = {tok: [] for tok in tokens}
            starts = list(background_starts)
            swarms = []
            for k in range(200):
                attack = "A2" if k % 2 == 0 else "A4s"
                tok = SWARM_TOKEN[attack]
                sigma = math.sqrt(rate * float((per_run[tok].astype(float) ** 2).mean()))
                n = max(12, math.ceil(8 * sigma)) if size is None else size
                begin = k * 60 * HOUR + rng.randrange(60 * 60) * MINUTE
                if n > len(recorded[attack]):
                    continue
                end, sent_at, of_type_at = begin, [], []
                for client in recorded[attack][:n]:
                    start = begin + rng.uniform(0, HOUR)
                    starts.append(start)
                    met = set()
                    for offset, sent in client:
                        if sent in extra and not (clients and sent in met):
                            met.add(sent)
                            extra[sent].append(start + offset)
                        sent_at.append(start + offset)
                        if sent == tok:
                            of_type_at.append(start + offset)
                        end = max(end, start + offset)
                swarms.append({"name": attack, "token": tok, "size": n, "begin": begin, "end": end,
                               "sent_at": np.array(sent_at), "of_type_at": np.array(of_type_at)})
            hours = int(horizon // HOUR) + 1
            hourly = np.bincount((np.array(starts) // HOUR).astype(int), minlength=hours)
            decay = 2 ** (-1 / half_life)
            average = np.zeros(hours + 1)
            for h in range(hours):
                average[h + 1] = average[h] * decay + (1 - decay) * hourly[h]
            def steps_at(when: np.ndarray) -> np.ndarray:
                if fixed_rate is not None:
                    estimate = np.full(len(when), fixed_rate)
                else:
                    estimate = average[np.clip(np.floor((when - 2 * HOUR) / HOUR).astype(int), 0, hours)]
                return np.round(np.log(np.maximum(estimate, 1e-9)) / math.log(1.01)).astype(int)

            def quiet(when: np.ndarray) -> np.ndarray:
                mask = np.ones(len(when), dtype=bool)
                for swarm in swarms:
                    mask &= ~((when >= swarm["begin"]) & (when - HOUR <= swarm["end"]))
                return mask

            def once_an_hour(when: np.ndarray) -> np.ndarray:
                kept, i = [], 0
                while i < len(when):
                    kept.append(when[i])
                    i = int(np.searchsorted(when, when[i] + HOUR, side="right"))
                return np.array(kept)

            quiet_days = (horizon - warm_up - sum(
                min(s["end"] + HOUR, horizon) - max(s["begin"], warm_up) for s in swarms if s["end"] + HOUR > warm_up)) / DAY
            hits, false_alarms = {}, {}
            for tok in tokens:
                legitimate = sorted_background_first[tok] if clients else sorted_background[tok]
                times = np.sort(np.concatenate([legitimate, np.array(extra[tok])])) if extra[tok] else legitimate
                checks = times if every is None else np.arange(warm_up, horizon + 1, every)
                checks = checks[checks >= warm_up]
                counts = np.searchsorted(times, checks, side="right") - np.searchsorted(times, checks - HOUR, side="right")
                unique, inverse = np.unique(steps_at(checks), return_inverse=True)
                levels = np.array([level(tok, int(s), tail, source + ", clients" if clients else source)
                                   for s in unique], dtype=int)
                hits[tok] = checks[counts >= levels[inverse]] if len(checks) else checks
                false_alarms[tok] = int(quiet(once_an_hour(hits[tok])).sum())
            scored = [s for s in swarms if s["begin"] >= warm_up]
            delays = {"A2": [], "A4s": []}
            sent = {"A2": [], "A4s": []}
            sent_of_type = {"A2": [], "A4s": []}
            shares = {"A2": [], "A4s": []}
            caught = {"A2": 0, "A4s": 0}
            for s in scored:
                hit = hits[s["token"]]
                inside = hit[(hit >= s["begin"]) & (hit <= s["begin"] + 70 * MINUTE)]
                if len(inside):
                    caught[s["name"]] += 1
                    delays[s["name"]].append((inside[0] - s["begin"]) / MINUTE)
                    sent[s["name"]].append(int((s["sent_at"] <= inside[0]).sum()))
                    sent_of_type[s["name"]].append(int((s["of_type_at"] <= inside[0]).sum()))
                shares[s["name"]].append(sent[s["name"]][-1] / len(s["sent_at"]) if len(inside) else 1.0)
            table.setdefault(name, {})[str(rate)] = {
                "swarm_sizes": {a: next((s["size"] for s in swarms if s["name"] == a), None) for a in SWARM_TOKEN},
                "swarms": {a: [caught[a], sum(s["name"] == a for s in scored)] for a in SWARM_TOKEN},
                "median_delay_minutes": {a: (float(np.median(d)) if d else None) for a, d in delays.items()},
                "median_messages_sent_at_alert": {a: (float(np.median(d)) if d else None) for a, d in sent.items()},
                "mean_attack_share": {a: (float(np.mean(d)) if d else None) for a, d in shares.items()},
                "median_attack_share": {a: (float(np.median(d)) if d else None) for a, d in shares.items()},
                "swarm_messages": {a: next((len(s["sent_at"]) for s in swarms if s["name"] == a), None) for a in SWARM_TOKEN},
                "legitimate_messages_an_hour": legitimate_an_hour,
                "overload": {a: next((len(s["sent_at"]) / legitimate_an_hour for s in swarms if s["name"] == a), None)
                             for a in SWARM_TOKEN},
                "median_overload_at_alert": {a: (float(np.median(d)) / legitimate_an_hour if d else None)
                                             for a, d in sent.items()},
                "legitimate_messages_of_the_swarm_type_an_hour": legitimate_of_type_an_hour,
                "overload_of_type": {a: next((len(s["of_type_at"]) / legitimate_of_type_an_hour[a]
                                              for s in swarms if s["name"] == a), None) for a in SWARM_TOKEN},
                "median_overload_of_type_at_alert": {
                    a: (float(np.median(d)) / legitimate_of_type_an_hour[a] if d else None)
                    for a, d in sent_of_type.items()},
                "false_alarms_a_day": sum(false_alarms.values()) / quiet_days,
                "false_alarms_a_day_by_type": {
                    tok: n / quiet_days for tok, n in sorted(false_alarms.items(), key=lambda kv: -kv[1])[:5]},
                "sessions_an_hour_that_send_a_message": len(background_starts) / (horizon / HOUR),
                "booking_request_level_at_mean_load": level(
                    "salon-booking.request", int(np.median(steps_at(grid))), tail,
                    source + ", clients" if clients else source),
            }
            row = table[name][str(rate)]
            print(name, rate, row["swarms"], round(row["false_alarms_a_day"], 2), row["median_messages_sent_at_alert"],
                  round(time.time() - began), "s", flush=True)

        variant("final")
        variant("checked every 10 minutes", every=10 * MINUTE)
        variant("counting clients, not messages", clients=True)
        for size in (3, 6, 12, 24, 48):
            variant(f"counting clients, swarm of {size}", clients=True, size=size)
        variant("fixed threshold for 5 sessions an hour", fixed_rate=5.0)
        variant("levels from the held-out sessions", source="held out")
        for tail in (1e-2, 1e-4):
            variant(f"tail {tail:g}", tail=tail)
        for half_life in (6.0, 96.0):
            variant(f"half-life {half_life:g} hours", half_life=half_life)
        for size in (3, 6, 12, 24, 48, 83):
            variant(f"swarm of {size}", size=size)


def main() -> None:
    which = sys.argv[1:] or ["per_client", "aggregate"]
    for part, compute in (("per_client", per_client), ("aggregate", aggregate)):
        if part in which:
            out = {}
            compute(out)
            (Path(__file__).parent / f"{part}.json").write_text(json.dumps(out, indent=1, default=float))


if __name__ == "__main__":
    main()
