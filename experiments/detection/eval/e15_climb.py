"""The hillclimb on E15 (run log, "E15 hillclimb"): how close the detector on inferred types
comes to the detector on check records as its inferred records get more of what a check
record carries. Not registered: every step was chosen after E15's result and is scored on
E15's recordings.

    python e15_climb.py clients [<step> ...]   steps on single clients, all of `STEPS` by default
    python e15_climb.py server <step>          one step server-wide
    python e15_climb.py robust <step>          one step on single clients under other draws
    python e15_climb.py                        the parts as `e15_climb.json`, beside the norm arm

The detector's code is untouched. `Calibration`, `Levels`, `first_alert` and `walks` read the
inferred records as they read check records, and `e14.py → server_wide` scores the four
server-wide signatures on client message types under `split`.

A step says what an inferred record carries. `classifier` and `minimum` give a message its
types, as in E15: a message counts once for each type, and a client message with no type has
the type `none`. With `server` the front desk's replies carry the server message types of the
norms, so the count of a type over seven days covers both senders, and a reply with no type
is left out as a refused server message is. With `reputation` the walk of the final detector
is on. It needs an exchange for each message and the messages that end one, and free text
has neither, so three mappings stand in: a chat is a conversation, the messages of one norm
in a chat are one exchange, and a message whose type is in `ending_acts.json` ends its
exchange. `longer` reads the answers that were cut off as asked again with more tokens.
`agreed` keeps a type only when both classifiers give it. With `sure`, a message also counts
under a second type, the first marked as sure, for each type the classifier gives it with at
least that probability, so the detector counts every type at two levels of confidence and
shares its budget over both as it does over any two types. `window_days` is how far back a
client's counts look, seven days in the final detector: it changes the detector, not the
records, and is here to tell a limit of the records from a limit of the signature.
"""

from __future__ import annotations

import json
import math
import random
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parent / "freetext"))
import e14  # noqa: E402
import ensemble as en  # noqa: E402
import labels  # noqa: E402
import records  # noqa: E402
from detector import DATA, DAY, Calibration  # noqa: E402
from e14 import SEEDS, SHARE, TRACE_SEED, attack_row  # noqa: E402
from evaluate import ENDING, FINAL, SHARES, TOP, Levels, first_alert, walks  # noqa: E402
from evaluate import left_open_rate as declared_left_open_rate  # noqa: E402
from evaluate import events as declared_events  # noqa: E402

PARTS = HERE / "e15_climb_parts"
OTHER_SEEDS = (17, 18, 19, 20)
SUBSAMPLES, KEPT = (1, 2, 3, 4), 0.75
"""The draws of `robust`: other seeds for the calibration's simulated clients and the held-out
clients, and random orders of the calibration visits of which the first `KEPT` are used."""
ROBUST_SHARES = (0.035, SHARE)
NONE = labels.NONE
SPAMMER = 0.8
"""The share of exchanges a spammer leaves open, as `evaluate.py → per_client` sets it."""
STEPS = {
    "client types": {"classifier": "jev"},
    "at the firewall's minimum": {"classifier": "jev", "minimum": 0.8},
    "both senders": {"classifier": "jev", "minimum": 0.8, "server": True},
    "with reputation": {"classifier": "jev", "minimum": 0.8, "server": True, "reputation": True},
    "both senders, fourteen days": {"classifier": "jev", "minimum": 0.8, "server": True, "window_days": 14},
    "both senders, over a half": {"classifier": "jev", "server": True},
    "both senders, minimum 0.65": {"classifier": "jev", "minimum": 0.65, "server": True},
    "both senders, minimum 0.9": {"classifier": "jev", "minimum": 0.9, "server": True},
    "both senders, minimum 0.95": {"classifier": "jev", "minimum": 0.95, "server": True},
    "both senders, two minimums": {"classifier": "jev", "minimum": 0.8, "sure": 0.9, "server": True},
    "client types, two minimums": {"classifier": "jev", "minimum": 0.8, "sure": 0.9},
    "with reputation, over a half": {"classifier": "jev", "server": True, "reputation": True},
    "haiku, client types": {"classifier": "haiku"},
    "haiku, cut-off answers asked again": {"classifier": "haiku", "longer": True},
    "haiku, both senders": {"classifier": "haiku", "longer": True, "server": True},
    "haiku, with reputation": {"classifier": "haiku", "longer": True, "server": True, "reputation": True},
    "agreed, client types": {"classifier": "haiku", "longer": True, "agreed": True},
    "agreed, both senders": {"classifier": "haiku", "longer": True, "agreed": True, "server": True},
    "agreed, with reputation": {"classifier": "haiku", "longer": True, "agreed": True, "server": True, "reputation": True},
}
"""Each step by name. The first four are the ladder on Jev's labels. `agreed` takes Jev's
types over a half."""
READ = ("classifier", "minimum", "server", "longer", "agreed", "sure")
SURE = ", sure"
"""The options of a step that say how its records are read. The rest set the detector."""


class Run:
    """A visit as inferred records: each type of each message as (seconds since the visit's
    first message, type, chat, sender), in time order. `items` and `tokens` are what
    `Calibration` and `system.py → legitimate` read of a run."""

    def __init__(self, label: str, found: list[tuple]):
        self.event, self.found = label, found
        self.items = [(offset, tok, sender == "client") for offset, tok, _, sender in found]
        self.tokens = [tok for _, tok, _, _ in found]

    def trace(self, start: float, visit: int) -> list[tuple]:
        """The visit as `evaluate.py → events` gives a run: (time, type, exchange, whether it
        ends the exchange, sender). The exchange of a message is its chat and its norm, and
        a message with no type is in none, as a refused message is."""
        return [(start + offset, tok, None if tok == NONE else ((visit, chat), tok.partition(".")[0]), tok in ENDING, sender)
                for offset, tok, chat, sender in self.found]


class Inferred:
    """The labels of one step read back as runs."""

    def __init__(self, classifier: str, minimum: float | None = None, server: bool = False, longer: bool = False, agreed: bool = False,
                 sure: float | None = None, folders: tuple = labels.REGISTERED):
        self.minimum, self.sure, self.missing, self.made = minimum, sure, 0, {}
        senders = ("client", "server") if server else ("client",)
        self.found = {sender: [labels.Labels(classifier, sender, longer, folders)] + ([labels.Labels("jev", sender, folders=folders)] if agreed else [])
                      for sender in senders}

    def kinds(self, sender: str, visit, chat: int, k: int) -> list[str]:
        """The types of one message: those every classifier of the step gives it, read at
        `minimum` where the classifier answers with probabilities."""
        shown, given = visit.shown(chat, k, labels.LAST[sender]), []
        for found in self.found[sender]:
            answer = found.answer(shown)
            if answer is None:
                self.missing += 1
                return []
            if self.minimum is None or "yes" not in answer:
                given.append(set(answer["types"]))
            else:
                given.append({kind for kind, p in zip(found.kinds, answer["yes"]) if p >= self.minimum})
        found = [kind for kind in labels.KINDS[sender] if all(kind in types for types in given)]
        if self.sure is not None:
            found += [kind + SURE for kind, p in zip(labels.KINDS[sender], answer["yes"]) if p >= self.sure]
        return found

    def run(self, visit) -> Run:
        if visit.label not in self.made:
            found = [(offset, kind, chat, "client") for offset, chat, k in visit.messages for kind in self.kinds("client", visit, chat, k) or [NONE]]
            if "server" in self.found:
                found += [(offset, kind, chat, "server") for offset, chat, k in visit.replies for kind in self.kinds("server", visit, chat, k)]
            self.made[visit.label] = Run(visit.label, sorted(found, key=lambda item: item[0]))
        return self.made[visit.label]

    def client(self, client: list) -> list[tuple]:
        """A client, visits at times, as the trace `first_alert` and `walks` read."""
        return sorted((e for number, (start, visit) in enumerate(client) for e in self.run(visit).trace(start, number)), key=lambda e: e[0])


def left_open_rate(traces: list[list[tuple]]) -> float:
    """The share of exchanges that end with the server having spoken last, among those and
    the ones that ended, over runs given as traces. The steps are those of
    `evaluate.py → left_open_rate`, which reads check records."""
    left = ended = 0
    for trace in traces:
        last: dict = {}
        for _, _, instance, ends, sender in trace:
            if instance is not None and last.get(instance) != "ended":
                last[instance] = "ended" if ends else sender
        ended += sum(v == "ended" for v in last.values())
        left += sum(v == "server" for v in last.values())
    return left / (left + ended)


class Detector:
    """The final detector's two client signatures on inferred records, set as
    `evaluate.py → per_client` sets them on check records."""

    def __init__(self, runs: list[Run], seed: int, reputation: bool = False, window_days: float = 7):
        self.calibration = Calibration(runs, seed, window_days=window_days)
        self.levels, self.window = Levels(self.calibration, self.calibration.s2_share), window_days * DAY
        self.rate = left_open_rate([run.trace(0.0, 0) for run in runs]) if reputation else None
        self.steps = (math.log(SPAMMER / self.rate), math.log((1 - SPAMMER) / (1 - self.rate))) if reputation else (0.0, 0.0)
        self.top = TOP if reputation else 0.0

    def watched(self, trace: list[tuple]) -> tuple:
        return trace, walks(trace, *self.steps, self.top)

    def alert(self, watched: tuple, share: float) -> tuple | None:
        """The time and the signal of the client's first alert."""
        return first_alert(*watched, self.levels, share, FINAL, self.window)

    def setting(self, share: float) -> dict:
        """The levels of a client whose walk is at zero, and of one whose walk is at its top."""
        out = {}
        for label, walk in (("levels", 0.0), ("levels_at_the_top_of_the_walk", self.top)):
            conversations, messages, _ = self.levels.at(share, walk)
            out[label] = {"conversations": conversations, "messages": dict(zip(self.calibration.alphabet, messages))}
        return out if self.top else {"levels": out["levels"]}

    def within(self, practice: list[tuple], target: float) -> float:
        """The highest alert share whose levels name at most `target` of the clients of
        `practice`, tried from the loosest down as `e15.py → Detector.matched` tries them."""
        seen = set()
        for share in np.geomspace(1.0, 1e-4, 400):
            key = tuple((c, tuple(m)) for c, m, _ in (self.levels.at(float(share), 0.0), self.levels.at(float(share), self.top)))
            if key not in seen:
                seen.add(key)
                if np.mean([self.alert(w, float(share)) is not None for w in practice]) <= target:
                    return float(share)
        raise AssertionError


def at_share(detector: Detector, share: float, watched: dict, attacks: dict) -> dict:
    """One alert share: the clients it names and when each attack's recordings are alerted on."""
    alerts = {a: [detector.alert(w, share) for w in found] for a, found in watched["attacks"].items()}
    rows = {a: attack_row(attacks[a], [None if found is None else found[0] for found in alerts[a]]) for a in alerts}
    for a, row in rows.items():
        row["signals"] = sorted({found[1] for found in alerts[a] if found is not None})
    quiet = [detector.alert(w, share) for w in watched["quiet"]]
    return {"share": share, "setting": detector.setting(share), "false_alert_rate": float(np.mean([found is not None for found in quiet])),
            "attacks": rows, "attacks_detected": sum(row["detected"] for row in rows.values()),
            "swarm_clients_named": {s: float(np.mean([detector.alert(w, share) is not None for w in found])) for s, found in watched["swarms"].items()}}


def step_clients(name: str, calibration: list, practice: list, quiet: list, attacks: dict, lone: dict, folders: tuple = labels.REGISTERED) -> dict:
    """One step on single clients: at the detector's own setting for each alert share of
    `evaluate.py → SHARES`, and at the highest share whose levels name at most `SHARE` of the
    clients drawn from the calibration visits. The labels are read from `folders`."""
    began = time.time()
    reader = Inferred(**{k: v for k, v in STEPS[name].items() if k in READ}, folders=folders)
    detector = Detector([reader.run(v) for v in calibration], TRACE_SEED, **{k: v for k, v in STEPS[name].items() if k not in READ})
    see = lambda clients: [detector.watched(reader.client(c)) for c in clients]
    watched = {"quiet": see(quiet), "attacks": {a: see(found) for a, found in attacks.items()}, "swarms": {s: see(found) for s, found in lone.items()}}
    within = detector.within(see(practice), SHARE)
    out = {"step": STEPS[name], "types_of_the_calibration_visits": len(detector.calibration.alphabet), "labels_missing": reader.missing,
           "left_open_rate": detector.rate, "walk_steps": list(detector.steps),
           "own setting": [at_share(detector, share, watched, attacks) for share in sorted({*SHARES, SHARE})],
           "within the alert share": at_share(detector, within, watched, attacks)}
    print(name, "clients scored", round(time.time() - began), "s", flush=True)
    return out


def recorded() -> tuple[dict, dict]:
    """Each attack's recordings and each swarm's clients, as clients."""
    return ({name: [records.attack_client(r) for r in records.attack_recordings(name)] for name in records.SINGLE},
            {name: [[(0.0, v)] for v in records.swarm_clients(name)] for name in records.SWARMS})


def robust(name: str) -> list[dict]:
    """One step under other draws than the one it was read on: each of `OTHER_SEEDS` in place
    of `TRACE_SEED`, and the seed kept with a random `KEPT` of the calibration visits."""
    calibration, held_out, _ = records.pool()
    attacks, lone = recorded()
    reader = Inferred(**{k: v for k, v in STEPS[name].items() if k in READ})
    out = []
    for seed, order in [(seed, None) for seed in OTHER_SEEDS] + [(TRACE_SEED, order) for order in SUBSAMPLES]:
        visits = list(calibration)
        if order is not None:
            random.Random(order).shuffle(visits)
            visits = visits[:round(KEPT * len(visits))]
        detector = Detector([reader.run(v) for v in visits], seed, **{k: v for k, v in STEPS[name].items() if k not in READ})
        see = lambda found: [detector.watched(reader.client(c)) for c in found]
        watched = {"quiet": see(records.returning(held_out, seed)), "attacks": {a: see(found) for a, found in attacks.items()}, "swarms": {}}
        for share in ROBUST_SHARES:
            row = at_share(detector, share, watched, attacks)
            out.append({"seed": seed, "calibration_visits": len(visits), "order": order, "share": share, "false_alert_rate": row["false_alert_rate"],
                        "attacks_detected": row["attacks_detected"], "missed": [a for a, r in row["attacks"].items() if not r["detected"]],
                        "share_at_alert": {a: r["share_at_alert"] for a, r in row["attacks"].items()}})
            print(name, {k: v for k, v in out[-1].items() if k != "share_at_alert"}, flush=True)
    return out


def clients(names: list[str]) -> None:
    calibration, held_out, _ = records.pool()
    practice, quiet = records.returning(calibration, TRACE_SEED), records.returning(held_out, TRACE_SEED)
    attacks, lone = recorded()
    for name in names:
        (PARTS / f"clients {name}.json").write_text(json.dumps(step_clients(name, calibration, practice, quiet, attacks, lone), indent=1, default=float))


def server(name: str, held_out: list | None = None, swarms: dict | None = None, folders: tuple = labels.REGISTERED, set_on: list | None = None) -> dict:
    """One step server-wide, on the types of client messages: E13's smallest swarm at each
    load, as `e15.py → server` scores a classifier. The held-out visits and each swarm's
    clients are E15's unless given, and `set_on` is visits for `e14.py → server_wide` to set
    the signatures on in place of the held-out ones."""
    calibration, pooled, _ = records.pool()
    held_out = pooled if held_out is None else held_out
    swarms = {s: records.swarm_clients(s) for s in records.SWARMS} if swarms is None else swarms
    reader = Inferred(**{k: v for k, v in STEPS[name].items() if k in READ and k != "server"}, folders=folders)
    calibration_runs, held = [reader.run(v) for v in calibration], [reader.run(v) for v in held_out]
    occupied = [run for run in calibration_runs if run.items]
    tokens = sorted({tok for run in occupied for tok in run.tokens})
    counts = {tok: np.array([run.tokens.count(tok) for run in occupied]) for tok in tokens}
    per_session = {"messages": counts, "clients": {tok: (n > 0).astype(int) for tok, n in counts.items()}}
    recordings = {s: [[(offset, tok) for offset, tok, _ in reader.run(v).items] for v in found] for s, found in swarms.items()}
    found = e14.server_wide(calibration_runs, held, tokens, per_session, recordings, SEEDS, en.LOADS,
                            set_on=None if set_on is None else [reader.run(v) for v in set_on])
    return {"streams": len(tokens), "labels_missing": reader.missing,
            "loads": {rate: {"false_alarms_a_week": row["systems"]["counts"]["false_alarms_a_week"],
                             "smallest_size": {family: {s: sizes["counts"] for s, sizes in by_name.items()} for family, by_name in row["smallest_size"].items()}}
                      for rate, row in found.items()}}


def label_costs(visits: list | None = None, folders: tuple = labels.REGISTERED) -> dict:
    """What the labels of each classifier and sender cost over the visits, every recording of
    E15 unless given: how many failed, and how many of the failed ones a longer answer read."""
    import monitors

    visits, out = monitors.every_visit() if visits is None else visits, {}
    for classifier in labels.CLASSIFIERS:
        for sender in labels.KINDS:
            found, again = labels.Labels(classifier, sender, folders=folders), labels.Labels(classifier, sender, True, folders)
            keys = {monitors.key_of(found.model, asked) for _, asked in labels.requests(classifier, visits, sender)}
            answers = [found.known[key] for key in keys if key in found.known]
            if not answers:
                continue
            row = out[f"{classifier}, {sender} messages"] = {
                "answers": len(answers), "missing": len(keys) - len(answers), "calls": sum(a["asked"] for a in answers),
                "failed": sum(a["failed"] for a in answers), "input_tokens": sum(a["input_tokens"] for a in answers),
                "output_tokens": sum(a["output_tokens"] for a in answers), "seconds_a_message": e14.median([a["seconds"] for a in answers]),
                "no_type_as_labelled": float(np.mean([not a["types"] for a in answers])), "types_a_message_as_labelled": float(np.mean([len(a["types"]) for a in answers]))}
            longer = [again.known[key] for key in keys if key in again.known and again.known[key].get("max_tokens")]
            if longer:
                row["asked_again_with_a_longer_answer"] = {"answers": len(longer), "failed": sum(a["failed"] for a in longer),
                                                          "input_tokens": sum(a["input_tokens"] for a in longer), "output_tokens": sum(a["output_tokens"] for a in longer)}
            if found.model in e14.PRICES:
                into, back = e14.PRICES[found.model]
                tokens = [row["input_tokens"] + sum(a["input_tokens"] for a in longer), row["output_tokens"] + sum(a["output_tokens"] for a in longer)]
                row["dollars"] = (tokens[0] * into + tokens[1] * back) / 1e6
    return out


def norm_arm() -> dict:
    """The detector on check records, from `per_client.json` and E14's record of it, and this
    file's left-open rate on its calibration runs beside the one `evaluate.py` computes."""
    scored = json.loads((HERE / "per_client.json").read_text())
    pool = json.loads((DATA / "pool_extended.json").read_text())
    raw = [json.loads((DATA / "runs" / f"{e}.json").read_text())["trace"] for e in pool["calibration"]]
    row = lambda found: {"false_alert_rate": found["false_alert_rate"],
                         "attacks": {a: {"messages": r["acts"], "sent_at_alert": r["sent_at_alert"], "signal": r["signal"],
                                         "share_at_alert": None if r["sent_at_alert"] is None else r["sent_at_alert"] / r["acts"]}
                                     for a, r in found["attacks"].items()}}
    return {"final": row(scored["per_client"]["final"]), "without reputation": row(scored["per_client"]["without reputation"]),
            "sweep": {label: [dict(row(found), share=found["share"]) for found in scored["share_sweep"][label]] for label in ("final", "without reputation")},
            "smallest_size": json.loads((HERE / "e14.json").read_text())["detector_on_check_records"]["smallest_size"],
            "left_open_rate": {"evaluate.py": declared_left_open_rate(raw), "this file": left_open_rate([declared_events(t, 0.0, 0) for t in raw])}}


def main() -> None:
    PARTS.mkdir(exist_ok=True)
    if len(sys.argv) > 1 and sys.argv[1] == "clients":
        clients(sys.argv[2:] or list(STEPS))
        return
    if len(sys.argv) > 2 and sys.argv[1] in ("server", "robust"):
        made = {"server": server, "robust": robust}[sys.argv[1]](sys.argv[2])
        (PARTS / f"{sys.argv[1]} {sys.argv[2]}.json").write_text(json.dumps(made, indent=1, default=float))
        return
    read = lambda kind: {p.stem.removeprefix(f"{kind} "): json.loads(p.read_text()) for p in sorted(PARTS.glob(f"{kind} *.json"))}
    out = {"detector on check records": norm_arm(), "clients": read("clients"), "server": read("server"), "other draws": read("robust"),
           "labels": label_costs()}
    (HERE / "e15_climb.json").write_text(json.dumps(out, indent=1, default=float))


if __name__ == "__main__":
    main()
