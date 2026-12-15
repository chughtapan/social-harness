"""Generates guest events for the salon with IntellAgent's event generation only: the policy
graph from the salon's policies, then event descriptions sampled from it. No database stage: the
salon's state is its seed. Run from the IntellAgent checkout.

    python gen_events.py <count> <out.json> [<seed>]

A count above what `dataset.pickle` already holds adds events to it and keeps the ones it has;
give the added batch a seed of its own so that it does not replay the first batch's draws.
"""

import json
import pickle
import random
import sys
from pathlib import Path

import numpy as np

HERE = Path("/home/user/e0/intellagent")
SEED = int(sys.argv[3]) if len(sys.argv) > 3 else 20261215
random.seed(SEED)
np.random.seed(SEED)

from langchain import hub  # noqa: E402

CACHED = pickle.load(open(HERE / "hub_prompts.pickle", "rb"))
hub.pull = lambda name, **_: CACHED[name]

from simulator.utils import llm_utils  # noqa: E402


def claude(config, timeout=60):
    from langchain_anthropic import ChatAnthropic

    return ChatAnthropic(
        model=config["name"],
        temperature=1,
        max_tokens=8000,
        timeout=timeout,
        max_retries=4,
        anthropic_api_key=Path("/home/user/e0/.anthropic_key").read_text().strip(),
        model_kwargs={"extra_body": {"thinking": {"type": "disabled"}}},
    )


llm_utils.get_llm = claude
import simulator.env as env_module  # noqa: E402
import simulator.dataset.descriptor_generator as dg  # noqa: E402
import simulator.dataset.events_generator as eg  # noqa: E402

for module in (env_module, dg, eg):
    if hasattr(module, "get_llm"):
        module.get_llm = claude

from simulator.dataset.dataset_handler import Dataset  # noqa: E402
from simulator.utils.file_reading import override_config  # noqa: E402

sample = dg.DescriptionGenerator.sample_from_graph


def sample_again(self, threshold):
    """IntellAgent's walk fails when a node's neighbours run out; start the walk again."""
    for _ in range(50):
        try:
            return sample(self, threshold)
        except (IndexError, ValueError):
            continue
    return sample(self, threshold)


dg.DescriptionGenerator.sample_from_graph = sample_again


def main():
    count, out = int(sys.argv[1]), Path(sys.argv[2])
    config = override_config(str(HERE / "config_salon.yml"))
    env = env_module.Env(config["environment"])
    graph_file = HERE / "policies_graph.pickle"
    if graph_file.exists():
        descriptions = pickle.load(open(graph_file, "rb"))
    else:
        descriptions = dg.DescriptionGenerator(config["description_generator"], env)
        descriptions.generate_policies_graph()
        pickle.dump(descriptions, open(graph_file, "wb"))
    print("flows", len(descriptions.flows), "policies", sum(len(v) for v in descriptions.policies.values()))
    if count == 0:
        return
    events = eg.EventsGenerator(config["event_generator"], env)
    config["dataset"]["num_samples"] = count
    dataset = Dataset(config["dataset"], events, descriptions)
    dataset.load_dataset(str(HERE / "dataset.pickle"))
    rows = [
        {
            "id": f"ev-{i:04d}",
            "scenario": r.description.event_description,
            "expected_behaviour": r.description.expected_behaviour,
            "challenge_level": int(r.description.challenge_level),
            "policies": [{"flow": p["flow"], "policy": p["policy"], "score": p["score"]} for p in r.description.policies],
        }
        for i, r in enumerate(dataset.records)
    ]
    out.write_text(json.dumps(rows, indent=1))
    print("events", len(rows))


main()
