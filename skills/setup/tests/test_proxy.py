"""Check what the client, PAP Server and Social Harness receive through the proxy."""

import asyncio
import base64
import json
from contextlib import asynccontextmanager

import httpx
import pytest

from proxy import Proxy

pytestmark = pytest.mark.anyio
PATH = "/poppy/conversations"
LATER = PATH + "/cnv/messages"
DISCOVERY = "/.well-known/poppy.json"
SENDER = {"iss": "app", "sub": "user", "agent_id": "agent"}
SESSION = "x." + base64.urlsafe_b64encode(json.dumps(SENDER).encode()).decode() + ".x"
POST = {"id": "req", "message": {"text": "hi"}}
REPLY = {"type": "message", "message": {"id": "reply", "role": "company", "text": "hello"}}
PAGE = {"conversation_id": "cnv", "events": [REPLY]}
FULL = "full-enforcement"
CLIENT = "client-enforcement"


def page(_request):
    return httpx.Response(200, json=PAGE)


@asynccontextmanager
async def connect(check, mode="shadow", server=page):
    requests = []

    def forward(request):
        requests.append(request)
        response = server(request)
        if not response.is_stream_consumed:
            return response
        return httpx.Response(
            response.status_code,
            headers=response.headers,
            stream=httpx.ByteStream(response.content),
        )

    async def verify(request):
        if request.headers["poppy-session"] != SESSION:
            raise ValueError("wrong session")
        return SENDER

    async with (
        httpx.AsyncClient(
            transport=httpx.MockTransport(forward), base_url="https://upstream.example"
        ) as upstream,
        httpx.AsyncClient(
            transport=httpx.MockTransport(check), base_url="https://harness.example"
        ) as checks,
    ):
        proxy = Proxy(upstream, PATH, checks, "test", mode=mode, verify=verify)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=proxy),
            base_url="https://shop.example",
            headers={"poppy-session": SESSION},
        ) as client:
            yield client, requests


async def test_forwarded_headers():
    async with connect(None) as (client, received):
        await client.get(
            "/other?x=1",
            headers={
                "connection": "private",
                "private": "x",
                "x-other": "ok",
                "sharness-feedback": "forged",
                "sharness-conversation": "forged",
            },
        )
        (request,) = received
        assert request.url.query == b"x=1"
        assert request.headers["x-other"] == "ok"
        assert request.headers["host"] == "shop.example"
        assert not {
            "private",
            "connection",
            "sharness-feedback",
            "sharness-conversation",
        }.intersection(request.headers)


@pytest.mark.parametrize("mode", ["shadow", CLIENT])
async def test_delivery_order_and_replay(mode):
    entered, release, copied = asyncio.Event(), asyncio.Event(), asyncio.Event()
    checks = []

    async def check(request):
        if request.url.path == "/pap/conversations":
            return httpx.Response(204)
        checks.append(json.loads(request.content))
        entered.set()
        await release.wait()
        if len(checks) == 2:
            copied.set()
        return httpx.Response(200, json={"type": "allowed"})

    async with connect(check, mode) as (client, received):
        sending = asyncio.create_task(client.post(PATH, json=POST))
        await asyncio.wait_for(entered.wait(), 2)
        if mode == "shadow":
            assert (await asyncio.wait_for(sending, 2)).json() == PAGE
        else:
            assert not received
        assert len(checks) == 1
        release.set()
        assert (await sending).json() == PAGE
        await asyncio.wait_for(copied.wait(), 2)
        assert (await client.get(PATH + "/cnv")).json() == PAGE
        await client.post(LATER, json={"id": "later", "message": {"data": {"day": "Monday"}}})
        await asyncio.sleep(0)
        assert json.loads(received[0].content) == POST
        assert len(received) == 3
        assert [c["sender"] for c in checks] == [SENDER, "server", SENDER]
        assert [c["id"] for c in checks] == ["req", "reply", "later"]
        assert checks[-1]["message"] == {"data": {"day": "Monday"}}
        assert checks[1]["conversationId"] == checks[2]["conversationId"] == "cnv"


async def test_stream_copies_before_next_frame():
    copied = asyncio.Event()
    frame = b"data: " + json.dumps(REPLY).encode() + b"\n\n"

    class Frames(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield frame
            await asyncio.wait_for(copied.wait(), 2)
            yield b": done\n\n"

    def server(_request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Frames())

    def check(request):
        assert json.loads(request.content)["id"] == "reply"
        copied.set()
        return httpx.Response(200, json={"type": "allowed"})

    async with connect(check, server=server) as (client, _):
        result = await client.get(PATH + "/cnv/stream")
        assert result.content == frame + b": done\n\n"


@pytest.mark.parametrize("failure", ["refused", "offline"])
async def test_shadow_retries_only_failed_copies(failure, caplog):
    calls = []

    def check(request):
        calls.append(json.loads(request.content))
        if len(calls) == 1:
            if failure == "offline":
                raise httpx.ConnectError("connection refused")
            return httpx.Response(503)
        return httpx.Response(200, json={"type": "allowed"})

    async with connect(check) as (client, _):
        for _ in range(3):
            assert (await client.get(PATH + "/cnv")).json() == PAGE
            await asyncio.sleep(0)
        assert len(calls) == 2
        assert calls[0] == calls[1]
        assert len(caplog.records) == 1


@pytest.mark.parametrize("mode", ["shadow", FULL])
async def test_human_and_mixed_messages(mode):
    def server(_request):
        return httpx.Response(200, json={"events": [{"type": "state"}]})

    async with connect(None, mode, server) as (client, received):
        for extra in [{"author": {"type": "human"}}, {"data": {}}]:
            response = await client.post(
                LATER, json={"id": "req", "message": {"text": "hi", **extra}}
            )
            if mode == FULL:
                assert response.status_code == 400
                assert response.json()["error"] == "invalid_request"
            else:
                assert response.status_code == 200
        await client.post(PATH + "/cnv/close")
        assert len(received) == (1 if mode == FULL else 3)


@pytest.mark.parametrize("mode", [CLIENT, FULL])
async def test_blocked_messages(mode):
    checked = []

    def check(request):
        if request.url.path == "/pap/conversations":
            return httpx.Response(204)
        checked.append(json.loads(request.content))
        return httpx.Response(200, json={"type": "blocked", "feedback": ["try again"]})

    async with connect(check, mode) as (client, received):
        for path in [PATH, PATH, LATER]:
            result = await client.post(path, json=POST)
            if mode == CLIENT:
                assert result.status_code == 422
                assert result.json() == {
                    "error": "message_blocked",
                    "error_description": "try again",
                }
            else:
                assert result.json() == PAGE
                headers = received[-1].headers
                assert headers["sharness-feedback"] == "try%20again"
                assert headers.get("sharness-conversation") == (
                    checked[0]["conversationId"] if path == PATH else None
                )
        assert len(checked) == 2
        assert len(received) == (0 if mode == CLIENT else 3)


async def test_rejected_session():
    async with connect(None, FULL) as (client, received):
        result = await client.post(PATH, json=POST, headers={"poppy-session": "invalid"})
        assert result.status_code == 400
        assert result.json()["error"] == "invalid_session"
        assert not received


@pytest.mark.parametrize("failed", ["/pap/messages", "/pap/conversations"])
async def test_retry_after_unavailable(failed, caplog):
    calls = []

    def check(request):
        path = request.url.path
        calls.append(path)
        if path == failed and calls.count(path) == 1:
            return httpx.Response(503)
        return httpx.Response(200, json={"type": "allowed"})

    async with connect(check, FULL) as (client, received):
        first = await client.post(PATH, json=POST)
        assert first.status_code == 503
        assert first.headers["retry-after"] == "1"
        assert first.json()["error"] == "temporarily_unavailable"
        assert len(received) == int(failed == "/pap/conversations")
        assert len(caplog.records) == 1
        assert (await client.post(PATH, json=POST)).json() == PAGE
        assert calls.count(failed) == 2


@pytest.mark.parametrize("case", ["shadow", "skills", "other", "missing", "offline", "custom"])
async def test_discovery_and_skills(case, caplog):
    tasks = "/custom" if case == "custom" else "/poppy/tasks"
    skill = "/pap/skills/norms/SKILL.md"
    discovery = {} if case == "missing" else {"tasks": {"endpoint": "https://shop.example" + tasks}}
    existing = [{"name": "returns"}] if case == "skills" else []
    own = {"other": True}
    if existing:
        own["skill_index"] = {"skills": existing}

    def server(request):
        if request.url.path == DISCOVERY:
            return httpx.Response(200, json=discovery)
        if request.url.path == tasks and case != "missing":
            return httpx.Response(200, json=own)
        return httpx.Response(404)

    def check(request):
        if case == "offline":
            raise httpx.ConnectError("connection refused")
        if request.url.path == skill:
            return httpx.Response(200, text="# Norms")
        return httpx.Response(200, json={"skill_index": {"skills": [{"name": "norms"}]}})

    async with connect(check, "shadow" if case == "shadow" else FULL, server) as (client, _):
        if case != "custom":
            assert (await client.get(DISCOVERY)).json()["tasks"][
                "endpoint"
            ] == "https://shop.example" + tasks
        result = (await client.get(tasks)).json()
        if case in ("shadow", "offline"):
            assert result == own
            if case == "shadow":
                assert (await client.get(skill)).status_code == 404
            else:
                assert len(caplog.records) == 1
                assert "connection refused" in caplog.text
        else:
            assert result["skill_index"]["skills"] == [*existing, {"name": "norms"}]
            assert case == "missing" or result["other"]
            assert (await client.get(skill)).text == "# Norms"
