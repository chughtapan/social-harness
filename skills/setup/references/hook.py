"""A hook that adds enforcement to an existing PAP Server built on the Python
PAP SDK, `personal_agent_protocol`. The PAP Server sends `sharness` each client
message before the Server Agent receives it and each reply before it is
recorded, with `POST /pap/messages`, and acts on the result of each check.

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

A blocked client message does not reach the Server Agent. The Client Agent
receives the feedback as the reply, recorded in the conversation like any other
reply. A blocked reply is not recorded, so no Client Agent reads it. The Server
Agent receives the same turn again, with the feedback and the client message as
its text, and answers once more. When that answer is blocked too, the Client
Agent receives `UNANSWERED`. An allowed message passes as it is.

A message is kept back when `sharness` cannot be reached, does not answer in
ten seconds or answers with an error, and one line is logged. The Client Agent
receives `UNCHECKED` for its own message and `UNANSWERED` for a reply.

Each message is sent once, with the `iss`, `sub` and `agent_id` of the Session
JWT that the SDK verified for the request, and with the PAP conversation ID. A
client message keeps its request ID. A reply is checked before the SDK gives it
an ID, so the hook gives it one. The turns of one conversation run one at a
time, so its messages reach `sharness` in order. The texts the hook writes
itself, feedback included, are not sent.

The hook marks each response with the `Sharness-Checked` header. The shadow
proxy, `proxy.ts`, copies nothing from a marked response, so a PAP Server with
the hook can stay behind the proxy, or the proxy can be removed.

A Client Agent discovers the norms of `sharness` through the PAP Server's own
discovery. The service lists the skills that `GET /pap/tasks` of `sharness`
lists in its tasks response, after the PAP Server's own skills. A PAP Server
that lists nothing in a tasks response gets a tasks endpoint that lists those
skills alone, without verifying the Session, and names it as `tasks.endpoint`
in `poppy.json`. The service answers each `GET` under `/pap/skills/` with what
`sharness` serves there, the skill's text, so that path must reach the PAP
Server at its public address. When `sharness` does not answer with its skills,
the Client Agent receives the PAP Server's own tasks response and one line is
logged. The SDK's `skills` configuration is not used for this: it would fix the
norms when the PAP Server starts, and would keep the PAP Server from starting
while `sharness` is away.

The hook does not check a message a person wrote, the opening turn of a Direct
Conversation, or a message the SDK writes without the agent, such as its answer
to a handoff request. The SDK records a blocked client message in the
conversation, where only the Client Agent that sent it reads it. The line of
each conversation is kept in this process: run one process.

The hook uses `httpx` and `jwt`, which the PAP SDK depends on.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Any, Literal, cast
from urllib.parse import urlsplit
from weakref import WeakValueDictionary

import httpx
import jwt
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

#: How long `sharness` has to list its skills or to return the text of one.
SKILL_TIMEOUT_SECONDS = 3.0

#: The path of a PAP Server's discovery document.
DISCOVERY_PATH = "/.well-known/poppy.json"

#: The path under which `sharness` serves the text of its skills, there and at the PAP Server's public address.
SKILLS_PATH = "/pap/skills/"

#: The response header that says the PAP Server sends its own messages to `sharness`.
CHECKED_HEADER = "sharness-checked"

#: The reply a Client Agent receives when no reply of the Server Agent can be delivered.
UNANSWERED = "The agent could not answer this message."

#: The reply a Client Agent receives when its message is kept back because it could not be checked.
UNCHECKED = "This message could not be checked. Send it again later."

#: The request ID and the sender of the client message of the request being handled.
_POSTED: ContextVar[dict[str, Any] | None] = ContextVar("sharness_posted", default=None)

#: The line of each conversation with a turn that is running or waiting to run.
_LINES: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


class Hook:
    """The two wraps that together enforce the results of `sharness` in one PAP Server."""

    def __init__(self, sharness: httpx.AsyncClient) -> None:
        self._sharness = sharness

    def agent(self, inner: CompanyAgent) -> CompanyAgent:
        """An agent that answers with `inner` and checks each message on the way in and out."""
        return _CheckingAgent(self._sharness, inner)

    def service(self, service: CompanyService) -> CompanyService:
        """`service`, with each request's sender and ID kept for the agent, each response marked, and the norms skill in what it lists."""
        return cast(CompanyService, _MarkingService(self._sharness, service))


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


class _MarkingService:
    """A PAP Server's service that marks each response, names each request's sender to the agent and lists the norms skill."""

    def __init__(self, sharness: httpx.AsyncClient, service: CompanyService) -> None:
        self._sharness = sharness
        self._service = service

    def __getattr__(self, name: str) -> Any:
        return getattr(self._service, name)

    async def handle(self, request: CompanyRequest) -> CompanyResponse:
        """The marked response to `request`: the service's own, with the norms skill where a Client Agent looks for it, or the text of a skill of `sharness`."""
        path = urlsplit(request.url).path
        reads = request.method == "GET"
        if reads and path.startswith(SKILLS_PATH):
            return _marked(await _skill_text(self._sharness, path))
        _POSTED.set(_posted(request))
        response = await self._service.handle(request)
        if reads:
            tasks_endpoint = self._service.config.tasks_endpoint
            response = await _with_norms_skill(self._sharness, tasks_endpoint, path, response)
        return _marked(response)


def _marked(response: CompanyResponse) -> CompanyResponse:
    """`response` with the header that tells the shadow proxy to copy nothing from it."""
    return replace(response, headers={**response.headers, CHECKED_HEADER: "1"})


def _posted(request: CompanyRequest) -> dict[str, Any] | None:
    """The request ID and the Session's sender of a request that posts a message,
    or nothing for any other request. The SDK verifies the Session before it
    calls the agent, so the agent reads only a verified sender.
    """
    try:
        session = request.headers["poppy-session"]
        claims = jwt.decode(session, options={"verify_signature": False})
        sender = {name: claims[name] for name in ("iss", "sub", "agent_id") if name in claims}
        return {"id": json.loads(request.body)["id"], "sender": sender}
    except (KeyError, TypeError, ValueError, jwt.PyJWTError):
        return None


async def _skill_text(sharness: httpx.AsyncClient, path: str) -> CompanyResponse:
    """The response of `sharness` to a request for the text of the skill at `path`."""
    try:
        response = await asyncio.wait_for(sharness.get(path), SKILL_TIMEOUT_SECONDS)
    except Exception:  # noqa: BLE001 - A skill that cannot be fetched for any reason is a skill `sharness` did not serve.
        return CompanyResponse(502)
    content_type = response.headers.get("content-type", "text/plain")
    return CompanyResponse(response.status_code, response.text, {"content-type": content_type})


async def _with_norms_skill(
    sharness: httpx.AsyncClient, tasks_endpoint: str, path: str, response: CompanyResponse
) -> CompanyResponse:
    """The service's discovery document or tasks response at `path`, with the
    norms skill where a Client Agent looks for it: the document names
    `tasks_endpoint`, and the tasks response lists the skills of `sharness`
    after the PAP Server's own. Any other response is returned as it is.
    """
    if path == DISCOVERY_PATH and response.status == 200:
        return replace(response, body={"tasks": {"endpoint": tasks_endpoint}, **response.body})
    if path != urlsplit(tasks_endpoint).path or response.status not in (200, 404):
        return response
    try:
        listing = await asyncio.wait_for(sharness.get("/pap/tasks"), SKILL_TIMEOUT_SECONDS)
        listed = listing.raise_for_status().json()["skill_index"]
        norms = [*listed["skills"]]
    except Exception as error:  # noqa: BLE001 - A list that fails for any reason is a list `sharness` did not send.
        print(f"Social Harness did not list its skills: {error!r}", file=sys.stderr)
        return response
    own = response if response.status == 200 else CompanyResponse(200, {})
    index = own.body.get("skill_index", {})
    merged = {**listed, **index, "skills": [*index.get("skills", []), *norms]}
    return replace(own, body={**own.body, "skill_index": merged})


class _CheckingAgent:
    """A Server Agent whose turns and replies pass a check by `sharness`."""

    def __init__(self, sharness: httpx.AsyncClient, inner: CompanyAgent) -> None:
        self._sharness = sharness
        self._inner = inner

    async def respond(self, turn: Turn) -> Sequence[Reply]:
        """The replies to record for `turn`, answered after every earlier turn of its conversation."""
        line = _LINES.setdefault(turn.conversation_id, asyncio.Lock())
        async with line:
            return await self._answer(turn)

    async def _answer(self, turn: Turn) -> Sequence[Reply]:
        """The replies to record for `turn`: the inner agent's own when every check allows them."""
        if turn.author == "human" or turn.opening:
            return await self._inner.respond(turn)
        conversation_id = turn.conversation_id
        message = _content_of(turn)
        if message is not None:
            posted = _POSTED.get()
            if posted is None:
                print(
                    f"A message in conversation {conversation_id} reached the agent outside a request the hook's service handled",
                    file=sys.stderr,
                )
                return [Reply(text=UNCHECKED)]
            result = await _check(
                self._sharness, conversation_id, posted["id"], posted["sender"], message
            )
            if result.type == "blocked":
                return [Reply(text="\n".join(result.feedback))]
            if result.type == "unavailable":
                return [Reply(text=UNCHECKED)]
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
            message = _content_of(reply)
            if message is None:
                delivered.append(reply)
                continue
            reply_id = f"reply_{uuid.uuid4()}"
            result = await _check(self._sharness, conversation_id, reply_id, "server", message)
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


def _content_of(message: Turn | Reply) -> dict[str, Any] | None:
    """The text of a turn or a reply, or its data when it has no text, or nothing when it has neither."""
    if message.text is not None:
        return {"text": message.text}
    return None if message.data is None else {"data": message.data}


@dataclass(frozen=True)
class _Result:
    """What `sharness` decided about a message, or that it decided nothing."""

    type: Literal["allowed", "blocked", "unavailable"]
    #: The feedback of a blocked message.
    feedback: Sequence[str] = ()


async def _check(
    sharness: httpx.AsyncClient,
    conversation_id: str,
    message_id: str,
    sender: dict[str, str] | Literal["server"],
    message: dict[str, Any],
) -> _Result:
    """Sends `sharness` one message with `POST /pap/messages` and returns the result. A check that fails is logged in one line."""
    submission = {
        "conversationId": conversation_id,
        "id": message_id,
        "sender": sender,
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
        f"Social Harness gave no result for message {message_id} in conversation {conversation_id}: {failure}",
        file=sys.stderr,
    )
    return _Result("unavailable")
