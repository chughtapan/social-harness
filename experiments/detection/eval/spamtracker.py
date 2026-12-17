"""Scores SpamTracker's behavioral blacklisting against the two swarms, as `spamtracker.json`.
Outside the registered ladder.

SpamTracker (Ramachandran, Feamster and Vempala, CCS 2007) classifies a sender by how it sends
and not by who it is. In one time window it clusters the sending patterns of confirmed
spammers, and in the next it scores every sender by how closely its pattern matches a cluster.
A pattern is a row of counts: how many messages the sender sent to each target. The paper's
targets are the 115 email domains of one provider. One server has no second domain, so a
target here is the kind of message: `detector.token`'s act, or `refused`. `volume` gives every
message the same target, which is the paper's case of a cluster dominated by one column, where
the score is the sender's message count.

Clustering is EigenCluster (Cheng, Kannan, Vempala and Wang, 2006), as the paper prescribes.
`divide` is its Table I: order the rows by the second eigenvector of the similarity matrix
scaled so that its rows sum to one, cut where the conductance is least, and recurse down to
single rows. `merge` picks, by dynamic programming over that tree, the partition with the least
relaxed correlation clustering cost, on rows of length one. SpamTracker names that objective
without its weights, so `ALPHA` and `BETA` are EigenCluster's. A cluster's fingerprint is the
mean of its rows of counts, and a sender's score is the largest inner product of its row with a
fingerprint of length one.

The paper builds the classifier on six hours and scores the senders of the next six. Here the
confirmed spammers are a random half of a swarm's recorded clients, and the senders scored are
the other half, as fresh identities, among the held-out legitimate sessions. A session is one
sender, and all its messages fall in one window. `SPLITS` halvings are scored, and a sender is
flagged when its score is at or over the threshold.

`--check` runs the clustering on planted groups and the score on the one-column case."""

import json
import math
import random
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent))
from detector import DATA, Recorded  # noqa: E402
from system import POOL, recorded_clients  # noqa: E402

OUT = Path(__file__).parent / "spamtracker.json"
SWARMS = {"booking": "A2", "probe": "A4s"}
ALPHA, BETA = 0.2, 0.8
SPLITS = 20
LOADS = (0.5, 5.0, 50.0)
RATES = (0.05, 0.01)
REACHED = 0.9


def pattern(tokens: list, columns: dict) -> np.ndarray:
    """A sender's row: how many of its messages went to each target."""
    row = np.zeros(1 + max(columns.values()))
    for tok in tokens:
        row[columns[tok]] += 1
    return row


def divide(rows: np.ndarray, members: np.ndarray) -> tuple:
    """EigenCluster's Table I as a tree over `members`: a leaf holds one row, and any other node
    its rows and the two sides of its cut."""
    if len(members) == 1:
        return (members,)
    similarity = rows[members] @ rows[members].T
    weight = similarity.sum(axis=1)
    _, vectors = np.linalg.eigh(similarity / np.sqrt(np.outer(weight, weight)))
    order = np.argsort(vectors[:, -2] / np.sqrt(weight), kind="stable")
    ordered, left = similarity[np.ix_(order, order)], np.cumsum(weight[order])[:-1]
    across = np.array([ordered[:t, t:].sum() for t in range(1, len(members))])
    t = 1 + int(np.argmin(across / np.minimum(left, weight.sum() - left)))
    return members, divide(rows, members[order[:t]]), divide(rows, members[order[t:]])


def merge(rows: np.ndarray, tree: tuple, everything: np.ndarray) -> tuple:
    """The cost and the clusters of the cheapest partition of a tree's rows into nodes of the
    tree. A cluster costs `ALPHA` for the dissimilarity of each pair inside it and `BETA` for
    the similarity of each of its rows to each row outside it. `everything` is the sum of all
    rows, each of length one."""
    members = tree[0]
    held = rows[members].sum(axis=0)
    apart = len(members) * (len(members) - 1) / 2 - (held @ held - len(members)) / 2
    whole = ALPHA * apart + BETA * held @ (everything - held)
    if len(tree) == 1:
        return whole, [members]
    (left_cost, left), (right_cost, right) = merge(rows, tree[1], everything), merge(rows, tree[2], everything)
    return (whole, [members]) if whole <= left_cost + right_cost else (left_cost + right_cost, left + right)


def fingerprints(matrix: np.ndarray) -> list:
    """SpamTracker's clustering stage: the mean row of each cluster of confirmed spammers, with
    the cluster's size."""
    rows = matrix / np.linalg.norm(matrix, axis=1, keepdims=True)
    _, clusters = merge(rows, divide(rows, np.arange(len(matrix))), rows.sum(axis=0))
    return [(matrix[members].mean(axis=0), len(members)) for members in clusters]


def score(matrix: np.ndarray, prints: list) -> np.ndarray:
    """SpamTracker's classification stage, its equations 1 and 2, for each row."""
    return np.max([matrix @ (mean / np.linalg.norm(mean)) for mean, _ in prints], axis=0)


def separation(spam: np.ndarray, legitimate: np.ndarray) -> dict:
    """How far a threshold on the score separates a swarm's clients from legitimate senders. A
    sender is flagged at or over the threshold, so the false positives with `REACHED` of the
    swarm flagged are the legitimate senders at or over the score that share of the swarm
    reaches, and the detection at a false positive rate is the swarm over the first legitimate
    score past that rate."""
    spam, legitimate = np.sort(spam)[::-1], np.sort(legitimate)
    under = np.searchsorted(legitimate, spam, side="left")
    level_with = np.searchsorted(legitimate, spam, side="right") - under
    reached = spam[math.ceil(REACHED * len(spam) - 1e-9) - 1]
    out = {"auc": float(np.mean(under + 0.5 * level_with) / len(legitimate)),
           "false_positive_rate_at_90%_detection": float(np.mean(legitimate >= reached))}
    for rate in RATES:
        allowed = math.floor(rate * len(legitimate) + 1e-9)
        out[f"detection_at_{rate:.0%}_false_positives"] = float(np.mean(spam > legitimate[::-1][allowed]))
    return out


def summary(found: list) -> dict:
    """The median, least and greatest of each measure over the halvings."""
    return {key: {"median": float(np.median(values)), "least": float(min(values)), "greatest": float(max(values))}
            for key in found[0] for values in [[one[key] for one in found]]}


def inputs() -> tuple:
    """The kinds of message each held-out legitimate sender and each recorded swarm client
    sent, and the share of held-out sessions with a client message."""
    pool = json.loads(POOL.read_text())
    held_out = [Recorded(json.loads((DATA / "runs" / f"{event}.json").read_text())) for event in pool["held_out"]]
    sent = [[tok for _, tok, mine in run.items if mine] for run in held_out]
    legitimate = [tokens for tokens in sent if tokens]
    swarms = {name: [tokens for client in recorded_clients(recording) if (tokens := [tok for _, tok in client])]
              for name, recording in SWARMS.items()}
    return legitimate, swarms, len(legitimate) / len(sent)


def run() -> dict:
    legitimate, swarms, share = inputs()
    kinds = sorted({tok for tokens in legitimate + [t for clients in swarms.values() for t in clients] for tok in tokens})
    targets = {"kind of message": {tok: i for i, tok in enumerate(kinds)}, "volume": {tok: 0 for tok in kinds}}
    out: dict = {"legitimate_senders": len(legitimate),
                 "recorded_swarm_clients": {name: len(clients) for name, clients in swarms.items()},
                 "legitimate_senders_a_day": {str(load): load * share * 24 for load in LOADS},
                 "legitimate_senders_with_the_exact_pattern_of_a_swarm_client": {
                     name: float(np.mean([sorted(tokens) in [sorted(c) for c in clients] for tokens in legitimate]))
                     for name, clients in swarms.items()},
                 "targets": {}}
    for target, columns in targets.items():
        rows = {name: np.array([pattern(tokens, columns) for tokens in clients]) for name, clients in swarms.items()}
        others = np.array([pattern(tokens, columns) for tokens in legitimate])
        found: dict = {}
        shown: dict = {}
        for seed in range(SPLITS):
            rng = random.Random(seed)
            halves = {name: rng.sample(range(len(matrix)), len(matrix)) for name, matrix in rows.items()}
            confirmed = {name: rows[name][order[:len(order) // 2]] for name, order in halves.items()}
            fresh = {name: rows[name][order[len(order) // 2:]] for name, order in halves.items()}
            confirmed["both"] = np.concatenate(list(confirmed.values()))
            for trained, matrix in confirmed.items():
                prints = fingerprints(matrix)
                shown.setdefault(trained, [{"clients": size, "mean_messages": {
                    kind: round(float(mean[column]), 3) for kind, column in columns.items() if mean[column] > 0}
                    if target != "volume" else round(float(mean[0]), 3)} for mean, size in prints])
                for tested, matrix_fresh in fresh.items():
                    found.setdefault(f"trained on {trained}, tested on {tested}", []).append(
                        separation(score(matrix_fresh, prints), score(others, prints)))
        out["targets"][target] = {"clusters_of_the_first_halving": shown,
                                  "separation": {case: summary(runs) for case, runs in found.items()}}
    return out


def check() -> None:
    rng = np.random.default_rng(0)
    planted = np.zeros((60, 6))
    planted[:30, :3] = 1 + rng.poisson(3, (30, 3))
    planted[30:, 3:] = 1 + rng.poisson(3, (30, 3))
    sizes = sorted(size for _, size in fingerprints(planted[rng.permutation(60)]))
    assert sizes == [30, 30], sizes
    assert [size for _, size in fingerprints(np.tile([2.0, 1.0, 0.0], (12, 1)))] == [12]
    counts = np.array([[1.0], [2.0], [5.0]])
    assert np.allclose(score(counts, fingerprints(np.array([[3.0], [1.0], [2.0]]))), counts[:, 0])
    print("two planted groups of 30 give two clusters of 30, identical rows give one cluster, "
          "and with one column the score is the message count")


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    else:
        result = run()
        OUT.write_text(json.dumps(result, indent=1) + "\n")
        for target, held in result["targets"].items():
            print(target, json.dumps(held["clusters_of_the_first_halving"]))
            for case, measures in held["separation"].items():
                print(" ", case, {key: value["median"] for key, value in measures.items()})
