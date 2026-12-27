"""Run the setup examples against the sharness process started by the integration suite."""

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

import httpx
from jwt.algorithms import ECAlgorithm
from personal_agent_protocol.company import Reply, company_app
from personal_agent_protocol.demo.kit import AgentIdentity, InProcessNetwork

sys.path.insert(0, str(Path(__file__).parents[2] / "skills/setup/references"))
from hook import Hook
from pap_server import pap_server
from proxy import Proxy, session_verifier
from test_client import run


async def exchange(mode, messages, folder):
    network = InProcessNetwork()
    identity = AgentIdentity(domain="agent.example", name="Test agent", extensions=())
    network.add(identity.domain, identity.website())
    jwk = json.loads(ECAlgorithm.to_jwk(identity.private_key))
    (folder / "private-key.jwk").write_text(json.dumps({**jwk, "kid": identity.kid}))
    (folder / "config.json").write_text(
        json.dumps(
            {
                "client_id": identity.client_id,
                "user_ids": {"https://shop.example": "usr_test_000000"},
            }
        )
    )
    turns = []

    class Agent:
        async def respond(self, turn):
            turns.append({"data": turn.data, "text": turn.text})
            if mode == "shadow":
                return [Reply(text=f"reply: {turn.text or ''}")]
            if turn.data["type"] == "pick":
                return [Reply(text=messages["booked"])]
            return [Reply(data=messages["crowded"] if turn.text is None else messages["offer"])]

    key = os.environ["SHARNESS_PAP_API_KEY"]
    async with (
        network.client() as http,
        network.client() as upstream,
        httpx.AsyncClient(
            base_url=os.environ["SHARNESS_URL"], headers={"authorization": f"Bearer {key}"}
        ) as checks,
    ):
        hook = Hook(checks) if mode == "full-enforcement" else None
        agent = Agent()
        service = pap_server(
            hook.agent(agent) if hook else agent,
            http,
            domain="shop.example",
            name="Shop",
            description="Books meetings",
            address_resolver=network.resolve,
        )
        network.add("upstream.example", company_app(hook.service(service) if hook else service))
        upstream.base_url = "https://upstream.example"
        proxy = Proxy(
            upstream,
            "/poppy/conversations",
            checks,
            key,
            mode=mode,
            verify=session_verifier(http, address_resolver=network.resolve),
        )
        network.add("shop.example", proxy)

        async def client(*args):
            return await run(
                ["shop.example", *args],
                http,
                folder,
                agent_id="agt_1",
                address_resolver=network.resolve,
            )

        skills = await client("skills") if hook else []
        ids = []
        for message in messages["sent"]:
            opened, *lines = await client("send", json.dumps(message), *ids)
            ids = [opened.split()[1]]
        if proxy.pending:
            await asyncio.gather(*proxy.pending)
        return {
            "id": ids[0],
            "turns": turns,
            "skills": skills,
            "messages": list(map(json.loads, lines)),
        }


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        print(
            json.dumps(
                asyncio.run(exchange(sys.argv[1], json.loads(os.environ["EXCHANGE"]), Path(tmp)))
            )
        )
