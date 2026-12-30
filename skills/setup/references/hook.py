"""Checks each reply of a PAP Server built on the Python PAP SDK with `sharness`,
and answers a blocked client message with its feedback.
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

#: The proxy percent-encodes feedback in this header.
FEEDBACK_HEADER = "sharness-feedback"

#: The reply a Client Agent receives when no reply of the Server Agent can be delivered.
UNANSWERED = "The agent could not answer this message."

#: The feedback for a reply that carries both text and data.
ONE_CONTENT = "Give a reply text or data, not both."


@dataclass(frozen=True)
class _ProxyInstructions:
    """What the proxy tells the hook about the client message of one request."""

    #: The ID `sharness` knows the conversation by, for a message that starts one.
    conversation_id: str | None = None
    #: The feedback of the message, when `sharness` blocked it.
    feedback: str | None = None


#: What the proxy told the hook in the request being handled.
_INSTRUCTIONS: ContextVar[_ProxyInstructions] = ContextVar("sharness_instructions")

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
        return cast(CompanyService, _InstructedService(service))


def enforcement(transport: httpx.AsyncBaseTransport | None = None) -> Hook:
    """The hook for the `sharness` that `SHARNESS_URL` and `SHARNESS_PAP_API_KEY`
    name, reached through `transport` when one is given. `sections/hook.md` in
    the setup skill describes what the hook does.
    """
    sharness = httpx.AsyncClient(
        base_url=_setting("SHARNESS_URL"),
        headers={"authorization": f"Bearer {_setting('SHARNESS_PAP_API_KEY')}"},
        timeout=CHECK_TIMEOUT_SECONDS,
        transport=transport,
    )
    return Hook(sharness)


def _setting(name: str) -> str:
    """Exits the process when the environment variable `name` is not set."""
    value = os.environ.get(name)
    if not value:
        sys.exit(f"Set {name}.")
    return value


class _InstructedService:
    """Pass the proxy's headers to the agent for this request only."""

    def __init__(self, service: CompanyService) -> None:
        self._service = service

    def __getattr__(self, name: str) -> Any:
        return getattr(self._service, name)

    async def handle(self, request: CompanyRequest) -> CompanyResponse:
        feedback = request.headers.get(FEEDBACK_HEADER)
        instructions = _ProxyInstructions(
            conversation_id=request.headers.get(CONVERSATION_HEADER),
            feedback=None if feedback is None else unquote(feedback),
        )
        token = _INSTRUCTIONS.set(instructions)
        try:
            return await self._service.handle(request)
        finally:
            _INSTRUCTIONS.reset(token)


class _CheckingAgent:
    """A Server Agent whose replies pass a check by `sharness`."""

    def __init__(self, sharness: httpx.AsyncClient, inner: CompanyAgent) -> None:
        self._sharness = sharness
        self._inner = inner

    async def respond(self, turn: Turn) -> Sequence[Reply]:
        """Answer turns in conversation order."""
        instructions = _INSTRUCTIONS.get(_ProxyInstructions())
        line = _LINES.setdefault(turn.conversation_id, asyncio.Lock())
        async with line:
            return await self._answer(turn, instructions)

    async def _answer(self, turn: Turn, instructions: _ProxyInstructions) -> Sequence[Reply]:
        """The replies to record for `turn`: the inner agent's own when every
        check allows them, and the feedback in their place when the proxy
        found the turn's client message blocked.
        """
        if turn.opening:
            return await self._inner.respond(turn)
        if instructions.feedback is not None:
            return [Reply(text=instructions.feedback)]
        conversation_id = instructions.conversation_id or turn.conversation_id
        delivered, feedback, complete = await self._check_replies(
            conversation_id, await self._inner.respond(turn)
        )
        if feedback:
            again, feedback, checked = await self._check_replies(
                conversation_id, await self._inner.respond(_retry(turn, feedback))
            )
            delivered.extend(again)
            complete = complete and checked and not feedback
        return delivered if complete else [*delivered, Reply(text=UNANSWERED)]

    async def _check_replies(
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
    lines = [
        "Your reply to this message was blocked and was not delivered.",
        *feedback,
        "Answer the message again.",
        *([] if turn.text is None else ["", turn.text]),
    ]
    return replace(turn, text="\n".join(lines))


def _content_of(reply: Reply) -> dict[str, Any] | None:
    if reply.text is not None:
        return {"text": reply.text}
    return None if reply.data is None else {"data": reply.data}


@dataclass(frozen=True)
class _Result:
    """The result `sharness` gave for a message, or that it gave none."""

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
        f"Social Harness gave no result for reply {reply_id} "
        f"in conversation {conversation_id}: {failure}",
        file=sys.stderr,
    )
    return _Result("unavailable")
