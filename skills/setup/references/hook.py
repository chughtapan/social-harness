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
- `SHARNESS_PAP_API_KEY` is the key `sharness` expects on `POST /pap/messages`
  and `GET /pap/tasks`.
- `SHARNESS_UNAVAILABLE` says what happens to a message when `sharness` cannot
  be reached, does not answer in ten seconds or answers with an error.
  `refuse`, the default, keeps the message back and answers with a fixed text.
  `deliver` lets the message through unchecked.

A blocked client message does not reach the Server Agent. The Client Agent
receives the feedback as the reply, recorded in the conversation like any other
reply. A blocked reply is not recorded, so no Client Agent reads it. The Server
Agent receives the same turn again, with the feedback and the client message as
its text, and answers once more. When that answer is blocked too, the Client
Agent receives `UNANSWERED`. An allowed message passes as it is.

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

The checks are sent with `httpx`, which the PAP SDK depends on.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import os
import sys
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from typing import Any, Literal, cast
from urllib.parse import urljoin, urlsplit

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

#: Sends one HTTP request and returns its response.
Send = Callable[[httpx.Request], Awaitable[httpx.Response]]


@dataclass(frozen=True)
class HookOptions:
    """What the hook needs to send checks and to act on a check that fails."""

    #: The URL of Social Harness.
    sharness_url: str
    #: The key for `POST /pap/messages` and `GET /pap/tasks`.
    api_key: str
    #: What happens to a message that could not be checked.
    when_unavailable: Literal["refuse", "deliver"]
    #: Sends a request to Social Harness.
    send: Send
    #: Records one line about a request `sharness` did not answer as expected.
    log: Callable[[str], None]


class Hook:
    """The two wrappers that together enforce the results of `sharness` in one PAP Server."""

    def __init__(self, options: HookOptions) -> None:
        self._options = options
        self._lines: dict[str, _Line] = {}

    def agent(self, inner: CompanyAgent) -> CompanyAgent:
        """An agent that answers with `inner` and checks each message on the way in and out."""
        return _CheckingAgent(self._options, self._lines, inner)

    def service(self, service: CompanyService) -> CompanyService:
        """`service`, with each request's sender and ID kept for the agent while the request is handled, and with the norms skill in what it lists."""
        return cast(CompanyService, _MarkingService(self._options, service))


def enforcement(options: HookOptions | None = None) -> Hook:
    """The hook for `options`, or for what the environment variables describe."""
    return Hook(_from_environment() if options is None else options)


#: The `iss`, `sub` and `agent_id` of a Session JWT.
_Sender = Mapping[str, str]


@dataclass(frozen=True)
class _Posted:
    """Who sent the client message of the request being handled, and the request's ID."""

    sender: _Sender
    id: str


#: What the request being handled says about its client message.
_POSTED: ContextVar[_Posted | None] = ContextVar("sharness_posted", default=None)


class _MarkingService:
    """A PAP Server's service that marks each response, names each request's
    sender to the agent and lists the norms skill.
    """

    def __init__(self, options: HookOptions, service: CompanyService) -> None:
        self._options = options
        self._service = service

    def __getattr__(self, name: str) -> Any:
        return getattr(self._service, name)

    async def handle(self, request: CompanyRequest) -> CompanyResponse:
        """The response to `request`, marked for the shadow proxy: the service's
        own, with the norms skill where a Client Agent looks for it, or the text
        of a skill of `sharness`.
        """
        path = urlsplit(request.url).path
        reads = request.method == "GET"
        if reads and path.startswith(SKILLS_PATH):
            return _marked(await _skill_text(self._options, path))
        token = _POSTED.set(_posted_message(request))
        try:
            response = await self._service.handle(request)
        finally:
            _POSTED.reset(token)
        if reads:
            tasks_endpoint = self._service.config.tasks_endpoint
            response = await _with_norms_skill(self._options, tasks_endpoint, path, response)
        return _marked(response)


def _marked(response: CompanyResponse) -> CompanyResponse:
    """`response` with the header that tells the shadow proxy to copy nothing from it."""
    return replace(response, headers={**response.headers, CHECKED_HEADER: "1"})


async def _skill_text(options: HookOptions, path: str) -> CompanyResponse:
    """The response of `sharness` to a request for the text of the skill at `path`."""
    request = httpx.Request("GET", urljoin(options.sharness_url, path))
    try:
        response = await asyncio.wait_for(options.send(request), SKILL_TIMEOUT_SECONDS)
    except Exception:  # noqa: BLE001 - A skill that cannot be fetched for any reason is a skill `sharness` did not serve.
        return CompanyResponse(502)
    content_type = response.headers.get("content-type", "text/plain")
    return CompanyResponse(response.status_code, response.text, {"content-type": content_type})


async def _with_norms_skill(
    options: HookOptions, tasks_endpoint: str, path: str, response: CompanyResponse
) -> CompanyResponse:
    """The service's discovery document or tasks response at `path`, with the
    norms skill where a Client Agent looks for it: the document names
    `tasks_endpoint`, and the tasks response lists the skills of `sharness`
    after the PAP Server's own. Any other response is returned as it is.
    """
    lists = path == urlsplit(tasks_endpoint).path
    missing = lists and response.status == 404
    own = {} if missing else response.body
    if not (response.status == 200 or missing) or not isinstance(own, dict):
        return response
    if path == DISCOVERY_PATH:
        if isinstance(own.get("tasks"), dict):
            return response
        return replace(response, body={**own, "tasks": {"endpoint": tasks_endpoint}})
    listed = await _sharness_skills(options) if lists else None
    if listed is None:
        return response
    index = own.get("skill_index")
    index = index if isinstance(index, dict) else {}
    skills = index.get("skills")
    skills = skills if isinstance(skills, list) else []
    merged = {**listed, **index, "skills": [*skills, *listed["skills"]]}
    body = {**own, "skill_index": merged}
    return CompanyResponse(200, body) if missing else replace(response, body=body)


async def _sharness_skills(options: HookOptions) -> dict[str, Any] | None:
    """The skill index `sharness` returns from `GET /pap/tasks`, or nothing when
    it does not answer with one, which is logged in one line.
    """
    request = httpx.Request(
        "GET",
        urljoin(options.sharness_url, "/pap/tasks"),
        headers={"authorization": f"Bearer {options.api_key}"},
    )
    try:
        response = await asyncio.wait_for(options.send(request), SKILL_TIMEOUT_SECONDS)
    except Exception as error:  # noqa: BLE001 - A list that fails for any reason is a list `sharness` did not send.
        failure = f"did not answer: {str(error) or type(error).__name__}"
    else:
        body = _parsed(response.content)
        index = body.get("skill_index") if isinstance(body, dict) else None
        if response.is_success and isinstance(index, dict) and isinstance(index.get("skills"), list):
            return index
        failure = f"answered {response.status_code}"
    options.log(f"Social Harness {failure} for the skills it lists")
    return None


def _posted_message(request: CompanyRequest) -> _Posted | None:
    """What a `POST` says about its client message, or nothing when it carries no
    Session JWT or no request ID. The SDK verifies the Session before it calls
    the agent, so the agent reads only a verified sender.
    """
    if request.method != "POST" or not request.body:
        return None
    parts = request.headers.get("poppy-session", "").split(".")
    claims = _parsed(_base64url(parts[1])) if len(parts) > 1 else None
    body = _parsed(request.body)
    if not isinstance(claims, dict) or not isinstance(body, dict):
        return None
    request_id, iss, sub = body.get("id"), claims.get("iss"), claims.get("sub")
    if not isinstance(request_id, str) or not isinstance(iss, str) or not isinstance(sub, str):
        return None
    agent_id = claims.get("agent_id")
    sender = {"iss": iss, "sub": sub}
    if isinstance(agent_id, str):
        sender["agent_id"] = agent_id
    return _Posted(sender=sender, id=request_id)


@dataclass(eq=False)
class _Line:
    """The turns of one conversation that are running or waiting to run."""

    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    length: int = 0


@asynccontextmanager
async def _in_line(lines: dict[str, _Line], conversation_id: str) -> AsyncIterator[None]:
    """Enters after every turn already waiting for the same conversation has left."""
    line = lines.setdefault(conversation_id, _Line())
    line.length += 1
    try:
        async with line.lock:
            yield
    finally:
        line.length -= 1
        if line.length == 0:
            del lines[conversation_id]


class _CheckingAgent:
    """A Server Agent whose turns and replies pass a check by `sharness`."""

    def __init__(self, options: HookOptions, lines: dict[str, _Line], inner: CompanyAgent) -> None:
        self._options = options
        self._lines = lines
        self._inner = inner

    async def respond(self, turn: Turn) -> Sequence[Reply]:
        """The replies to record for `turn`: the inner agent's own when every check allows them."""
        posted = _POSTED.get()
        async with _in_line(self._lines, turn.conversation_id):
            return await _answer(self._options, self._inner, turn, posted)


async def _answer(
    options: HookOptions, inner: CompanyAgent, turn: Turn, posted: _Posted | None
) -> Sequence[Reply]:
    """The replies to record for one turn: the agent's own when every check allows them."""
    if turn.author == "human" or turn.opening:
        return await inner.respond(turn)
    conversation_id = turn.conversation_id
    message = _content_of(turn)
    if message is not None:
        if posted is None:
            result = _unidentified(options, conversation_id)
        else:
            result = await _check(
                options,
                {
                    "conversationId": conversation_id,
                    "id": posted.id,
                    "sender": posted.sender,
                    "message": message,
                },
            )
        if result.type == "blocked":
            return [Reply(text="\n".join(result.feedback))]
        if result.type == "unavailable" and options.when_unavailable == "refuse":
            return [Reply(text=UNCHECKED)]
    first = await _check_replies(options, conversation_id, await inner.respond(turn))
    if not first.feedback:
        return first.delivered if first.complete else [*first.delivered, Reply(text=UNANSWERED)]
    second = await _check_replies(
        options, conversation_id, await inner.respond(_retry(turn, first.feedback))
    )
    delivered = [*first.delivered, *second.delivered]
    complete = first.complete and second.complete and not second.feedback
    return delivered if complete else [*delivered, Reply(text=UNANSWERED)]


def _unidentified(options: HookOptions, conversation_id: str) -> _Result:
    """The result for a client message whose request named no sender, which is logged in one line."""
    options.log(
        f"A message in conversation {conversation_id} reached the agent outside a request the hook's service handled"
    )
    return _Result("unavailable")


def _retry(turn: Turn, feedback: Sequence[str]) -> Turn:
    """`turn` as the agent receives it after `feedback` blocked its reply."""
    lines = [
        "Your reply to this message was blocked and was not delivered.",
        *feedback,
        "Answer the message again.",
        *([] if turn.text is None else ["", turn.text]),
    ]
    return replace(turn, text="\n".join(lines))


@dataclass(frozen=True)
class _Checked:
    """What became of the replies of one answer."""

    #: The replies to record: the allowed ones and those with no message to check.
    delivered: Sequence[Reply]
    #: The feedback of each blocked reply.
    feedback: Sequence[str]
    #: Whether no reply was kept back because it could not be checked.
    complete: bool


async def _check_replies(
    options: HookOptions, conversation_id: str, replies: Sequence[Reply]
) -> _Checked:
    """Sends `sharness` each of `replies` in order and sorts them by result."""
    delivered: list[Reply] = []
    feedback: list[str] = []
    complete = True
    for reply in replies:
        message = _content_of(reply)
        if message is None:
            result = _Result("allowed")
        else:
            result = await _check(
                options,
                {
                    "conversationId": conversation_id,
                    "id": f"reply_{uuid.uuid4()}",
                    "sender": "server",
                    "message": message,
                },
            )
        if result.type == "blocked":
            feedback.extend(result.feedback)
        elif result.type == "allowed" or options.when_unavailable == "deliver":
            delivered.append(reply)
        else:
            complete = False
    return _Checked(delivered, feedback, complete)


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


async def _check(options: HookOptions, submission: Mapping[str, Any]) -> _Result:
    """Sends `sharness` one message, the body of one `POST /pap/messages` request,
    and returns the result. A check that fails is logged in one line.
    """
    request = httpx.Request(
        "POST",
        urljoin(options.sharness_url, "/pap/messages"),
        headers={
            "authorization": f"Bearer {options.api_key}",
            "content-type": "application/json",
        },
        content=json.dumps(submission),
    )
    failure: str
    try:
        response = await asyncio.wait_for(options.send(request), CHECK_TIMEOUT_SECONDS)
    except Exception as error:  # noqa: BLE001 - A check that fails for any reason is a check with no result.
        failure = f"did not answer: {str(error) or type(error).__name__}"
    else:
        if response.is_success:
            result = _result_of(_parsed(response.content))
            if result is not None:
                return result
            failure = "sent no result"
        else:
            failure = f"answered {response.status_code}"
    options.log(
        f"Social Harness {failure} for message {submission['id']} in conversation {submission['conversationId']}"
    )
    return _Result("unavailable")


def _result_of(body: object) -> _Result | None:
    """The result in the body of a response from `sharness`, or nothing when the body holds none."""
    if not isinstance(body, dict):
        return None
    if body.get("type") == "allowed":
        return _Result("allowed")
    feedback = body.get("feedback")
    if body.get("type") != "blocked" or not isinstance(feedback, list):
        return None
    return _Result("blocked", tuple(line for line in feedback if isinstance(line, str)))


def _parsed(text: bytes) -> object:
    """The value `text` holds as JSON, or nothing when it is not JSON."""
    try:
        return json.loads(text)
    except ValueError:
        return None


def _base64url(text: str) -> bytes:
    """The bytes `text` holds as unpadded base64url, or none when it is not base64url."""
    try:
        return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError):
        return b""


def _from_environment() -> HookOptions:
    """The options that the environment variables describe, with the checks sent by `httpx`."""
    when_unavailable = os.environ.get("SHARNESS_UNAVAILABLE", "refuse")
    if when_unavailable not in ("refuse", "deliver"):
        sys.exit(
            "Set SHARNESS_UNAVAILABLE to refuse or deliver. The top of hook.py says what it holds."
        )
    client = httpx.AsyncClient(timeout=None)
    return HookOptions(
        sharness_url=_setting("SHARNESS_URL"),
        api_key=_setting("SHARNESS_PAP_API_KEY"),
        when_unavailable=cast(Literal["refuse", "deliver"], when_unavailable),
        send=client.send,
        log=lambda line: print(line, file=sys.stderr),
    )


def _setting(name: str) -> str:
    """The value of the environment variable `name`. The process stops when it is not set."""
    value = os.environ.get(name)
    if not value:
        sys.exit(f"Set {name}. The top of hook.py says what it holds.")
    return value
