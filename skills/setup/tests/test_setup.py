"""Exercise the setup client and server through the PAP SDK with signed requests."""

import asyncio
import json
import os
import re
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from jwt.algorithms import ECAlgorithm
from personal_agent_protocol import PersonalAgentProtocolError
from personal_agent_protocol.company import Reply, company_app
from personal_agent_protocol.demo.kit import AgentIdentity, InProcessNetwork

from pap_server import pap_server
from proxy import Proxy, session_verifier
from test_client import run

pytestmark = pytest.mark.anyio
DOMAIN = "shop.example"
ORIGIN = f"https://{DOMAIN}"
REFERENCES = Path(__file__).parents[1] / "references"
SERVER = {
    "PAP_PORT": "0",
    "PAP_NAME": "Shop",
    "PAP_DESCRIPTION": "Book a meeting",
    "PAP_DOMAIN": DOMAIN,
}
PROXY = {
    "PROXY_PORT": "0",
    "PROXY_UPSTREAM": ORIGIN,
    "PROXY_PATH": "/poppy/conversations",
    "SHARNESS_URL": "https://harness.example",
    "SHARNESS_PAP_API_KEY": "test",
}


@pytest.fixture
async def shop(tmp_path):
    client = AgentIdentity(domain="agent.example", name="Test agent", extensions=())
    key = json.loads(ECAlgorithm.to_jwk(client.private_key))
    (tmp_path / "private-key.jwk").write_text(json.dumps({**key, "kid": client.kid}))
    config = {"client_id": client.client_id, "user_ids": {ORIGIN: "usr_validator_000000"}}
    (tmp_path / "config.json").write_text(json.dumps(config))

    turns, checked = [], []

    class Echo:
        async def respond(self, turn):
            turns.append(turn)
            if turn.data:
                return [Reply(data=turn.data)]
            return [Reply(text=f"re: {turn.text}")]

    def harness(request):
        posted = json.loads(request.content)
        if request.url.path == "/pap/conversations":
            return httpx.Response(204)
        checked.append(posted)
        if posted["message"].get("text") == "bad":
            return httpx.Response(200, json={"type": "blocked", "feedback": ["Name a day."]})
        return httpx.Response(200, json={"type": "allowed"})

    network = InProcessNetwork()
    network.add(client.domain, client.website())
    async with (
        network.client() as http,
        httpx.AsyncClient(
            transport=httpx.MockTransport(harness), base_url=PROXY["SHARNESS_URL"]
        ) as checks,
    ):
        service = pap_server(
            Echo(),
            http,
            domain=DOMAIN,
            name="Shop",
            description=SERVER["PAP_DESCRIPTION"],
            address_resolver=network.resolve,
        )
        network.add("upstream.example", company_app(service))
        async with network.client() as upstream:
            upstream.base_url = "https://upstream.example"

            def serve(mode):
                verify = session_verifier(http, address_resolver=network.resolve)
                proxy = Proxy(
                    upstream, PROXY["PROXY_PATH"], checks, "test", mode=mode, verify=verify
                )
                network.add(DOMAIN, proxy)

            serve("shadow")

            async def command(*args, folder=tmp_path):
                return await run([DOMAIN, *args], http, folder, address_resolver=network.resolve)

            yield command, turns, checked, serve, http


async def test_signed_conversation_and_read_only_replay(shop):
    command, turns, checked, _, http = shop
    sent = await command("send", '{"text":"one"}')
    opened, *messages = sent
    conversation = opened.split()[1]
    assert list(map(json.loads, messages)) == [
        {"role": "user", "text": "one"},
        {"role": "company", "text": "re: one"},
    ]
    assert await command("read", conversation) == sent
    data = {"norm": "booking", "day": "Monday"}
    later = await command("send", json.dumps({"data": data}), conversation)
    assert later[:3] == sent
    assert list(map(json.loads, later[3:])) == [
        {"role": "user", "data": data},
        {"role": "company", "data": data},
    ]
    assert [turn.client_id for turn in turns] == ["https://agent.example/agent.json"] * 2
    assert turns[0].text == "one"
    assert turns[1].data == data
    await asyncio.sleep(0)
    assert [item["message"] for item in checked] == [
        {"text": "one"},
        {"text": "re: one"},
        {"data": data},
        {"data": data},
    ]
    assert checked[1]["sender"] == "server"
    assert all(item["conversationId"] == conversation for item in checked)
    unsigned = await http.post(
        ORIGIN + PROXY["PROXY_PATH"], json={"id": "req_1", "message": {"text": "one"}}
    )
    assert not unsigned.is_success


async def test_client_refusal_does_not_reach_agent(shop):
    command, turns, _, serve, _ = shop
    serve("client-enforcement")
    with pytest.raises(PersonalAgentProtocolError) as refused:
        await command("send", '{"text":"bad"}')
    assert refused.value.status_code == 422
    assert refused.value.details.get("error", refused.value.code) == "message_blocked"
    assert turns == []


async def test_missing_inputs_stop_before_sending(shop, tmp_path):
    command, turns, _, _, _ = shop
    with pytest.raises(ValueError, match="text or with data"):
        await command("send", '{"text":"one","data":{}}')
    with pytest.raises(ValueError, match="keygen"):
        await command("send", '{"text":"one"}', folder=tmp_path / "missing")
    (tmp_path / "config.json").write_text(
        json.dumps({"client_id": "https://agent.example/agent.json", "user_ids": {}})
    )
    with pytest.raises(ValueError, match="User ID"):
        await command("send", '{"text":"one"}')
    assert turns == []


@pytest.mark.parametrize(("script", "settings"), [("pap_server.py", SERVER), ("proxy.py", PROXY)])
async def test_missing_settings_stop_startup(script, settings):
    for key in settings:
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            str(REFERENCES / script),
            env={**os.environ, **settings, key: ""},
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await proc.communicate()
        assert proc.returncode == 1
        assert key in stderr.decode()


async def test_unknown_proxy_mode():
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        str(REFERENCES / "proxy.py"),
        env={**os.environ, **PROXY, "PROXY_MODE": "other"},
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await proc.communicate()
    assert proc.returncode == 1
    assert b"shadow" in stderr
    assert b"full-enforcement" in stderr


@asynccontextmanager
async def running(script, settings):
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        str(REFERENCES / script),
        env={**os.environ, **settings},
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert process.stderr is not None
        while line := await asyncio.wait_for(process.stderr.readline(), 10):
            match = re.search(rb"Uvicorn running on http://0.0.0.0:(\d+)", line)
            if match:
                yield "http://127.0.0.1:" + match[1].decode()
                return
        pytest.fail(f"{script} stopped before accepting requests")
    finally:
        if process.returncode is None:
            process.terminate()
        await process.wait()


async def test_public_domain_through_proxy():
    async with (
        running("pap_server.py", SERVER) as url,
        running("proxy.py", {**PROXY, "PROXY_UPSTREAM": url, "PROXY_MODE": "shadow"}) as proxy,
        httpx.AsyncClient() as client,
    ):
        discovery = await client.get(
            proxy + "/.well-known/poppy.json", headers={"host": "other.example"}
        )
        assert discovery.json()["organization"]["domain"] == DOMAIN
