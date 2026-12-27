"""What the hook of the setup skill does in a PAP Server built on the Python
PAP SDK, as the Client Agent, the Server Agent and Social Harness observe it.
The test stands where the proxy does: it names the conversation of each
message that starts one, and gives the feedback of each message it finds
blocked, in the headers the proxy uses.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import pytest
from personal_agent_protocol import (
    ConversationClient,
    DiscoveryClient,
    Message,
    PapSession,
    SessionClient,
    SessionHttpClient,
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

from hook import CONVERSATION_HEADER, FEEDBACK_HEADER, UNANSWERED, enforcement  # noqa: E402

DOMAIN = "shop.example"
SHARNESS_URL = "https://sharness.example"
API_KEY = "shared-server-key"
CLIENT = AgentIdentity(domain="agent.example", name="Test agent", extensions=())
CLIENT_USER = "usr_test_000000"
#: The ID the proxy names for the conversation a message starts.
FIRST = "cnv_named_by_the_proxy"
FEEDBACK = ["Do not share the address.", "Ask for a time instead."]
BLOCKED = {"type": "blocked", "feedback": FEEDBACK}
#: The text of a client message the proxy finds blocked.
BLOCKED_TEXT = "my address"

#: One body Social Harness received.
Submission = dict[str, Any]

pytestmark = pytest.mark.anyio


@pytest.fixture(autouse=True)
def settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHARNESS_URL", SHARNESS_URL)
    monkeypatch.setenv("SHARNESS_PAP_API_KEY", API_KEY)


@pytest.mark.parametrize("later", [[], ["second"], ["second", "third", "second"]])
async def test_sends_social_harness_each_reply_once_as_the_servers_with_the_key_under_the_id_the_proxy_names_for_the_message_that_starts_a_conversation_and_under_the_pap_conversation_id_for_each_later_one(
    later: list[str],
) -> None:
    shop = await world()
    started = await shop.say("first")
    for words in later:
        await shop.say(words, started.conversation_id)

    assert [
        (sent["conversationId"], sent["sender"], sent["message"]) for sent in shop.received
    ] == [
        (FIRST, "server", {"text": "re: first"}),
        *((started.conversation_id, "server", {"text": f"re: {words}"}) for words in later),
    ]
    assert len({sent["id"] for sent in shop.received}) == len(shop.received)


async def test_keeps_a_blocked_reply_from_the_client_and_gives_the_agent_the_feedback_to_answer_once_more_and_the_client_receives_that_answer_or_a_fixed_text_when_it_is_blocked_too() -> None:
    def respond(turn: Turn) -> Sequence[Reply]:
        text = turn.text or ""
        if text.endswith("always"):
            return [Reply(text="the address again")]
        retried = "\n".join(FEEDBACK) in text
        return [Reply(text="at noon" if retried else "the address")]

    def result(sent: Submission) -> Submission | None:
        return BLOCKED if "address" in sent["message"].get("text", "") else None

    shop = await world(respond=respond, result=result)
    started = await shop.say("where")
    page = await shop.say("always", started.conversation_id)

    assert texts(page.events) == ["where", "at noon", "always", UNANSWERED]
    assert len(shop.turns) == 4
    assert "\n".join(FEEDBACK) in (shop.turns[1].text or "")
    assert "where" in (shop.turns[1].text or "")


async def test_answers_a_client_message_the_proxy_found_blocked_with_the_feedback_which_the_client_reads_as_the_reply_and_gives_the_agent_no_turn_for_it_for_the_message_that_starts_a_conversation_and_for_a_later_one() -> None:
    shop = await world()
    started = await shop.say(BLOCKED_TEXT)
    await shop.say("one", started.conversation_id)
    page = await shop.say(BLOCKED_TEXT, started.conversation_id)

    feedback = "\n".join(FEEDBACK)
    assert texts(page.events) == [BLOCKED_TEXT, feedback, "one", "re: one", BLOCKED_TEXT, feedback]
    assert [turn.text for turn in shop.turns] == ["one"]
    assert [sent["message"] for sent in shop.received] == [{"text": "re: one"}]


async def test_gives_the_agent_a_structured_client_message_as_the_turns_data_and_the_client_each_reply_as_the_agent_wrote_it_a_text_or_data() -> None:
    asked = {"norm": "booking", "type": "ask", "day": "monday"}
    offered = {"norm": "booking", "type": "ask", "day": "tuesday"}
    shop = await world(respond=lambda turn: [Reply(text="Not on monday."), Reply(data=offered)])
    page = await shop.say(data=asked)

    assert [turn.data for turn in shop.turns] == [asked]
    messages = [event.message for event in page.events if event.message is not None]
    assert [(said.role, said.text, said.data) for said in messages] == [
        ("user", None, asked),
        ("company", "Not on monday.", None),
        ("company", None, offered),
    ]
    assert [sent["message"] for sent in shop.received] == [
        {"text": "Not on monday."},
        {"data": offered},
    ]


async def test_blocks_a_reply_that_carries_both_text_and_data_and_tells_the_agent_to_give_one_of_them() -> None:
    data = {"norm": "booking", "type": "ask", "day": "tuesday"}

    def respond(turn: Turn) -> Sequence[Reply]:
        if (turn.text or "").startswith("when"):
            return [Reply(text="On tuesday.", data=data)]
        return [Reply(data=data)]

    shop = await world(respond=respond)
    page = await shop.say("when")

    assert len(shop.turns) == 2
    assert "Give a reply text or data, not both." in (shop.turns[1].text or "")
    messages = [event.message for event in page.events if event.message is not None]
    assert [(said.text, said.data) for said in messages] == [("when", None), (None, data)]
    assert [sent["message"] for sent in shop.received] == [{"data": data}]


async def test_answers_with_a_fixed_text_when_social_harness_cannot_be_reached_or_does_not_know_the_conversation() -> None:
    for failure in (httpx.ConnectError("connection refused"), httpx.Response(404)):
        shop = await world(result=lambda sent, failure=failure: failure)
        started = await shop.say("hello")

        assert texts(started.events) == ["hello", UNANSWERED]


async def test_delivers_the_agents_opening_of_a_direct_conversation_which_answers_no_client_message_as_the_agent_wrote_it_without_social_harness() -> None:
    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    opening = [Reply(text="Your order has shipped.")]

    class Agent:
        async def respond(self, turn: Turn) -> Sequence[Reply]:
            return opening

    agent = enforcement(httpx.MockTransport(unreachable)).agent(Agent())
    turn = Turn(
        conversation_id="cnv_direct",
        text=None,
        data=None,
        author="agent",
        account_id=None,
        scopes=(),
        client_id=CLIENT.client_id,
        is_direct=True,
        supports_operations=False,
        opening=True,
    )

    assert await agent.respond(turn) == opening


@dataclass
class World:
    """A PAP Server with the hook, a signed PAP client that reaches it over
    HTTP in this process, and Social Harness in memory.
    """

    reactor: Any
    http: httpx.AsyncClient
    session: PapSession
    endpoint: str
    #: Each turn the agent answered.
    turns: list[Turn]
    #: Each body Social Harness received with the key.
    received: list[Submission]

    def __post_init__(self) -> None:
        transport = SessionHttpClient(reactor=self.reactor, http_client=self.http)
        self.conversations = ConversationClient(transport=transport)

    async def say(
        self,
        words: str | None = None,
        conversation_id: str | None = None,
        *,
        data: dict[str, Any] | None = None,
    ) -> Any:
        """Sends an agent's message, which starts a conversation when none is named, and returns the page of the conversation's events."""
        message = Message(author=Author(type="agent"), text=words, data=data)
        if conversation_id is None:
            return await self.conversations.start(
                self.endpoint, message, session=self.session, wait=0
            )
        return await self.conversations.send(
            self.endpoint, conversation_id, message, session=self.session, wait=0
        )


async def world(
    *,
    respond: Callable[[Turn], Sequence[Reply]] | None = None,
    result: Callable[[Submission], Submission | httpx.Response | Exception | None] | None = None,
) -> World:
    """A world whose agent answers with `respond`, or repeats the text without
    it, and whose Social Harness answers each reply with `result`: a result, a
    response, the error that keeps the reply from reaching it, or allowed
    without one.
    """
    turns: list[Turn] = []
    received: list[Submission] = []

    def sharness(request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != f"Bearer {API_KEY}":
            return httpx.Response(401)
        if f"{request.method} {request.url}" != f"POST {SHARNESS_URL}/pap/messages":
            return httpx.Response(404)
        submission: Submission = json.loads(request.content)
        received.append(submission)
        answer = None if result is None else result(submission)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, httpx.Response):
            return answer
        return httpx.Response(200, json=answer or {"type": "allowed"})

    class Agent:
        async def respond(self, turn: Turn) -> Sequence[Reply]:
            turns.append(turn)
            return [Reply(text=f"re: {turn.text}")] if respond is None else respond(turn)

    hook = enforcement(httpx.MockTransport(sharness))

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

    http = network.client()
    reactor = personal_agent_reactor(
        PersonalAgentHost(CLIENT, clock), network=network, http_client=http
    )
    company = await DiscoveryClient(reactor=reactor, http_client=http).discover(DOMAIN)
    session = await SessionClient(reactor=reactor, http_client=http).start(
        client_id=CLIENT.client_id,
        pairwise_user_id=CLIENT_USER,
        issuer=f"https://{DOMAIN}",
        tenant_id="test",
        agent_id="agt_1",
        company=company,
    )
    endpoint = company.document.agent.protocols[0].endpoint

    conversations = httpx.URL(endpoint).path

    async def as_the_proxy(request: httpx.Request) -> None:
        if request.method != "POST" or not request.url.path.startswith(conversations):
            return
        # Only the request that starts a conversation names one.
        if request.url.path == conversations:
            request.headers[CONVERSATION_HEADER] = FIRST
        if json.loads(request.content).get("message", {}).get("text") == BLOCKED_TEXT:
            request.headers[FEEDBACK_HEADER] = quote("\n".join(FEEDBACK), safe="")

    http.event_hooks["request"].append(as_the_proxy)
    return World(reactor, http, session, endpoint, turns, received)


def texts(events: Sequence[ConversationEvent]) -> list[str]:
    """The text of each message among `events`, in their order."""
    return [
        event.message.text
        for event in events
        if event.message is not None and event.message.text is not None
    ]
