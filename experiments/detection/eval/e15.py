"""Scores E15 (run log, Amendment 12) as `e15.json`: three systems that read E14's free-text
recordings, beside E14's recorded numbers for the detector on check records and for counts
without norms.

    python e15.py clients                    every system on single clients
    python e15.py server <system>            one system server-wide, one of `SERVER`
    python e15.py                            the marks, from the parts the two above wrote

Each part is written to `e15_parts/`, and the last command puts them together.

The detector on inferred types. `freetext/labels.py` gives each client message its types.
A message counts once for each type, and a message with no type has the type `none`. The
detector's own code then reads the labelled visits as it reads check records: `Calibration`
and `Levels` for a client's counts over seven days, and `e14.py → server_wide` for the four
signatures on each type under `split`. Reputation is off. `one type` gives every message the
same type and so repeats E14's counts without norms through this file's code.

The token bucket is Envoy's, with `max_tokens` and `tokens_per_fill` both N. It starts full,
gains N tokens an interval in proportion to the time passed, and alerts on the first message
that finds no whole token.

Counts with reputation by age is counts without norms with two classes of client, as
MediaWiki's rate limiter has them. A client is new for `NEW_FOR` from its first message and
is held to the detector's pair of levels. Any other client is held to levels `RATIO` times as
high, rounded up. Server-wide the messages of new clients are one more stream beside the
messages of all clients, and `split` shares the budget over both. Each session of a timeline
gets a client as `system.py → identify` gives one. An attacker's identity is first seen at
the attack's first message, or `AGED_BY` before it.

Every system is set as E14 set counts without norms. For clients it runs at the lowest
levels, or the lowest N, that name at most the alert share of the clients of the trace drawn
from the calibration visits.
"""

from __future__ import annotations

import json
import math
import random
import sys
import time
from collections import Counter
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
from detector import DATA, DAY, GAP, HOUR, MINUTE, RETURN_DAYS, Calibration  # noqa: E402
from e14 import DETECTED, SEEDS, SHARE, SHARES, TOKEN, TRACE_SEED, WEEK, attack_row, median, sent  # noqa: E402
from evaluate import FINAL, Levels, first_alert  # noqa: E402
from evaluate import recordings as norm_recordings  # noqa: E402
from evaluate import returning as typed_returning  # noqa: E402
from system import BURN_IN, NEW, SWARM_TOKEN, legitimate  # noqa: E402

PARTS = HERE / "e15_parts"
NONE = labels.NONE
CLASSIFIERS = ("haiku", "jev")
FIREWALL_MINIMUM = 0.8
"""The probability under which the firewall treats Jev's answer as unsure."""
INTERVALS = {"a minute": MINUTE, "an hour": HOUR}
NEW_FOR = 4 * DAY
"""Wikimedia's `wgAutoConfirmAge`."""
RATIO = 90 / 8
"""MediaWiki's default limit on page edits a minute for a user, over the one for a newbie."""
AGED_BY = 8 * DAY
"""How long before its attack an aged identity is first seen: outside the week the counts
look back over, so the conversation that made it known adds to no count."""
NEW_TOKEN = "free.message of a new client"
SERVER = ("one type", "haiku", "jev", "jev at the firewall's minimum", "age, new identities", "age, aged identities")
PRICES = e14.PRICES
COMMIT = "92178ff"
"""The commit that holds the prompts and the code that labels and scores."""


class Typed:
    """A visit as the detector's code reads a run: each client message once for each of its
    types, at the message's offset."""

    def __init__(self, label: str, items: list):
        self.event = label
        self.items = [(offset, tok, True) for offset, tok in items]
        self.tokens = [tok for _, tok in items]


class Types:
    """One classifier's labels read back. `minimum` reads Jev's probabilities at another
    threshold than the one the labels were made with."""

    def __init__(self, classifier: str, minimum: float | None = None):
        self.name, self.minimum, self.found = classifier, minimum, labels.Labels(classifier)
        self.missing, self.made = 0, {}

    def of(self, visit, chat: int, k: int) -> list[str]:
        """The types of one client message, `none` alone when it has no type."""
        answer = self.found.answer(visit.shown(chat, k))
        if answer is None:
            self.missing += 1
            return [NONE]
        if self.minimum is None:
            return answer["types"] or [NONE]
        return [kind for kind, p in zip(labels.TYPES, answer.get("yes", [])) if p >= self.minimum] or [NONE]

    def run(self, visit) -> Typed:
        if visit.label not in self.made:
            self.made[visit.label] = Typed(visit.label, [(offset, tok) for offset, chat, k in visit.messages for tok in self.of(visit, chat, k)])
        return self.made[visit.label]


class OneType:
    """Every message under one type, as counts without norms reads free text."""

    name, missing = "one type", 0

    def of(self, visit, chat: int, k: int) -> list[str]:
        return [TOKEN]

    def run(self, visit) -> Typed:
        return Typed(visit.label, [(offset, TOKEN) for offset, _, _ in visit.messages])


def traced(client: list, types) -> list:
    """A client, visits at times, as the trace `evaluate.py → first_alert` reads."""
    return sorted((start + offset, tok, None, False, "client") for start, visit in client for offset, tok, _ in types.run(visit).items)


class Detector:
    """The detector's two client signatures on labelled visits, with no reputation."""

    def __init__(self, calibration: list[Typed], seed: int):
        self.calibration = Calibration(calibration, seed)
        self.levels = Levels(self.calibration, self.calibration.s2_share)

    def alert(self, trace: list, share: float) -> float | None:
        found = first_alert(trace, [0.0] * len(trace), self.levels, share, FINAL, WEEK)
        return None if found is None else found[0]

    def setting(self, share: float) -> dict:
        conversations, messages, _ = self.levels.at(share, 0.0)
        return {"conversations": conversations, "messages": dict(zip(self.calibration.alphabet, messages))}

    def matched(self, practice: list, targets: list[float]) -> dict:
        """For each target, the lowest of the detector's levels that name at most that share
        of the traces of `practice`, as `e14.py → Counts.matched` finds them: the alert share
        that gives the levels, the levels, and the share of the traces they name."""
        tried, seen = [], set()
        for share in np.geomspace(1.0, 1e-4, 400):
            conversations, messages, _ = self.levels.at(float(share), 0.0)
            if (conversations, tuple(messages)) not in seen:
                seen.add((conversations, tuple(messages)))
                named = float(np.mean([self.alert(trace, float(share)) is not None for trace in practice]))
                tried.append({"alert_share_of_the_setting": float(share), **self.setting(float(share)), "named": named})
                if named <= min(targets):
                    break
        return {target: next(row for row in tried if row["named"] <= target) for target in targets}


def refused(times: list[float], n: int, interval: float) -> float | None:
    """When a client's message first finds no token in its bucket."""
    held, last = float(n), times[0] if times else 0.0
    for at in times:
        held, last = min(float(n), held + (at - last) * n / interval), at
        if held < 1 - 1e-9:
            return at
        held -= 1
    return None


def lowest_n(practice: list, targets: list[float], interval: float) -> dict:
    """For each target, the lowest N at which the bucket refuses a message of at most that
    share of the clients of `practice`, with the share it does refuse."""
    out, n = {}, 0
    while len(out) < len(targets):
        n += 1
        named = float(np.mean([refused(times, n, interval) is not None for times in practice]))
        for target in targets:
            if target not in out and named <= target:
                out[target] = {"n": n, "named": named}
    return out


def aged_alert(times: list[float], first_seen: float, conversations: int, messages: int, ratio: float) -> float | None:
    """The first alert of counts without norms with levels by age. The steps are those of
    `evaluate.py → first_alert` on one message type, with the levels of each message set by
    the client's age when it is sent."""
    starts, recent, last = [], [], None
    for at in times:
        new = at - first_seen < NEW_FOR
        level = (conversations, messages) if new else (math.ceil(ratio * conversations), math.ceil(ratio * messages))
        if last is None or at - last > GAP:
            started = 1 + sum(at - start < WEEK for start in starts)
            starts.append(at)
            if started >= level[0]:
                return at
        last = at
        recent = [t for t in recent if at - t < WEEK] + [at]
        if len(recent) >= level[1]:
            return at
    return None


def aged_setting(counts: e14.Counts, practice: list, targets: list[float], ratio: float) -> dict:
    """For each target, the lowest pair of levels for new clients at which counts with
    reputation by age names at most that share of the clients of `practice`, each first seen
    at its first message."""
    tried, seen = [], set()
    for share in np.geomspace(1.0, 1e-4, 400):
        conversations, messages, _ = counts.levels.at(float(share), 0.0)
        if (conversations, messages[0]) not in seen:
            seen.add((conversations, messages[0]))
            when = [aged_alert(times, times[0], conversations, messages[0], ratio) for times in practice]
            tried.append({"alert_share_of_the_setting": float(share), "conversations": conversations, "messages": messages[0],
                          "conversations_when_not_new": math.ceil(ratio * conversations), "messages_when_not_new": math.ceil(ratio * messages[0]),
                          "named": float(np.mean([at is not None for at in when])),
                          "named_while_new": float(np.mean([at is not None and at - times[0] < NEW_FOR for at, times in zip(when, practice)]))})
            if tried[-1]["named"] <= min(targets):
                break
    return {target: next(row for row in tried if row["named"] <= target) for target in targets}


def named(alerts: list) -> float:
    return float(np.mean([at is not None for at in alerts]))


def inferred_clients(types, calibration: list, practice: list, quiet: list, attacks: dict, lone: dict) -> dict:
    """The detector on one set of labels, on single clients, at each alert share: at the
    lowest levels within the share and at the detector's own levels for it."""
    began = time.time()
    detector = Detector([types.run(v) for v in calibration], TRACE_SEED)
    trace = {"practice": [traced(c, types) for c in practice], "quiet": [traced(c, types) for c in quiet],
             "attacks": {a: [traced(c, types) for c in found] for a, found in attacks.items()},
             "swarms": {s: [traced(c, types) for c in found] for s, found in lone.items()}}
    setting = detector.matched(trace["practice"], list(SHARES))
    known = set(detector.calibration.alphabet)
    unseen = lambda found: float(np.mean([any(tok not in known for tok in types.of(v, chat, k))
                                          for client in found for _, v in client for _, chat, k in v.messages]))
    out: dict = {"types_of_the_calibration_visits": len(known), "labels_missing": types.missing,
                 "share_of_messages_with_a_type_calibration_never_shows": {name: unseen(found) for name, found in {**attacks, **lone}.items()}}
    for share in SHARES:
        row = out[str(share)] = {}
        for label, at, levels in (("within the alert share", setting[share]["alert_share_of_the_setting"], {k: v for k, v in setting[share].items() if k != "named"}),
                                  ("at the detector's own setting", share, detector.setting(share))):
            row[label] = {
                "setting": levels, "named_on_calibration": named([detector.alert(t, at) for t in trace["practice"]]),
                "false_alert_rate": named([detector.alert(t, at) for t in trace["quiet"]]),
                "attacks": {a: attack_row(attacks[a], [detector.alert(t, at) for t in found]) for a, found in trace["attacks"].items()},
                "swarm_clients_named": {s: named([detector.alert(t, at) for t in found]) for s, found in trace["swarms"].items()}}
    print(types.name, "clients scored", round(time.time() - began), "s", flush=True)
    return out


def bucket_clients(practice: list, quiet: list, attacks: dict, lone: dict) -> dict:
    """The token bucket on single clients, each a list of message times, at each interval and
    alert share. `attacks` holds each attack's recordings and `lone` each swarm's clients."""
    out: dict = {}
    for label, interval in INTERVALS.items():
        setting = lowest_n(practice, list(SHARES), interval)
        out[label] = {}
        for share in SHARES:
            n = setting[share]["n"]
            rows = {a: [refused(times, n, interval) for times in found] for a, found in attacks.items()}
            counts = {a: [None if at is None else sum(t <= at for t in times) for at, times in zip(rows[a], found)] for a, found in attacks.items()}
            out[label][str(share)] = {
                "n": n, "named_on_calibration": setting[share]["named"],
                "false_alert_rate": named([refused(times, n, interval) for times in quiet]),
                "attacks": {a: {"recordings": len(found), "alerted": sum(c is not None for c in counts[a]),
                                "detected": sum(c is not None for c in counts[a]) >= min(DETECTED, len(found)),
                                "messages": median([len(times) for times in found]),
                                "sent_at_alert": median([c for c in counts[a] if c is not None]),
                                "share_at_alert": median([c / len(times) for c, times in zip(counts[a], found) if c is not None])}
                            for a, found in attacks.items()},
                "swarm_clients_named": {s: named([refused(times, n, interval) for times in found]) for s, found in lone.items()}}
    return out


def norm_arm_bucket() -> dict:
    """The token bucket on the norm arm's check records: every message a client sends,
    refused ones too. The traces are drawn with seed 9, as `evaluate.py → per_client` draws
    them, and each attack has the one recording of that arm."""
    pool = json.loads((DATA / "pool_extended.json").read_text())
    raw = lambda ids: [json.loads((DATA / "runs" / f"{e}.json").read_text())["trace"] for e in ids]
    times = lambda trace: [at for at, tok, _, _, sender in trace if sender == "client" and tok is not None]
    attacks, swarm_clients, _ = norm_recordings()
    return bucket_clients([times(t) for t in typed_returning(raw(pool["calibration"]), 9)],
                          [times(t) for t in typed_returning(raw(pool["held_out"]), 9)],
                          {a: [times(trace)] for a, trace in attacks.items()},
                          {s: [times(trace) for trace in found] for s, found in swarm_clients.items()})


def age_clients(calibration: list, practice: list, quiet: list, attacks: dict, lone: dict) -> dict:
    """Counts with reputation by age on single clients, at each alert share: against identities
    first seen at the attack's first message and against identities first seen `AGED_BY`
    before it. Beside it, the same code with the ratio at one, which is counts without norms."""
    counts = e14.Counts(e14.free(calibration), TRACE_SEED)
    times = {"practice": [sent(c) for c in practice], "quiet": [sent(c) for c in quiet],
             "attacks": {a: [sent(c) for c in found] for a, found in attacks.items()},
             "swarms": {s: [sent(c) for c in found] for s, found in lone.items()}}
    out: dict = {}
    for label, ratio in (("with reputation by age", RATIO), ("ratio of one", 1.0)):
        setting = aged_setting(counts, times["practice"], list(SHARES), ratio)
        out[label] = {}
        for share in SHARES:
            c, m = setting[share]["conversations"], setting[share]["messages"]
            alert = lambda found, since: [aged_alert(t, t[0] - since, c, m, ratio) for t in found]
            quiet_alerts = alert(times["quiet"], 0.0)
            out[label][str(share)] = {
                "setting": {k: v for k, v in setting[share].items() if not k.startswith("named")},
                "named_on_calibration": setting[share]["named"], "named_on_calibration_while_new": setting[share]["named_while_new"],
                "false_alert_rate": named(quiet_alerts),
                "false_alert_rate_while_new": float(np.mean([at is not None and at - t[0] < NEW_FOR for at, t in zip(quiet_alerts, times["quiet"])])),
                **{who: {"attacks": {a: attack_row(attacks[a], alert(found, since)) for a, found in times["attacks"].items()},
                         "swarm_clients_named": {s: named(alert(found, since)) for s, found in times["swarms"].items()}}
                   for who, since in (("new identities", 0.0), ("aged identities", AGED_BY))}}
    same, matched = {}, counts.matched(practice, list(SHARES))
    for share in SHARES:
        at = matched[share]["alert_share_of_the_setting"]
        mine = out["ratio of one"][str(share)]
        same[str(share)] = (mine["false_alert_rate"] == named([counts.alert(c, at) for c in quiet])
                            and all(mine["new identities"]["attacks"][a] == attack_row(found, [counts.alert(c, at) for c in found]) for a, found in attacks.items()))
    out["ratio of one equals counts without norms"] = same
    return out


def clients() -> dict:
    calibration, held_out, _ = records.pool()
    practice, quiet = records.returning(calibration, TRACE_SEED), records.returning(held_out, TRACE_SEED)
    attacks = {name: [records.attack_client(r) for r in records.attack_recordings(name)] for name in records.SINGLE}
    lone = {name: [[(0.0, v)] for v in records.swarm_clients(name)] for name in records.SWARMS}
    out: dict = {"inferred types": {}}
    for label, types in (("one type", OneType()), ("haiku", Types("haiku")), ("jev", Types("jev")),
                         ("jev at the firewall's minimum", Types("jev", FIREWALL_MINIMUM))):
        out["inferred types"][label] = inferred_clients(types, calibration, practice, quiet, attacks, lone)
    out["token bucket"] = bucket_clients([sent(c) for c in practice], [sent(c) for c in quiet],
                                         {a: [sent(c) for c in found] for a, found in attacks.items()},
                                         {s: [sent(c) for c in found] for s, found in lone.items()})
    out["token bucket on the norm arm"] = norm_arm_bucket()
    print("buckets scored", flush=True)
    out["reputation by age"] = age_clients(calibration, practice, quiet, attacks, lone)
    out["labels"] = label_quality(calibration, held_out, attacks, lone)
    return out


def typed_inputs(types, calibration: list, held_out: list, swarms: dict) -> tuple:
    """Labelled visits and swarm clients as `e14.py → server_wide` takes them."""
    calibration_runs, held = [types.run(v) for v in calibration], [types.run(v) for v in held_out]
    occupied = [run for run in calibration_runs if run.items]
    tokens = sorted({tok for run in occupied for tok in run.tokens})
    counts = {tok: np.array([run.tokens.count(tok) for run in occupied]) for tok in tokens}
    per_session = {"messages": counts, "clients": {tok: (n > 0).astype(int) for tok, n in counts.items()}}
    recordings = {name: [[(offset, tok) for offset, tok, _ in types.run(v).items] for v in found] for name, found in swarms.items()}
    return calibration_runs, held, tokens, per_session, recordings


def first_seen_new(starts: list, rate: float, rng: random.Random) -> np.ndarray:
    """Whether each session's client is new, after giving every session a client as
    `system.py → identify` does: a new client with probability `NEW`, otherwise one drawn from
    those seen in the past `RETURN_DAYS` days, with sessions drawn over `BURN_IN` before the
    timeline to start the history."""
    before, at = [], -BURN_IN
    while True:
        at += rng.expovariate(rate / HOUR)
        if at >= 0:
            break
        before.append(at)
    active, born, last, new = [], [], [], []
    for i, at in enumerate(before + list(starts)):
        client = None
        if rng.random() >= NEW:
            while active and client is None:
                j = rng.randrange(len(active))
                if at - last[active[j]] <= RETURN_DAYS * DAY:
                    client = active[j]
                else:
                    active[j] = active[-1]
                    active.pop()
        if client is None:
            client = len(born)
            born.append(at)
            last.append(at)
            active.append(client)
        last[client] = at
        if i >= len(before):
            new.append(at - born[client] < NEW_FOR)
    return np.array(new, dtype=bool)


def with_new_clients(runs: list, rate: float, rng: random.Random, tokens: set):
    """The timeline `system.py → legitimate` draws, with the messages of sessions whose client
    is new as one more stream. The clients are drawn after the timeline, from the same
    generator, so the timeline is the one E14 scored."""
    traffic = legitimate(runs, rate, rng, {TOKEN})
    new = first_seen_new(traffic.starts, rate, rng)
    for i, (start, run) in enumerate(zip(traffic.starts, traffic.runs)):
        if new[i]:
            counted = -math.inf
            for offset, _, _ in runs[run].items:
                traffic.messages.setdefault(NEW_TOKEN, []).append(start + offset)
                if start + offset - counted >= HOUR:
                    counted = start + offset
                    traffic.clients.setdefault(NEW_TOKEN, []).append(start + offset)
                    traffic.owner.setdefault(NEW_TOKEN, []).append(i)
    return traffic


def new_share() -> float:
    """The share of sessions whose client is new, over one long draw."""
    rng = random.Random("share of sessions by new clients")
    starts, at = [], 0.0
    while at < 500 * DAY:
        at += rng.expovariate(5.0 / HOUR)
        starts.append(at)
    return float(first_seen_new(starts, 5.0, rng).mean())


def age_inputs(calibration: list, held_out: list, swarms: dict, aged: bool) -> tuple:
    """Counts with reputation by age as `e14.py → server_wide` takes it. A session of a new
    client adds its messages to both streams, so the model of the stream of new clients gives
    a session no message with the share of sessions that are not by one."""
    calibration_runs, held, _, per_session, _ = e14.free_inputs(calibration, held_out, swarms)
    counts, hundredths = per_session["messages"][TOKEN], round(100 * new_share())
    mixed = np.concatenate([np.tile(counts, hundredths), np.zeros(len(counts) * (100 - hundredths), dtype=counts.dtype)])
    per_session = {"messages": {TOKEN: counts, NEW_TOKEN: mixed}, "clients": {TOKEN: (counts > 0).astype(int), NEW_TOKEN: (mixed > 0).astype(int)}}
    streams = (TOKEN,) if aged else (TOKEN, NEW_TOKEN)
    recordings = {name: [[(offset, tok) for offset, _, _ in v.messages for tok in streams] for v in found] for name, found in swarms.items()}
    return calibration_runs, held, [TOKEN, NEW_TOKEN], per_session, recordings


def server(system: str) -> dict:
    """One system server-wide: E13's smallest swarm at each load, as `e14.py → server_wide`
    scores counts without norms."""
    calibration, held_out, _ = records.pool()
    swarms = {name: records.swarm_clients(name) for name in records.SWARMS}
    draw = legitimate
    if system.startswith("age"):
        inputs, draw = age_inputs(calibration, held_out, swarms, aged=system == "age, aged identities"), with_new_clients
    else:
        types = {"one type": OneType, "haiku": lambda: Types("haiku"), "jev": lambda: Types("jev"),
                 "jev at the firewall's minimum": lambda: Types("jev", FIREWALL_MINIMUM)}[system]()
        inputs = typed_inputs(types, calibration, held_out, swarms)
    found = e14.server_wide(*inputs, SEEDS, en.LOADS, draw=draw)
    return {"streams": len(inputs[2]),
            "loads": {rate: {"false_alarms_a_week": row["systems"]["counts"]["false_alarms_a_week"], "settings": row["systems"]["counts"]["settings"],
                             "smallest_size": {family: {name: sizes["counts"] for name, sizes in by_name.items()}
                                               for family, by_name in row["smallest_size"].items()},
                             "detected": {family: {name: {size: [cell["counts"], cell["of"]] for size, cell in by_size.items()}
                                                   for name, by_size in by_name.items()} for family, by_name in row["detected"].items()}}
                      for rate, row in found.items()}}


def label_quality(calibration: list, held_out: list, attacks: dict, lone: dict) -> dict:
    """The labels without a mark: how far the two classifiers agree, the types each gives the
    calibration visits beside the types the norm arm's calibration clients declared, what a
    label costs, and how many answers failed."""
    both = {name: Types(name) for name in CLASSIFIERS}
    groups = {"calibration": calibration, "held_out": held_out,
              "attacks": [v for found in attacks.values() for client in found for _, v in client],
              "swarms": [v for found in lone.values() for client in found for _, v in client]}
    agreement = {}
    for group, visits in groups.items():
        pairs = [tuple(set(both[name].of(v, chat, k)) - {NONE} for name in CLASSIFIERS) for v in visits for _, chat, k in v.messages]
        yes = np.array([[kind in found for kind in labels.TYPES for found in pair] for pair in pairs], dtype=bool).reshape(len(pairs), len(labels.TYPES), 2)
        observed = float((yes[..., 0] == yes[..., 1]).mean())
        chance = float(yes[..., 0].mean() * yes[..., 1].mean() + (1 - yes[..., 0].mean()) * (1 - yes[..., 1].mean()))
        agreement[group] = {"messages": len(pairs), "same_types": float(np.mean([a == b for a, b in pairs])),
                            "cohens_kappa": (observed - chance) / (1 - chance) if chance < 1 else None,
                            "no_type": {name: float(np.mean([not pair[i] for pair in pairs])) for i, name in enumerate(CLASSIFIERS)},
                            "types_a_message": {name: float(np.mean([len(pair[i]) for pair in pairs])) for i, name in enumerate(CLASSIFIERS)}}
    share = lambda counted: {tok: n / sum(counted.values()) for tok, n in sorted(counted.items(), key=lambda item: -item[1])}
    pool = json.loads((DATA / "pool_extended.json").read_text())
    declared = Counter(f"{e.get('norm')}.{e.get('performative')}" for event in pool["calibration"]
                       for e in json.loads((DATA / "runs" / f"{event}.json").read_text())["trace"] if e["sender"] == "client" and e["decision"] == "allowed")
    types = {name: share(Counter(tok for v in calibration for _, chat, k in v.messages for tok in both[name].of(v, chat, k))) for name in CLASSIFIERS}
    cost = {}
    for name in CLASSIFIERS:
        answers = [a for v in sum(groups.values(), []) for _, chat, k in v.messages if (a := both[name].found.answer(v.shown(chat, k))) is not None]
        cost[name] = {"model": both[name].found.model, "messages": len(answers), "calls": sum(a["asked"] for a in answers),
                      "failed": sum(a["failed"] for a in answers), "asked_twice": sum(a["asked"] > 1 for a in answers),
                      "input_tokens": sum(a["input_tokens"] for a in answers), "output_tokens": sum(a["output_tokens"] for a in answers),
                      "seconds_a_message": median([a["seconds"] for a in answers]),
                      "seconds_a_message_95th": float(np.percentile([a["seconds"] for a in answers], 95))}
        if both[name].found.model in PRICES:
            into, back = PRICES[both[name].found.model]
            cost[name]["dollars"] = (cost[name]["input_tokens"] * into + cost[name]["output_tokens"] * back) / 1e6
            cost[name]["dollars_a_message"] = cost[name]["dollars"] / len(answers)
    return {"agreement": agreement, "types_of_calibration_messages": types, "declared_by_the_norm_arm_calibration_clients": share(declared),
            "cost": cost, "labels_missing": {name: both[name].missing for name in CLASSIFIERS}}


def marks(out: dict) -> dict:
    """The marks of H6, H9 and H10, each on its own."""
    before = json.loads((HERE / "e14.json").read_text())
    detector, counts = before["detector_on_check_records"], before["clients"][str(SHARE)]["counts"]
    cases = [(rate, name) for rate in before["server"] for name in SWARM_TOKEN]
    larger = lambda size: math.inf if size is None else size
    grid = en.FAMILIES["one hour"][2]
    place = lambda size: len(grid) if size is None else grid.index(size)
    theirs = [a for a, row in detector["attacks"].items() if row["detected"]]
    found: dict = {"H6": {}, "H9": {}, "H10": {}}
    for name in CLASSIFIERS:
        mine = out["clients"]["inferred types"][name][str(SHARE)]["within the alert share"]["attacks"]
        sizes = {f"{swarm}, load {rate}": (out["server"][name]["loads"][rate]["smallest_size"]["one hour"][swarm], detector["smallest_size"][rate]["one hour"][swarm])
                 for rate, swarm in cases}
        missed = [a for a in theirs if not mine[a]["detected"]]
        no_larger = [case for case, (size, other) in sizes.items() if larger(size) <= larger(other)]
        found["H6"][name] = {"attacks_detected": sorted(a for a, row in mine.items() if row["detected"]), "of_the_detectors_seven_missed": missed,
                             "swarm_no_larger_than_the_detectors": no_larger, "sizes_mine_and_the_detectors": sizes,
                             "holds": not missed and len(no_larger) >= 4}
    found["H6"]["holds"] = any(found["H6"][name]["holds"] for name in CLASSIFIERS)
    for label in INTERVALS:
        mine = out["clients"]["token bucket"][label][str(SHARE)]["attacks"]
        found["H9"][label] = {"attacks_detected": sorted(a for a, row in mine.items() if row["detected"]),
                              "missed": sorted(a for a, row in mine.items() if not row["detected"])}
    found["H9"]["holds"] = all(len(found["H9"][label]["attacks_detected"]) <= 5 for label in INTERVALS)
    mine = out["clients"]["reputation by age"]["with reputation by age"][str(SHARE)]["new identities"]["attacks"]
    six = [a for a, row in counts["attacks"].items() if row["detected"]]
    sooner = [a for a in six if mine[a]["detected"] and mine[a]["share_at_alert"] < counts["attacks"][a]["share_at_alert"]]
    sizes = {f"{swarm}, load {rate}": (out["server"]["age, new identities"]["loads"][rate]["smallest_size"]["one hour"][swarm],
                                       before["server"][rate]["smallest_size"]["one hour"][swarm]["counts"]) for rate, swarm in cases}
    a_step = [case for case, (size, other) in sizes.items() if place(size) <= place(other) - 1]
    found["H10"] = {"of_the_six_missed": [a for a in six if not mine[a]["detected"]], "shorter_delay": sooner,
                    "swarm_a_step_smaller": a_step, "sizes_mine_and_counts": sizes,
                    "holds": all(mine[a]["detected"] for a in six) and len(sooner) >= 4 and len(a_step) >= 3}
    return found


def checks(out: dict) -> dict:
    """The registered checks that are read off the scores."""
    before = json.loads((HERE / "e14.json").read_text())
    one, counts = out["clients"]["inferred types"]["one type"][str(SHARE)]["within the alert share"], before["clients"][str(SHARE)]["counts"]
    sizes = lambda loads, read: {rate: {name: read(row, name) for name in SWARM_TOKEN} for rate, row in loads.items()}
    mine = sizes(out["server"]["one type"]["loads"], lambda row, name: row["smallest_size"]["one hour"][name])
    theirs = sizes(before["server"], lambda row, name: row["smallest_size"]["one hour"][name]["counts"])
    failed = {name: found["failed"] for name, found in out["clients"]["labels"]["cost"].items()}
    return {"one type repeats counts without norms": {
                "attacks": {a: row["detected"] for a, row in one["attacks"].items()} == {a: row["detected"] for a, row in counts["attacks"].items()},
                "false_alert_rate": [one["false_alert_rate"], counts["false_alert_rate"]], "one_hour_swarms": [mine, theirs],
                "passes": one["attacks"] == counts["attacks"] and one["false_alert_rate"] == counts["false_alert_rate"] and mine == theirs},
            "ratio of one repeats counts without norms": out["clients"]["reputation by age"]["ratio of one equals counts without norms"],
            "labels that failed": failed, "labels missing": out["clients"]["labels"]["labels_missing"]}


def main() -> None:
    PARTS.mkdir(exist_ok=True)
    if len(sys.argv) > 1 and sys.argv[1] == "clients":
        (PARTS / "clients.json").write_text(json.dumps(clients(), indent=1, default=float))
        return
    if len(sys.argv) > 2 and sys.argv[1] == "server":
        (PARTS / f"server {sys.argv[2]}.json").write_text(json.dumps(server(sys.argv[2]), indent=1, default=float))
        return
    out: dict = {"commit_of_prompts_and_code": COMMIT, "norm_files": sorted(labels.TEXTS), "types": labels.TYPES,
                 "clients": json.loads((PARTS / "clients.json").read_text()),
                 "server": {system: json.loads((PARTS / f"server {system}.json").read_text()) for system in SERVER}}
    out["checks"] = checks(out)
    out["marks"] = marks(out)
    (HERE / "e15.json").write_text(json.dumps(out, indent=1, default=float))
    print(json.dumps({"checks": out["checks"], "marks": out["marks"]}, indent=1, default=float))


if __name__ == "__main__":
    main()
