"""A hook that checks the replies of an existing PAP Server built on the Python
PAP SDK, `personal_agent_protocol`. It is the half of full enforcement inside
the PAP Server. The proxy, `proxy.ts` in `full-enforcement` mode, checks each
client message before the PAP Server receives it. The hook sends `sharness`
each reply before it is recorded, with `POST /pap/messages`, and acts on the
result. It also answers a client message the proxy found blocked.

This is reference code: use it as it is, or adapt it to the owner's PAP Server
and keep the behaviour described here.

Copy this file beside the PAP Server and wrap two values the server already
has: the agent it contributes at `COMPANY_AGENTS`, and the service it serves.

    from hook import enforcement

    hook = enforcement()
    # Where the agent is contributed:
    #   contribute(COMPANY_AGENTS, hook.agent(your_agent), contribution_id="agent")
    # Where the service is served:
    #   company_app(hook.service(build_company(config, http_client=..., plugins=...)))

`enforcement()` reads these environment variables once, when it is called.

- `SHARNESS_URL` is the base URL of `sharness`, without `/pap/messages`.
- `SHARNESS_PAP_API_KEY` is the key `sharness` expects.

Run the PAP Server behind the proxy in `full-enforcement` mode, at an address
only the proxy reaches. `sharness` takes a reply only in a conversation a
client message has started there, so a reply to a message that did not pass
that proxy is kept back.

An allowed reply passes as it is. A blocked reply is not recorded in the
conversation, so no Client Agent reads it. `sharness` keeps it, with its
result. The Server Agent receives the same turn again, with the feedback at
the start of its text, ahead of the client message's own, and answers once
more. When that answer is blocked too, the Client Agent reads a fixed
sentence, `UNANSWERED`, as the reply. A reply with both text and data is
blocked without a check, because `sharness` takes one or the other. A reply is
kept back when `sharness` cannot be reached, does not answer in ten seconds or
answers with an error: one line is logged and the Client Agent reads
`UNANSWERED`.

The hook sends `sharness` each reply it checks once, as the server's, under
the PAP conversation ID. The replies to the message that starts a conversation
go under the ID the proxy names in the `Sharness-Conversation` request header,
because `sharness` learns the PAP Server's ID only after them. A reply is
checked before the SDK gives it an ID, so the hook gives it one. The turns of
one conversation run one at a time, so its replies reach `sharness` in order.
`UNANSWERED`, which the hook writes itself, is not sent.

The proxy forwards a client message that `sharness` blocked with the feedback
in the `Sharness-Feedback` request header. The Server Agent does not receive
that turn. The hook answers it with the feedback, which the PAP Server records
as the reply, so the Client Agent reads why its message was blocked. The PAP
Server records the blocked message as it records any other, and a Server Agent
that reads the PAP Server's stored events finds it there. The feedback is not
sent to `sharness`, which wrote it.

The hook changes what the Server Agent receives in two cases only: it
gives a turn again after a blocked reply, and it keeps back the turn of a
blocked client message. A structured client message is the turn's `data`, and
a structured reply is a reply with `data`. The norms that say what each may
hold are the skill `sharness` serves at `GET /pap/skills/norms/SKILL.md`: give
it to the Server Agent the way it already receives its instructions.

The hook checks what the Server Agent says, not what it does. What the agent
did while it wrote a blocked reply stays done, and it may do it again when it
answers once more. Of a reply the hook checks the text or the data and nothing
else the reply holds, such as an operation or links, and a reply with neither
passes without a check. The hook does not check the opening turn of a Direct
Conversation, which no client message has started in `sharness`, or a message
the SDK writes without the agent, such as its answer to a handoff request. The
order of each conversation's turns is kept in this process: run one process.

The hook uses `httpx`, which the PAP SDK depends on.
"""

from __future__ import annotations

import asyncio
import os
import sys
import uuid
from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Any, Literal, cast
from urllib.parse import unquote
from weakref import WeakValueDictionary

import httpx
from personal_agent_protocol.company import (
    CompanyAgent,
    CompanyRequest,
    CompanyResponse,
    CompanyService,
    Reply,
    Turn,
)

#: How long `sharness` has to answer one check.
CHECK_TIMEOUT_SECONDS = 10.0

#: The request header in which the proxy names the ID `sharness` knows a new conversation by.
CONVERSATION_HEADER = "sharness-conversation"

#: The request header in which the proxy gives the feedback of a blocked client message, percent-encoded.
FEEDBACK_HEADER = "sharness-feedback"

#: The reply a Client Agent receives when no reply of the Server Agent can be delivered.
UNANSWERED = "The agent could not answer this message."

#: The feedback for a reply that carries both text and data.
ONE_CONTENT = "Give a reply text or data, not both."


@dataclass(frozen=True)
class _Told:
    """What the proxy tells the hook about the client message of one request."""

    #: The ID `sharness` knows the conversation by, for a message that starts one.
    conversation_id: str | None = None
    #: The feedback of the message, when `sharness` blocked it.
    feedback: str | None = None


#: What the proxy told the hook in the request being handled.
_TOLD: ContextVar[_Told] = ContextVar("sharness_told", default=_Told())

#: The line of each conversation with a turn that is running or waiting to run.
_LINES: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


class Hook:
    """The two wraps that together check the replies of one PAP Server."""

    def __init__(self, sharness: httpx.AsyncClient) -> None:
        self._sharness = sharness

    def agent(self, inner: CompanyAgent) -> CompanyAgent:
        """An agent that answers with `inner` and delivers only the replies `sharness` allows."""
        return _CheckingAgent(self._sharness, inner)

    def service(self, service: CompanyService) -> CompanyService:
        """`service`, with what the proxy tells the hook in a request kept for the agent."""
        return cast(CompanyService, _ToldService(service))


def enforcement(transport: httpx.AsyncBaseTransport | None = None) -> Hook:
    """The hook for the `sharness` the environment variables name, reached through `transport` when one is given."""
    sharness = httpx.AsyncClient(
        base_url=_setting("SHARNESS_URL"),
        headers={"authorization": f"Bearer {_setting('SHARNESS_PAP_API_KEY')}"},
        timeout=None,
        transport=transport,
    )
    return Hook(sharness)


def _setting(name: str) -> str:
    """The value of the environment variable `name`. The process stops when it is not set."""
    value = os.environ.get(name)
    if not value:
        sys.exit(f"Set {name}. The top of hook.py says what it holds.")
    return value


class _ToldService:
    """A PAP Server's service that keeps for the agent what the proxy tells the hook in a request."""

    def __init__(self, service: CompanyService) -> None:
        self._service = service

    def __getattr__(self, name: str) -> Any:
        return getattr(self._service, name)

    async def handle(self, request: CompanyRequest) -> CompanyResponse:
        """The service's own response to `request`."""
        feedback = request.headers.get(FEEDBACK_HEADER)
        told = _Told(
            conversation_id=request.headers.get(CONVERSATION_HEADER),
            feedback=None if feedback is None else unquote(feedback),
        )
        kept = _TOLD.set(told)
        try:
            return await self._service.handle(request)
        finally:
            _TOLD.reset(kept)


class _CheckingAgent:
    """A Server Agent whose replies pass a check by `sharness`."""

    def __init__(self, sharness: httpx.AsyncClient, inner: CompanyAgent) -> None:
        self._sharness = sharness
        self._inner = inner

    async def respond(self, turn: Turn) -> Sequence[Reply]:
        """The replies to record for `turn`, answered after every earlier turn of its conversation."""
        told = _TOLD.get()
        line = _LINES.setdefault(turn.conversation_id, asyncio.Lock())
        async with line:
            return await self._answer(turn, told)

    async def _answer(self, turn: Turn, told: _Told) -> Sequence[Reply]:
        """The replies to record for `turn`: the inner agent's own when every
        check allows them, and the feedback in their place when the proxy
        found the turn's client message blocked.
        """
        if turn.opening:
            return await self._inner.respond(turn)
        if told.feedback is not None:
            return [Reply(text=told.feedback)]
        conversation_id = told.conversation_id or turn.conversation_id
        delivered, feedback, complete = await self._checked(
            conversation_id, await self._inner.respond(turn)
        )
        if feedback:
            again, feedback, checked = await self._checked(
                conversation_id, await self._inner.respond(_retry(turn, feedback))
            )
            delivered = [*delivered, *again]
            complete = complete and checked and not feedback
        return delivered if complete else [*delivered, Reply(text=UNANSWERED)]

    async def _checked(
        self, conversation_id: str, replies: Sequence[Reply]
    ) -> tuple[list[Reply], list[str], bool]:
        """Sends `sharness` each of `replies` in order. Returns the replies to
        record, the feedback of each blocked reply, and whether no reply was
        kept back because it could not be checked.
        """
        delivered: list[Reply] = []
        feedback: list[str] = []
        complete = True
        for reply in replies:
            if reply.text is not None and reply.data is not None:
                feedback.append(ONE_CONTENT)
                continue
            message = _content_of(reply)
            if message is None:
                delivered.append(reply)
                continue
            result = await _check(self._sharness, conversation_id, message)
            if result.type == "allowed":
                delivered.append(reply)
            elif result.type == "blocked":
                feedback.extend(result.feedback)
            else:
                complete = False
        return delivered, feedback, complete


def _retry(turn: Turn, feedback: Sequence[str]) -> Turn:
    """`turn` as the agent receives it after `feedback` blocked its reply."""
    lines = [
        "Your reply to this message was blocked and was not delivered.",
        *feedback,
        "Answer the message again.",
        *([] if turn.text is None else ["", turn.text]),
    ]
    return replace(turn, text="\n".join(lines))


def _content_of(reply: Reply) -> dict[str, Any] | None:
    """The text of a reply, or its data when it has no text, or nothing when it has neither."""
    if reply.text is not None:
        return {"text": reply.text}
    return None if reply.data is None else {"data": reply.data}


@dataclass(frozen=True)
class _Result:
    """What `sharness` decided about a message, or that it decided nothing."""

    type: Literal["allowed", "blocked", "unavailable"]
    #: The feedback of a blocked message.
    feedback: Sequence[str] = ()


async def _check(
    sharness: httpx.AsyncClient, conversation_id: str, message: dict[str, Any]
) -> _Result:
    """Sends `sharness` one reply of the conversation with `POST /pap/messages`
    and returns the result. A check that gives none is logged in one line.
    """
    reply_id = f"reply_{uuid.uuid4()}"
    submission = {
        "conversationId": conversation_id,
        "id": reply_id,
        "sender": "server",
        "message": message,
    }
    try:
        posting = sharness.post("/pap/messages", json=submission)
        response = await asyncio.wait_for(posting, CHECK_TIMEOUT_SECONDS)
        body = response.raise_for_status().json()
        if body["type"] == "allowed":
            return _Result("allowed")
        if body["type"] == "blocked":
            return _Result("blocked", tuple(body["feedback"]))
        failure = f"an unknown result, {body['type']!r}"
    except Exception as error:  # noqa: BLE001 - A check that fails for any reason is a check with no result.
        failure = repr(error)
    print(
        f"Social Harness gave no result for reply {reply_id} in conversation {conversation_id}: {failure}",
        file=sys.stderr,
    )
    return _Result("unavailable")
