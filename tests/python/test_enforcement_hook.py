"""What the enforcement hook of the setup skill does in a PAP Server built on
the Python PAP SDK, as the Client Agent, the Server Agent and Social Harness
observe it.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import sys
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import httpx
import pytest
from personal_agent_protocol import (
    ConversationClient,
    DiscoveryClient,
    Message,
    PapSession,
    SessionClient,
    SessionHttpClient,
    TasksClient,
)
from personal_agent_protocol.company import (
    COMPANY_AGENTS,
    CompanyConfig,
    Reply,
    Turn,
    build_company,
    company_app,
)
from personal_agent_protocol.demo.kit import (
    AgentIdentity,
    ClockPlugin,
    InProcessNetwork,
    MutableClock,
    PersonalAgentHost,
    personal_agent_reactor,
)
from personal_agent_protocol.models import Author, ConversationEvent
from reactor import PluginManifest

sys.path.insert(0, str(Path(__file__).parents[2] / "skills" / "setup" / "references"))

from hook import CHECKED_HEADER, UNANSWERED, UNCHECKED, HookOptions, enforcement  # noqa: E402

DOMAIN = "shop.example"
SHARNESS_URL = "https://sharness.example"
API_KEY = "shared-server-key"
CLIENT = AgentIdentity(domain="agent.example", name="Test agent", extensions=())
CLIENT_USER = "usr_test_000000"
SENDER = {"iss": CLIENT.client_id, "sub": CLIENT_USER, "agent_id": "agt_1"}
FEEDBACK = ["Do not share the address.", "Ask for a time instead."]
BLOCKED = {"type": "blocked", "feedback": FEEDBACK}
RETURNS = ("returns", "How to return an order.", "# Returns\n")
NORMS = "---\nname: norms\ndescription: Read the norms.\n---\n\n# Norms\n"
SKILL_INDEX = {
    "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    "skills": [
        {
            "name": "norms",
            "description": "Read the norms.",
            "type": "skill-md",
            "url": "/pap/skills/norms/SKILL.md",
            "digest": f"sha256:{hashlib.sha256(NORMS.encode()).hexdigest()}",
        }
    ],
}

#: One body Social Harness received.
Submission = dict[str, Any]


def test_answers_a_blocked_client_message_with_the_feedback_the_same_in_the_post_response_the_events_page_and_the_stream_and_keeps_the_message_from_the_agent() -> None:
    async def scenario() -> None:
        shop = await world(result=lambda sent: None if sent["sender"] == "server" else BLOCKED)
        started = await shop.start("the address")
        page = await shop.conversations.read_events(
            shop.endpoint, started.conversation_id, session=shop.session
        )
        streamed = await shop.streamed(started.conversation_id, 2)

        assert texts(started.events) == ["the address", "\n".join(FEEDBACK)]
        assert page.events == started.events
        assert streamed == started.events
        assert shop.turns == []
        assert [sent["message"] for sent in shop.received] == [{"text": "the address"}]

    asyncio.run(scenario())


def test_keeps_a_blocked_reply_from_the_client_and_gives_the_agent_the_feedback_to_answer_once_more_and_the_client_receives_that_answer_or_a_fixed_text_when_it_is_blocked_too() -> None:
    def respond(turn: Turn) -> Sequence[Reply]:
        text = turn.text or ""
        if text.endswith("always"):
            return [Reply(text="the address again")]
        retried = "\n".join(FEEDBACK) in text
        return [Reply(text="at noon" if retried else "the address")]

    def result(sent: Submission) -> Submission | None:
        blocked = sent["sender"] == "server" and "address" in sent["message"].get("text", "")
        return BLOCKED if blocked else None

    async def scenario() -> None:
        shop = await world(respond=respond, result=result)
        started = await shop.start("where")
        page = await shop.send(started.conversation_id, "always")

        assert texts(page.events) == ["where", "at noon", "always", UNANSWERED]
        assert len(shop.turns) == 4
        assert "\n".join(FEEDBACK) in (shop.turns[1] or "")
        assert "where" in (shop.turns[1] or "")

    asyncio.run(scenario())


def test_passes_an_allowed_message_to_the_agent_and_the_agents_replies_to_the_client_as_they_are() -> None:
    data = {"norm": "booking", "day": "monday"}

    async def scenario() -> None:
        shop = await world(
            respond=lambda turn: [Reply(text=f"re: {turn.text}"), Reply(data=turn.data)]
        )
        page = await shop.start("a table", data=data)

        messages = [event.message for event in page.events if event.message is not None]
        assert [(said.role, said.text, said.data) for said in messages] == [
            ("user", "a table", data),
            ("company", "re: a table", None),
            ("company", None, data),
        ]
        assert shop.turns == ["a table"]

    asyncio.run(scenario())


@pytest.mark.parametrize("later", [[], ["second"], ["second", "third", "second"]])
def test_sends_social_harness_each_message_once_and_in_conversation_order_a_client_message_under_its_request_id_with_the_sender_of_its_session_and_both_directions_under_the_pap_conversation_id(
    later: list[str],
) -> None:
    async def scenario() -> None:
        shop = await world()
        started = await shop.start("first", request_id="req_0")
        conversation_id = started.conversation_id
        for index, words in enumerate(later):
            await shop.send(conversation_id, words, request_id=f"req_{index + 1}")
        # The client reads every reply again from a page and a stream.
        await shop.conversations.read_events(shop.endpoint, conversation_id, session=shop.session)
        await shop.streamed(conversation_id, 2 * (len(later) + 1))

        # The hook chooses the ID of a reply.
        with_client_ids = [
            {name: value for name, value in sent.items() if name != "id"}
            if sent["sender"] == "server"
            else sent
            for sent in shop.received
        ]
        assert with_client_ids == [
            submission
            for index, words in enumerate(["first", *later])
            for submission in (
                {
                    "conversationId": conversation_id,
                    "id": f"req_{index}",
                    "sender": SENDER,
                    "message": {"text": words},
                },
                {
                    "conversationId": conversation_id,
                    "sender": "server",
                    "message": {"text": f"re: {words}"},
                },
            )
        ]
        # Each response tells the shadow proxy that these messages were sent already.
        assert shop.marks == ["1"] * len(shop.marks)

    asyncio.run(scenario())


def test_answers_with_a_fixed_text_and_keeps_the_message_from_the_agent_when_social_harness_cannot_be_reached_and_delivers_the_message_and_its_reply_when_set_to_deliver() -> None:
    def result(sent: Submission) -> Exception:
        return httpx.ConnectError("connection refused")

    async def scenario() -> None:
        refusing = await world(result=result)
        delivering = await world(result=result, when_unavailable="deliver")
        answers = [texts((await shop.start("hello")).events) for shop in (refusing, delivering)]

        assert answers == [["hello", UNCHECKED], ["hello", "re: hello"]]
        assert refusing.turns == []
        assert delivering.turns == ["hello"]

    asyncio.run(scenario())


@pytest.mark.parametrize("listed", [(RETURNS,), ()])
def test_lists_the_servers_own_skills_and_then_the_norms_skill_to_a_client_that_follows_the_discovery_document_to_the_tasks_endpoint_and_serves_the_skills_text_at_its_url_whether_or_not_the_server_lists_skills(
    listed: tuple[tuple[str, str, str], ...],
) -> None:
    async def scenario() -> None:
        shop = await world(listed=listed)

        own = [(name, text) for name, _, text in listed]
        assert await shop.skills() == [*own, ("norms", NORMS)]

    asyncio.run(scenario())


def test_lists_the_servers_own_skills_when_social_harness_cannot_be_reached_for_its_skills() -> None:
    async def scenario() -> None:
        shop = await world(listed=(RETURNS,), unlisted=True)

        assert await shop.skills() == [(RETURNS[0], RETURNS[2])]

    asyncio.run(scenario())


@dataclass
class World:
    """A PAP Server with the enforcement hook, a signed PAP client that reaches
    it over HTTP in this process, and Social Harness in memory.
    """

    conversations: ConversationClient
    session: PapSession
    endpoint: str
    #: Follows the server's discovery document to its tasks endpoint and returns
    #: the name of each skill listed there with the text read from its URL.
    skills: Callable[[], Awaitable[list[tuple[str, str]]]]
    #: The text of each turn the agent answered.
    turns: list[str | None] = field(default_factory=list)
    #: Each body Social Harness received.
    received: list[Submission] = field(default_factory=list)
    #: The mark on each response of the PAP Server.
    marks: list[str | None] = field(default_factory=list)

    async def start(
        self, words: str, *, data: dict[str, Any] | None = None, request_id: str | None = None
    ) -> Any:
        """Starts a conversation with an agent's message and returns the page of its events."""
        return await self.conversations.start(
            self.endpoint,
            agent_message(words, data),
            session=self.session,
            request_id=request_id,
            wait=0,
        )

    async def send(self, conversation_id: str, words: str, *, request_id: str | None = None) -> Any:
        """Sends an agent's message and returns the page of the conversation's events."""
        return await self.conversations.send(
            self.endpoint,
            conversation_id,
            agent_message(words),
            session=self.session,
            request_id=request_id,
            wait=0,
        )

    async def streamed(self, conversation_id: str, count: int) -> list[ConversationEvent]:
        """The first `count` conversation events of the client's stream, which is then closed."""
        events: list[ConversationEvent] = []
        stream: AsyncIterator[Any] = self.conversations.stream(
            self.endpoint, conversation_id, session=self.session
        )
        async for item in stream:
            if isinstance(item, ConversationEvent):
                events.append(item)
            if len(events) == count:
                break
        await stream.aclose()  # type: ignore[attr-defined]
        return events


async def world(
    *,
    respond: Callable[[Turn], Sequence[Reply]] | None = None,
    result: Callable[[Submission], Submission | Exception | None] | None = None,
    when_unavailable: Literal["refuse", "deliver"] = "refuse",
    listed: tuple[tuple[str, str, str], ...] = (),
    unlisted: bool = False,
) -> World:
    """A world whose agent answers with `respond`, or repeats the text without
    it, and whose Social Harness answers each message with `result`: a response
    body, the error that keeps the message from reaching it, or allowed
    without one. The server lists the skills `listed` itself. Social Harness
    lists the norms skill and serves its text, unless `unlisted` keeps those
    requests from reaching it.
    """
    turns: list[str | None] = []
    received: list[Submission] = []
    marks: list[str | None] = []

    async def sharness(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return skill_response(request)
        if request.method != "POST" or str(request.url) != f"{SHARNESS_URL}/pap/messages":
            return httpx.Response(404)
        if request.headers.get("authorization") != f"Bearer {API_KEY}":
            return httpx.Response(401)
        submission: Submission = json.loads(request.content)
        received.append(submission)
        answer = None if result is None else result(submission)
        if isinstance(answer, Exception):
            raise answer
        return httpx.Response(200, json=answer or {"type": "allowed"})

    def skill_response(request: httpx.Request) -> httpx.Response:
        if unlisted:
            raise httpx.ConnectError("connection refused")
        if str(request.url) == f"{SHARNESS_URL}/pap/skills/norms/SKILL.md":
            return httpx.Response(200, text=NORMS, headers={"content-type": "text/markdown"})
        if str(request.url) != f"{SHARNESS_URL}/pap/tasks":
            return httpx.Response(404)
        if request.headers.get("authorization") != f"Bearer {API_KEY}":
            return httpx.Response(401)
        return httpx.Response(200, json={"skill_index": SKILL_INDEX})

    class Agent:
        async def respond(self, turn: Turn) -> Sequence[Reply]:
            turns.append(turn.text)
            return [Reply(text=f"re: {turn.text}")] if respond is None else respond(turn)

    hook = enforcement(
        HookOptions(
            sharness_url=SHARNESS_URL,
            api_key=API_KEY,
            when_unavailable=when_unavailable,
            send=sharness,
            log=lambda line: None,
        )
    )

    class AgentPlugin:
        def provide_contributions(self, contributions: Any) -> None:
            contributions.contribute(COMPANY_AGENTS, hook.agent(Agent()), contribution_id="agent")

    clock = MutableClock()
    network = InProcessNetwork()
    network.add(CLIENT.domain, CLIENT.website())
    config = CompanyConfig(
        name="Shop",
        domain=DOMAIN,
        scopes=(),
        skills=listed,
        agent_description="Answers each message",
        oauth=False,
        operations=False,
        device=False,
        direct=False,
        feedback=False,
    )
    service = build_company(
        config,
        http_client=network.client(),
        address_resolver=network.resolve,
        plugins=[
            (PluginManifest(name="agent", version="1"), AgentPlugin()),
            (PluginManifest(name="clock", version="1"), ClockPlugin(clock)),
        ],
    )
    network.add(DOMAIN, company_app(hook.service(service)))

    async def mark(response: httpx.Response) -> None:
        if response.request.url.host == DOMAIN:
            marks.append(response.headers.get(CHECKED_HEADER))

    http = network.client()
    http.event_hooks["response"].append(mark)
    reactor = personal_agent_reactor(
        PersonalAgentHost(CLIENT, clock), network=network, http_client=http
    )
    company = await DiscoveryClient(reactor=reactor, http_client=http).discover(DOMAIN)
    session = await SessionClient(reactor=reactor, http_client=http).start(
        client_id=CLIENT.client_id,
        pairwise_user_id=CLIENT_USER,
        issuer=f"https://{DOMAIN}",
        tenant_id="test",
        agent_id=SENDER["agent_id"],
        company=company,
    )
    conversations = ConversationClient(
        transport=SessionHttpClient(reactor=reactor, http_client=http)
    )
    endpoint = company.document.agent.protocols[0].endpoint

    async def skills() -> list[tuple[str, str]]:
        discovery = DiscoveryClient(reactor=reactor, http_client=http)
        discovered = await discovery.discover(DOMAIN)
        transport = SessionHttpClient(reactor=reactor, http_client=http)
        tasks = await TasksClient(transport=transport).get(discovered, session=session)
        return [
            (skill.name, (await discovery.fetch_skill(skill)).decode()) for skill in tasks.skills
        ]

    return World(conversations, session, endpoint, skills, turns, received, marks)


def agent_message(words: str, data: dict[str, Any] | None = None) -> Message:
    """A PAP agent's message with the text `words`."""
    return Message(author=Author(type="agent"), text=words, data=data)


def texts(events: Sequence[ConversationEvent]) -> list[str]:
    """The text of each message among `events`, in their order."""
    return [
        event.message.text
        for event in events
        if event.message is not None and event.message.text is not None
    ]
