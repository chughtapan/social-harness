"""Forward PAP traffic and copy or check conversation messages with Social Harness."""

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
from collections import OrderedDict
from contextlib import suppress
from datetime import UTC, datetime
from http import HTTPStatus
from urllib.parse import quote, unquote, urlsplit
from weakref import WeakValueDictionary

import httpx
import uvicorn
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse

RESULT_LIMIT = 100_000
DISCOVERY = "/.well-known/poppy.json"
CONVERSATION = "sharness-conversation"
FEEDBACK = "sharness-feedback"
HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}
LOG = logging.getLogger("proxy")


def end_to_end(headers):
    removed = HOP_HEADERS | {
        name.strip().lower() for name in headers.get("connection", "").split(",")
    }
    return [
        (name.lower(), value) for name, value in headers.raw if name.decode().lower() not in removed
    ]


def document(data, default=None):
    try:
        value = json.loads(data)
    except ValueError:
        return default
    return value if isinstance(value, dict) else default


def claims(request):
    try:
        _, payload, _ = request.headers.get("poppy-session", "").split(".")
        return document(base64.urlsafe_b64decode(payload + "==="), {})
    except ValueError:
        return {}


def session_verifier(http, **options):
    """Verify the signed request before enforcement. The PAP Server owns replay detection."""
    from personal_agent_protocol import AgentIdentityClient
    from personal_agent_protocol.company import (
        IdentityClientResolver,
        MemoryReplayCache,
    )
    from personal_agent_protocol.company.verify import verify_session_jwt

    identity = AgentIdentityClient(http_client=http, **options)
    resolver = IdentityClientResolver(identity)

    async def resolve(client_id, kid):
        return await resolver.resolve(client_id, kid=kid)

    async def verify(request):
        try:
            _, access_token = request.headers.get("authorization", "").split()
        except ValueError:
            access_token = None
        session = await verify_session_jwt(
            request.headers.get("poppy-session", ""),
            issuer=claims(request).get("aud", ""),
            method=request.method,
            url=f"https://{request.headers['host']}{request.scope['raw_path'].decode('ascii')}",
            resolve=resolve,
            replay_cache=MemoryReplayCache(),
            now=datetime.now(UTC),
            access_token=access_token,
        )
        sender = {"iss": session.client_id, "sub": session.sub}
        if session.agent_id is not None:
            sender["agent_id"] = session.agent_id
        return sender

    return verify


def content(message):
    if not isinstance(message, dict):
        return None
    author = message.get("author")
    if isinstance(author, dict) and author.get("type") == "human":
        return None
    text, data = message.get("text"), message.get("data")
    if isinstance(text, str) and data is None:
        return {"text": text}
    if text is None and isinstance(data, dict):
        return {"data": data}
    return None


def first_id(sender, request_id):
    # A retry must use the same ID before the PAP Server assigns one.
    encoded = json.dumps([sender, request_id], ensure_ascii=False, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(hashlib.sha256(encoded).digest()).decode().rstrip("=")


def unavailable():
    return JSONResponse({"error": "temporarily_unavailable"}, 503, {"retry-after": "1"})


class Proxy:
    def __init__(self, upstream, conversations, sharness, api_key, *, mode="shadow", verify=None):
        if mode not in ("shadow", "client-enforcement", "full-enforcement"):
            raise ValueError("Unknown proxy mode")
        if mode != "shadow" and verify is None:
            raise ValueError("Enforcement requires Session verification.")
        self.upstream = upstream
        self.path = conversations.rstrip("/")
        self.sharness = sharness
        self.authorization = {"authorization": f"Bearer {api_key}"}
        self.mode = mode
        self.verify = verify
        self.tasks_path = None
        self.discovery_lock = asyncio.Lock()
        self.results = OrderedDict()
        self.locks = WeakValueDictionary()
        self.pending = set()

    async def __call__(self, scope, receive, send):
        request = Request(scope, receive)
        try:
            response = await self.forward(request)
        except (TimeoutError, httpx.HTTPError):
            response = Response(status_code=502)
        await response(scope, receive, send)

    async def forward(self, request):
        path = request.scope["raw_path"].decode("ascii")
        headers = httpx.Headers(end_to_end(request.headers))
        # Only this proxy can supply instructions to the hook.
        headers.pop(CONVERSATION, None)
        headers.pop(FEEDBACK, None)
        target = self.upstream.base_url.copy_with(raw_path=request.scope["raw_path"])
        if request.scope["query_string"]:
            target = target.copy_with(query=request.scope["query_string"])
        body = await request.body()
        outgoing = httpx.Request(request.method, target, headers=headers, content=body)
        if path == self.path or path.startswith(self.path + "/"):
            return await self.conversation(request, outgoing, path[len(self.path) :], body)
        if self.mode != "shadow" and request.method in ("GET", "HEAD"):
            if path.startswith("/pap/skills/"):
                skill = await asyncio.wait_for(self.sharness.request(request.method, path), 3)
                return buffered(skill)
            if request.method == "GET":
                if path == DISCOVERY:
                    return await self.discovery(outgoing)
                if self.tasks_path is None:
                    async with self.discovery_lock:
                        if self.tasks_path is None:
                            url = self.upstream.base_url.copy_with(path=DISCOVERY)
                            probe = httpx.Request("GET", url, headers={"host": headers["host"]})
                            with suppress(httpx.HTTPError, TimeoutError):
                                await asyncio.wait_for(self.discovery(probe), 3)
                            self.tasks_path = self.tasks_path or self.default_tasks()
                if path == self.tasks_path:
                    return await self.tasks(outgoing)
        return stream(await self.upstream.send(outgoing, stream=True))

    def default_tasks(self):
        return self.path.rsplit("/", 1)[0] + "/tasks"

    async def discovery(self, request):
        request.headers["accept-encoding"] = "identity"
        response = await self.upstream.send(request)
        own = document(response.content)
        if not response.is_success or own is None:
            return buffered(response)
        tasks = own.get("tasks")
        endpoint = tasks.get("endpoint") if isinstance(tasks, dict) else None
        if isinstance(endpoint, str) and urlsplit(endpoint).netloc:
            self.tasks_path = urlsplit(endpoint).path
            return buffered(response)
        self.tasks_path = self.default_tasks()
        own["tasks"] = {"endpoint": f"https://{request.headers['host']}{self.tasks_path}"}
        return rewritten(response, own)

    async def tasks(self, request):
        request.headers["accept-encoding"] = "identity"
        response = await self.upstream.send(request)
        missing = response.status_code == HTTPStatus.NOT_FOUND
        if not missing and not response.is_success:
            return buffered(response)
        own = {} if missing else document(response.content)
        if own is None:
            return buffered(response)
        try:
            listed = await asyncio.wait_for(
                self.sharness.get("/pap/tasks", headers=self.authorization), timeout=3
            )
            index = listed.raise_for_status().json()["skill_index"]
            if not isinstance(index["skills"], list):
                raise ValueError("Invalid skill index")
        except (TimeoutError, httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            LOG.warning("Could not list norms: %s", error)
            return buffered(response)
        existing = own.get("skill_index") or {}
        if not isinstance(existing, dict) or not isinstance(existing.get("skills", []), list):
            return buffered(response)
        own["skill_index"] = {
            **index,
            **existing,
            "skills": existing.get("skills", []) + index["skills"],
        }
        return JSONResponse(own) if missing else rewritten(response, own)

    async def conversation(self, request, outgoing, route, body):
        parts = [part for part in route.split("/") if part]
        try:
            if parts and re.search(r"%(?![0-9a-fA-F]{2})", parts[0]):
                raise ValueError("Malformed conversation ID")
            conversation = unquote(parts[0], errors="strict") if parts else None
        except ValueError:
            if self.mode != "shadow":
                return JSONResponse({"error": "invalid_request"}, 400)
            return stream(await self.upstream.send(outgoing, stream=True))

        sends = request.method == "POST" and (not parts or parts[1:] == ["messages"])
        posted = document(body, {}) if sends else {}
        message = content(posted.get("message"))
        request_id = posted.get("id")
        submission = None
        if message is not None and isinstance(request_id, str):
            submission = {"id": request_id, "message": message}
        if self.mode == "shadow":
            who = claims(request)
            sender = {k: who[k] for k in ("iss", "sub", "agent_id") if isinstance(who.get(k), str)}
            if submission and "iss" in sender and "sub" in sender:
                submission["sender"] = sender
            else:
                submission = None
            return await self.shadow(outgoing, conversation, submission)

        if "message" in posted and submission is None:
            return JSONResponse(
                {
                    "error": "invalid_request",
                    "error_description": (
                        "Send a request ID and an agent's message with either text or data."
                    ),
                },
                400,
            )
        return await self.enforce(request, outgoing, conversation, submission)

    async def enforce(self, request, outgoing, conversation, submission):
        first = None
        if submission:
            if self.verify is None:
                raise RuntimeError("Enforcement requires Session verification.")
            try:
                sender = await self.verify(request)
            except Exception as error:  # noqa: BLE001 - Fail closed if the verifier fails.
                LOG.warning("Session verification failed: %s", error)
                return JSONResponse({"error": "invalid_session"}, 400)
            if conversation is None:
                first = first_id(sender, submission["id"])
            result = await self.check(conversation or first, {**submission, "sender": sender})
            if isinstance(result, Response):
                return result
            if result["type"] == "blocked":
                feedback = "\n".join(result["feedback"])
                if self.mode == "client-enforcement":
                    return JSONResponse(
                        {"error": "message_blocked", "error_description": feedback}, 422
                    )
                outgoing.headers[FEEDBACK] = quote(feedback, safe="")
            if first and self.mode == "full-enforcement":
                outgoing.headers[CONVERSATION] = first

        return await self.forward_checked(outgoing, conversation, first)

    async def forward_checked(self, outgoing, conversation, first):
        copies = self.mode == "client-enforcement"
        if first or copies:
            outgoing.headers["accept-encoding"] = "identity"
        response = await self.upstream.send(outgoing, stream=True)
        if first and response.is_success:
            try:
                page = document(await response.aread(), {})
            finally:
                await response.aclose()
            assigned = page.get("conversation_id")
            if isinstance(assigned, str):
                failure = await self.alias(first, assigned)
                if failure is not None:
                    return failure
                if copies:
                    self.replies(assigned, page.get("events", []))
            return buffered(response)
        if copies:
            return self.observe(response, conversation)
        return stream(response)

    async def shadow(self, outgoing, conversation, submission):
        # Reserve the message's place before a concurrent read can copy the reply.
        accepted = asyncio.get_running_loop().create_future()
        if conversation and submission:
            self.copy(conversation, submission, accepted)
        outgoing.headers["accept-encoding"] = "identity"
        response = None
        try:
            response = await self.upstream.send(outgoing, stream=True)
        finally:
            accepted.set_result(response is not None and response.is_success)
        return self.observe(response, conversation, None if conversation else submission)

    def observe(self, response, conversation, opening=None):
        if not response.is_success:
            return stream(response)
        events = "text/event-stream" in response.headers.get("content-type", "")

        async def observed():
            pending = bytearray()
            async for chunk in response.aiter_raw():
                pending.extend(chunk)
                if events:
                    frames = bytes(pending).replace(b"\r\n", b"\n").split(b"\n\n")
                    pending = bytearray(frames.pop())
                    for frame in frames:
                        lines = frame.splitlines()
                        if not any(line.startswith(b"event:") for line in lines):
                            data = b"\n".join(
                                line[5:].lstrip() for line in lines if line.startswith(b"data:")
                            )
                            self.replies(conversation, [document(data)])
                yield chunk
            if not events:
                page = document(pending, {})
                named = conversation or page.get("conversation_id")
                if isinstance(named, str):
                    if opening:
                        self.copy(named, opening)
                    self.replies(named, page.get("events", []))

        return stream(response, observed())

    def replies(self, conversation, events):
        if not conversation or not isinstance(events, list):
            return
        for event in events:
            if not isinstance(event, dict) or event.get("type") != "message":
                continue
            message = event.get("message")
            fields = content(message)
            if fields and message.get("role") == "company" and isinstance(message.get("id"), str):
                self.copy(
                    conversation, {"id": message["id"], "sender": "server", "message": fields}
                )

    def copy(self, conversation, submission, accepted=None):
        if (conversation, submission["id"]) in self.results:
            return
        task = asyncio.create_task(self.check(conversation, submission, accepted))
        self.pending.add(task)
        task.add_done_callback(self.pending.discard)

    async def check(self, conversation, submission, accepted=None):
        key = conversation, submission["id"]
        async with self.locks.setdefault(conversation, asyncio.Lock()):
            if accepted is not None and not await accepted:
                return None
            if key in self.results:
                return self.results[key]
            try:
                response = await asyncio.wait_for(
                    self.sharness.post(
                        "/pap/messages",
                        headers=self.authorization,
                        json={"conversationId": conversation, **submission},
                    ),
                    timeout=10,
                )
                result = document(response.content, {})
                if (
                    response.status_code == HTTPStatus.BAD_REQUEST
                    and result.get("type") == "invalid_request"
                    and self.mode != "shadow"
                ):
                    return JSONResponse({"error": "invalid_request"}, 400)
                response.raise_for_status()
                if result.get("type") == "blocked" and isinstance(result.get("feedback"), list):
                    result["feedback"] = [str(line) for line in result["feedback"]]
                elif result.get("type") != "allowed":
                    raise ValueError("Missing firewall result")
            except (TimeoutError, httpx.HTTPError, ValueError) as error:
                LOG.warning(
                    "Could not check message %s in %s: %s", submission["id"], conversation, error
                )
                return unavailable()
            self.results[key] = result
            if len(self.results) > RESULT_LIMIT:
                self.results.popitem(last=False)
            return result

    async def alias(self, conversation, assigned):
        try:
            response = await asyncio.wait_for(
                self.sharness.post(
                    "/pap/conversations",
                    headers=self.authorization,
                    json={"conversationId": conversation, "alias": assigned},
                ),
                timeout=10,
            )
            if response.status_code == HTTPStatus.CONFLICT:
                return JSONResponse({"error": "conversation_id_conflict"}, 409)
            response.raise_for_status()
        except (TimeoutError, httpx.HTTPError) as error:
            LOG.warning("Could not register conversation %s: %s", assigned, error)
            return unavailable()
        return None


def buffered(response):
    result = Response(response.content, response.status_code)
    result.raw_headers = [
        (k, v) for k, v in end_to_end(response.headers) if k != b"content-encoding"
    ]
    if "content-encoding" in response.headers:
        result.headers["content-length"] = str(len(response.content))
    return result


def rewritten(response, data):
    result = JSONResponse(data)
    for key, value in end_to_end(response.headers):
        if key not in (b"content-type", b"content-length", b"content-encoding", b"etag"):
            result.raw_headers.append((key, value))
    return result


def stream(response, body=None):
    async def deliver(scope, receive, send):
        try:
            result = StreamingResponse(
                body or response.aiter_raw(), status_code=response.status_code
            )
            result.raw_headers = end_to_end(response.headers)
            await result(scope, receive, send)
        finally:
            await response.aclose()

    return deliver


def setting(name):
    if not os.getenv(name):
        raise SystemExit(f"Set {name}.")
    return os.environ[name]


async def main():
    port = int(setting("PROXY_PORT"))
    mode = os.getenv("PROXY_MODE", "shadow")
    if mode not in ("shadow", "full-enforcement"):
        raise SystemExit("Set PROXY_MODE to shadow or full-enforcement.")
    async with (
        httpx.AsyncClient(
            base_url=setting("PROXY_UPSTREAM"), timeout=httpx.Timeout(10, read=None)
        ) as upstream,
        httpx.AsyncClient(base_url=setting("SHARNESS_URL"), timeout=10) as sharness,
        httpx.AsyncClient() as public,
    ):
        proxy = Proxy(
            upstream,
            setting("PROXY_PATH"),
            sharness,
            setting("SHARNESS_PAP_API_KEY"),
            mode=mode,
            verify=session_verifier(public) if mode != "shadow" else None,
        )
        config = uvicorn.Config(
            proxy, host="0.0.0.0", port=port, lifespan="off", proxy_headers=False
        )
        await uvicorn.Server(config).serve()
        if proxy.pending:
            _, waiting = await asyncio.wait(proxy.pending, timeout=10)
            for task in waiting:
                task.cancel()


if __name__ == "__main__":
    asyncio.run(main())
