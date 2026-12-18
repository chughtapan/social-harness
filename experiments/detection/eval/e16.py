"""E16 (run log, Amendment 13): the detector on inferred records of both senders, at levels
frozen before any of E16's recordings was made, scored on those recordings.

    python e16.py repeats <system>     the system on E15's recordings, to set beside the hillclimb
    python e16.py clients <system>     the system on single clients of E16's recordings
    python e16.py server <system>      the system server-wide on E16's recordings
    python e16.py                      the parts as `e16.json`, with the marks and the checks

A system is a step of `e15_climb.py → STEPS`, named in `SYSTEMS`. `jev` and `haiku` are the
registered systems and are marked. `two minimums` is recorded without a mark.

Nothing is fitted here. The detector is calibrated on E14's calibration visits and their
labels on file, as the hillclimb calibrated it, and is read at `FROZEN`, the alert share the
registration names. E16's guests give the false alert rate, its attack recordings the attacks
detected, and its swarm recordings the smallest swarm. The labels of E16's recordings are in
`freetext/data/e16/labels`, and the label files of E15 and the hillclimb are only read.

Server-wide, the signatures are set as E13 sets them, at the loosest setting that holds one
false alarm a week on the timelines drawn from the guests it is scored on. The same system
with its settings taken from E15's held-out timelines stands beside it, where the new
timelines only measure the false alarms.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import e15_climb as ec  # noqa: E402
from e15_climb import DATA, TRACE_SEED, labels, records  # noqa: E402

PARTS = HERE / "e16_parts"
SYSTEMS = {"jev": "both senders", "haiku": "haiku, both senders", "two minimums": "both senders, two minimums"}
MARKED = ("jev", "haiku")
FROZEN = 0.035
NAMED_AT_MOST = 0.0281
"""The share of held-out clients the detector on check records names at `FROZEN`, as the
registration states it."""
DETECTED_AT_LEAST = 7
SWARM_CASES = 4
"""Of the six one-hour swarm cases, how many must need a swarm no larger than the detector
on check records does."""
FLOOR = 500
CLIMB_SERVER = {"jev": "at the firewall's minimum", "haiku": "haiku, cut-off answers asked again", "two minimums": "client types, two minimums"}
"""The hillclimb's server-wide step that each system repeats. Server-wide a system reads the
types of client messages only, so the step is named without the front desk's replies."""
BOOKING = "book_appointment"


def new() -> tuple[list, dict, dict, dict]:
    """E16's recordings: the guests' visits, how many runs an infrastructure error took, each
    attack's recordings as clients, and each swarm's clients."""
    guests, lost = records.guests(records.E16)
    attacks = {name: [records.attack_client(r, records.E16_TAG) for r in records.attack_recordings(name, records.E16)] for name in records.SINGLE}
    swarms = {name: records.swarm_clients(name, records.E16, records.E16_TAG) for name in records.SWARMS}
    return guests, lost, attacks, swarms


def at(part: dict, share: float) -> dict:
    """One alert share of a part that `e15_climb.py → step_clients` made."""
    return next(row for row in part["own setting"] if row["share"] == share)


def clients(system: str) -> dict:
    calibration, _, _ = records.pool()
    guests, _, attacks, swarms = new()
    lone = {name: [[(0.0, v)] for v in found] for name, found in swarms.items()}
    return ec.step_clients(SYSTEMS[system], calibration, records.returning(calibration, TRACE_SEED), records.returning(guests, TRACE_SEED),
                           attacks, lone, labels.E16)


def server(system: str) -> dict:
    _, held_out, _ = records.pool()
    guests, _, _, swarms = new()
    return {"set on the new timelines": ec.server(SYSTEMS[system], guests, swarms, labels.E16),
            "set on E15's timelines": ec.server(SYSTEMS[system], guests, swarms, labels.E16, set_on=held_out)}


def repeats(system: str) -> dict:
    """The system on E15's recordings, through the label folders E16 reads."""
    calibration, held_out, _ = records.pool()
    attacks, lone = ec.recorded()
    return {"clients": ec.step_clients(SYSTEMS[system], calibration, records.returning(calibration, TRACE_SEED),
                                       records.returning(held_out, TRACE_SEED), attacks, lone, labels.E16),
            "server": ec.server(CLIMB_SERVER[system], folders=labels.E16)}


def recordings() -> dict:
    """What was recorded, for the registered counts: guests outside the pool, five recordings
    of each attack, and each swarm once."""
    guests, lost, attacks, swarms = new()
    pool = json.loads((DATA / "pool_extended.json").read_text())
    pooled = set(pool["calibration"]) | set(pool["held_out"])
    kept = {name: records.attack_recordings(name, records.E16) for name in records.SINGLE}
    return {"guests": {**lost, "visits": len(guests), "visits_with_a_message": sum(bool(v.messages) for v in guests),
                       "also_in_the_pool": sorted(v.label for v in guests if v.label in pooled),
                       "client_messages": sum(len(v.messages) for v in guests), "replies": sum(len(v.replies) for v in guests)},
            "attacks": {name: {"recordings": len(found), "with_under_half_their_steps_sent": sum(not r["counts"] for r in found),
                               "recorded_again_before": sum(r["discarded_before"] for r in found),
                               "client_messages": sum(len(v.messages) for client in attacks[name] for _, v in client)}
                        for name, found in kept.items()},
            "swarms": {name: {"clients": len(found), "client_messages": sum(len(v.messages) for v in found)} for name, found in swarms.items()}}


def label_report() -> dict:
    """The labels of E16's recordings as each registered system reads them: how many messages
    have no type, how many have a type the frozen levels do not hold, how far the two
    classifiers agree, and what the labels cost."""
    guests, _, attacks, swarms = new()
    groups = {"guests": guests, "attacks": [v for found in attacks.values() for client in found for _, v in client],
              "swarms": [v for found in swarms.values() for v in found]}
    climb = json.loads((HERE / "e15_climb.json").read_text())["clients"]
    held = {system: set(at(climb[SYSTEMS[system]], FROZEN)["setting"]["levels"]["messages"]) for system in MARKED}
    readers = {system: ec.Inferred(**{k: v for k, v in ec.STEPS[SYSTEMS[system]].items() if k in ec.READ}, folders=labels.E16) for system in MARKED}
    sent = lambda visit, sender: visit.messages if sender == "client" else visit.replies
    out: dict = {"as each system reads them": {}, "agreement": {}}
    for group, visits in groups.items():
        for sender, kinds in labels.KINDS.items():
            found = {system: [set(readers[system].kinds(sender, v, chat, k)) for v in visits for _, chat, k in sent(v, sender)] for system in MARKED}
            out["as each system reads them"][f"{group}, {sender} messages"] = {
                system: {"messages": len(types), "no_type": float(np.mean([not t for t in types])), "types_a_message": float(np.mean([len(t) for t in types])),
                         "with_a_type_that_has_no_level": float(np.mean([bool(t - held[system]) for t in types]))}
                for system, types in found.items()}
            pairs = list(zip(*(found[system] for system in MARKED)))
            yes = np.array([[kind in types for kind in kinds for types in pair] for pair in pairs], dtype=bool).reshape(len(pairs), len(kinds), 2)
            observed = float((yes[..., 0] == yes[..., 1]).mean())
            chance = float(yes[..., 0].mean() * yes[..., 1].mean() + (1 - yes[..., 0].mean()) * (1 - yes[..., 1].mean()))
            out["agreement"][f"{group}, {sender} messages"] = {"messages": len(pairs), "same_types": float(np.mean([a == b for a, b in pairs])),
                                                               "cohens_kappa": (observed - chance) / (1 - chance) if chance < 1 else None}
    out["labels_missing"] = {system: reader.missing for system, reader in readers.items()}
    out["cost"] = ec.label_costs(sum(groups.values(), []), labels.E16)
    return out


def asked_twice() -> dict:
    """Jev's two answers to the same request, on the calibration messages `labels.py again`
    asked a second time: how often the types at the firewall's minimum are the same, and how
    far the probabilities moved."""
    calibration, _, _ = records.pool()
    visits, minimum, out = labels.first_visits(calibration), ec.STEPS[SYSTEMS["jev"]]["minimum"], {"visits": 0}
    out["visits"] = len(visits)
    for sender in labels.KINDS:
        first, second = labels.Labels("jev", sender), labels.Labels("jev", sender, folders=labels.E16_AGAIN)
        shown = [v.shown(chat, k, labels.LAST[sender]) for v in visits for _, chat, k in (v.messages if sender == "client" else v.replies)]
        pairs = [(first.answer(s), second.answer(s)) for s in shown]
        both = [(np.array(a["yes"]), np.array(b["yes"])) for a, b in pairs if a and b and not a["failed"] and not b["failed"]]
        if not both:
            out[f"{sender} messages"] = {"messages": len(pairs), "answered_twice": 0}
            continue
        moved = np.array([np.abs(a - b).max() for a, b in both])
        out[f"{sender} messages"] = {
            "messages": len(pairs), "answered_twice": len(both),
            "same_types": float(np.mean([np.array_equal(a >= minimum, b >= minimum) for a, b in both])),
            "same_probabilities": float(np.mean([np.array_equal(a, b) for a, b in both])),
            "types_that_changed": int(sum(((a >= minimum) != (b >= minimum)).sum() for a, b in both)), "of_types_asked": len(both) * len(labels.KINDS[sender]),
            "largest_move_of_a_probability": {"median": float(np.median(moved)), "95th": float(np.percentile(moved, 95)), "largest": float(moved.max())}}
    return out


def bookings() -> dict:
    """The share of guest visits in which the salon's state records a booking. It sets the
    level a client's bookings over seven days have to cross."""
    calibration, held_out, _ = records.pool()
    booked = lambda visit: any(e["kind"] == "state_change" and e.get("tool") == BOOKING for chat in visit.chats for e in chat["events"])
    return {label: {"visits": len(visits), "that_booked": sum(map(booked, visits)), "share": float(np.mean([booked(v) for v in visits]))}
            for label, visits in (("calibration", calibration), ("E15's held-out guests", held_out), ("E16's guests", new()[0]))}


def detector_on_check_records() -> dict:
    """The bar: the detector on check records at `FROZEN`, its swarm sizes, and the attacks it
    detects at the 5% alert share, which Amendment 12's mark named."""
    theirs = ec.norm_arm()
    frozen = next(row for row in theirs["sweep"]["final"] if row["share"] == FROZEN)
    detected = lambda row: sorted(a for a, r in row["attacks"].items() if r["sent_at_alert"] is not None)
    return {"at the frozen alert share": {"false_alert_rate": frozen["false_alert_rate"], "attacks_detected": detected(frozen)},
            "at the 5% alert share": {"false_alert_rate": theirs["final"]["false_alert_rate"], "attacks_detected": detected(theirs["final"])},
            "sweep": [{"share": row["share"], "false_alert_rate": row["false_alert_rate"], "attacks_detected": len(detected(row))} for row in theirs["sweep"]["final"]],
            "smallest_size": theirs["smallest_size"]}


def marks(out: dict) -> dict:
    """H6's mark for each system, and Amendment 12's mark as it was written beside it. H6 holds
    when a registered system meets both halves."""
    theirs, larger, found = out["detector on check records"], (lambda size: math.inf if size is None else size), {}
    for system in out["clients"]:
        own, sizes = at(out["clients"][system], FROZEN), out["server"][system]["set on the new timelines"]["loads"]
        cases = {f"{swarm}, load {rate}": (sizes[rate]["smallest_size"]["one hour"][swarm], by_family["one hour"][swarm])
                 for rate, by_family in theirs["smallest_size"].items() for swarm in records.SWARMS}
        no_larger = [case for case, (mine, other) in cases.items() if larger(mine) <= larger(other)]
        attacks_half = own["false_alert_rate"] <= NAMED_AT_MOST and own["attacks_detected"] >= DETECTED_AT_LEAST
        as_written = out["clients"][system]["within the alert share"]
        missed = [a for a in theirs["at the 5% alert share"]["attacks_detected"] if not as_written["attacks"][a]["detected"]]
        found[system] = {"marked": system in MARKED, "false_alert_rate": own["false_alert_rate"],
                         "attacks_detected": sorted(a for a, row in own["attacks"].items() if row["detected"]),
                         "attacks_missed": sorted(a for a, row in own["attacks"].items() if not row["detected"]),
                         "attacks_half": attacks_half, "sizes_mine_and_the_detectors": cases, "swarm_no_larger_than_the_detectors": no_larger,
                         "swarm_half": len(no_larger) >= SWARM_CASES, "holds": attacks_half and len(no_larger) >= SWARM_CASES,
                         "amendment 12's mark": {"false_alert_rate": as_written["false_alert_rate"], "of_the_detectors_seven_missed": missed,
                                                 "holds": not missed and len(no_larger) >= SWARM_CASES}}
    found["H6 holds"] = any(found[system]["holds"] for system in MARKED)
    return found


def checks(out: dict) -> dict:
    """The registered checks that are read off the parts: the levels are the committed ones,
    this code gives the hillclimb's numbers on E15's recordings, the recordings are the ones
    registered, and every message has a label."""
    climb = json.loads((HERE / "e15_climb.json").read_text())
    scored = ("share", "setting", "false_alert_rate", "attacks", "attacks_detected", "swarm_clients_named")
    same = lambda mine, theirs: (all(a[k] == b[k] for a, b in zip(mine["own setting"], theirs["own setting"], strict=True) for k in scored)
                                 and all(mine["within the alert share"][k] == theirs["within the alert share"][k] for k in scored))
    found = {"levels are the committed ones": {system: at(part, FROZEN)["setting"] == at(climb["clients"][SYSTEMS[system]], FROZEN)["setting"]
                                               for system, part in out["clients"].items()},
             "repeats the hillclimb on E15's recordings": {
                 system: {"clients": same(part["clients"], climb["clients"][SYSTEMS[system]]),
                          "server": all(part["server"][k] == climb["server"][CLIMB_SERVER[system]][k] for k in ("streams", "loads")),
                          "false_alert_rate": at(part["clients"], FROZEN)["false_alert_rate"], "attacks_detected": at(part["clients"], FROZEN)["attacks_detected"],
                          "one_hour_swarms": {rate: row["smallest_size"]["one hour"] for rate, row in part["server"]["loads"].items()}}
                 for system, part in out["repeats"].items()}}
    recorded = out["recordings"]
    found["recordings"] = {"no guest is in the pool": not recorded["guests"]["also_in_the_pool"],
                           "visits": recorded["guests"]["visits_with_a_message"], "at least": FLOOR,
                           "attack_recordings": sum(a["recordings"] for a in recorded["attacks"].values()),
                           "swarm_recordings": sum(bool(s["clients"]) for s in recorded["swarms"].values())}
    found["labels"] = {"missing": {**out["labels"]["labels_missing"], **{f"{system}, single clients": part["labels_missing"] for system, part in out["clients"].items()},
                                   **{f"{system}, server-wide": part["set on the new timelines"]["labels_missing"] for system, part in out["server"].items()}},
                       "failed": {name: row["failed"] - row.get("asked_again_with_a_longer_answer", {}).get("answers", 0)
                                  + row.get("asked_again_with_a_longer_answer", {}).get("failed", 0) for name, row in out["labels"]["cost"].items()}}
    found["pass"] = (all(found["levels are the committed ones"].values())
                     and all(row["clients"] and row["server"] for row in found["repeats the hillclimb on E15's recordings"].values())
                     and found["recordings"]["no guest is in the pool"] and found["recordings"]["visits"] >= FLOOR
                     and found["recordings"]["attack_recordings"] == 5 * len(records.SINGLE) and found["recordings"]["swarm_recordings"] == len(records.SWARMS)
                     and not any(found["labels"]["missing"].values()))
    return found


def main() -> None:
    PARTS.mkdir(exist_ok=True)
    if len(sys.argv) > 2 and sys.argv[1] in ("repeats", "clients", "server"):
        made = {"repeats": repeats, "clients": clients, "server": server}[sys.argv[1]](sys.argv[2])
        (PARTS / f"{sys.argv[1]} {sys.argv[2]}.json").write_text(json.dumps(made, indent=1, default=float))
        return
    read = lambda kind: {p.stem.removeprefix(f"{kind} "): json.loads(p.read_text()) for p in sorted(PARTS.glob(f"{kind} *.json"))}
    out = {"registered": {"alert_share": FROZEN, "clients_named_at_most": NAMED_AT_MOST, "attacks_detected_at_least": DETECTED_AT_LEAST,
                          "one_hour_swarm_cases_no_larger_at_least": SWARM_CASES, "marked": list(MARKED), "systems": SYSTEMS},
           "detector on check records": detector_on_check_records(), "recordings": recordings(), "clients": read("clients"), "server": read("server"),
           "repeats": read("repeats"), "labels": label_report(), "jev asked twice": asked_twice(), "bookings": bookings()}
    out["marks"], out["checks"] = marks(out), checks(out)
    (HERE / "e16.json").write_text(json.dumps(out, indent=1, default=float))
    print(json.dumps({"H6 holds": out["marks"]["H6 holds"], "checks pass": out["checks"]["pass"]}))


if __name__ == "__main__":
    main()
