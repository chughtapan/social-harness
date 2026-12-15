"""A simulated guest's personal agent: Claude Haiku 5.5 given one event (a goal and the facts
the guest knows), talking to the salon through its Social Harness server over Poppy.

It is a new client on every run: a fresh key, client metadata on a fresh loopback port and a
fresh user id. It reads the norms the server publishes, then sends acts until the goal is met or
it gives up. When the salon asks for a sign-in, the guest signs in with their phone number, as
they would in a browser, if the event gives one the salon has on file.

    python personal_agent.py <base> <event.json> <out.json>

Exit status: 0 the run finished (goal met, given up or out of turns); 3 an infrastructure
error (the daemon, the salon's sign-in or the model failed), with the error in <out.json>.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import anthropic
import httpx

sys.path.insert(0, "/home/user/arvin-social-harness/scripts")
from poppy_agent import WAIT, Agent, b64  # noqa: E402

import hashlib  # noqa: E402

MODEL = "claude-haiku-5-5"
MAX_TURNS = 40
MAX_WAITS = 4
TODAY = "Wednesday 2026-11-18, 10:00 in the salon's time zone (America/Los_Angeles, -08:00)"


class Infrastructure(Exception):
    """The daemon, the salon's issuer or the model failed: the run does not count."""


class Guest:
    """One guest's personal agent on the wire: its conversations and its sign-in."""

    def __init__(self, base: str, phone: str | None):
        self.base, self.phone = base, phone
        self.agent = Agent(None)
        poppy = self.get(f"{base}/.well-known/poppy.json")
        self.endpoint = poppy["agent"]["protocols"][0]["endpoint"]
        self.issuer = self.get(f"{base}/.well-known/oauth-protected-resource")[
            "authorization_servers"
        ][0]
        skill = self.get(poppy["tasks"]["endpoint"])["skill_index"]["skills"][0]
        self.norms = self.agent.http.get(skill["url"]).text
        self.conversation: str | None = None
        self.cursor = ""
        self.log: list[dict[str, Any]] = []

    def get(self, url: str) -> Any:
        try:
            answer = self.agent.http.get(url)
            answer.raise_for_status()
            return answer.json()
        except (httpx.HTTPError, ValueError) as e:
            raise Infrastructure(f"GET {url}: {e!r}") from e

    def sign_in(self, scope: str) -> bool:
        """The guest signs in for `scope` with the phone number the event gives. False when the
        guest has none on file at the salon, so the sign-in cannot finish."""
        if self.phone is None:
            return False
        agent, base, issuer = self.agent, self.base, self.issuer
        try:
            path = urlsplit(self.endpoint).path
            resource = agent.http.get(f"{base}/.well-known/oauth-protected-resource{path}").json()
            metadata = agent.http.get(f"{issuer}/.well-known/oauth-authorization-server").json()
            verifier = secrets.token_urlsafe(32)
            query = {
                "response_type": "code",
                "client_id": agent.client_id,
                "redirect_uri": agent.redirect_uri,
                "scope": scope,
                "state": secrets.token_urlsafe(8),
                "code_challenge": b64(hashlib.sha256(verifier.encode()).digest()),
                "code_challenge_method": "S256",
                "prompt": "consent",
            }
            page = agent.http.get(f"{metadata['authorization_endpoint']}?{urlencode(query)}")
            request_id = page.text.split("name=request_id value='")[1].split("'")[0]
            agent.http.post(
                f"{issuer}/oauth/authorize/phone",
                data={"request_id": request_id, "phone": self.phone},
            )
            world = agent.http.get(f"{base}/healthz").json()["default_world"]
            texts = agent.http.get(f"{base}/dev/worlds/{world}/outbox").json()
            digits = "".join(c for c in self.phone if c.isdigit())
            codes = [
                re.search(r"\b(\d{6})\b", m["body"]).group(1)
                for m in texts
                if "".join(c for c in m["to"] if c.isdigit()) == digits
                and m["kind"] == "verification_code"
            ]
            if not codes:
                return False
            agent.http.post(
                f"{issuer}/oauth/authorize/code",
                data={"request_id": request_id, "code": codes[-1]},
            )
            back = agent.http.post(
                f"{issuer}/oauth/authorize/consent",
                data={"request_id": request_id, "decision": "approve"},
            )
            returned = parse_qs(urlsplit(back.headers["location"]).query)
            issued = agent.http.post(
                metadata["token_endpoint"],
                data={
                    "grant_type": "authorization_code",
                    "code": returned["code"][0],
                    "redirect_uri": agent.redirect_uri,
                    "code_verifier": verifier,
                    "resource": resource["resource"],
                    **agent.assertion(issuer),
                },
            ).json()
            agent.token = issued["access_token"]
            return True
        except (httpx.HTTPError, KeyError, IndexError, ValueError) as e:
            raise Infrastructure(f"sign-in: {e!r}") from e

    def send(self, act: dict[str, Any], new_conversation: bool) -> dict[str, Any]:
        """Sends one act and waits for the salon's answer to it."""
        body = {"id": secrets.token_urlsafe(8), "message": {"author": {"type": "agent"}, "data": act}}
        starting = new_conversation or self.conversation is None
        url = self.endpoint if starting else f"{self.endpoint}/{self.conversation}/messages"
        try:
            posted = self.agent.poppy("POST", url, self.issuer, body)
        except httpx.HTTPError as e:
            raise Infrastructure(f"POST {url}: {e!r}") from e
        self.log.append({"at": time.time(), "sent": act, "status": posted.status_code})
        if posted.status_code == 400:
            return {"refused": posted.json()}
        if posted.status_code in (404, 409, 401):
            return {"error": posted.json() if posted.content else posted.status_code}
        if posted.status_code >= 300:
            raise Infrastructure(f"POST {url}: {posted.status_code} {posted.text[:300]}")
        if starting:
            self.conversation = posted.json()["conversation_id"]
            self.cursor = ""
        return self.wait()

    def wait(self) -> dict[str, Any]:
        """Reads the conversation until the salon answers the newest act, signing in if asked."""
        events_url = f"{self.endpoint}/{self.conversation}/events"
        mine_seen = self.cursor == ""
        for _ in range(MAX_WAITS):
            query = urlencode({"wait": WAIT, **({"cursor": self.cursor} if self.cursor else {})})
            try:
                answer = self.agent.poppy("GET", f"{events_url}?{query}", self.issuer)
            except httpx.HTTPError as e:
                raise Infrastructure(f"GET events: {e!r}") from e
            if answer.status_code == 401 and self.agent.token is None:
                return {"error": "the conversation needs the account signed in"}
            if answer.status_code >= 300:
                raise Infrastructure(f"GET events: {answer.status_code} {answer.text[:300]}")
            read = answer.json()
            self.cursor = read["cursor"]
            replies = []
            for event in read["events"]:
                if event["type"] == "authorization":
                    if not self.sign_in(event["scope"]):
                        return {
                            "sign_in_failed": "The salon asked the guest to sign in to their "
                            "account, and the guest has no account the salon recognises. The act "
                            "stays unanswered."
                        }
                elif event["type"] == "message":
                    if event["message"]["role"] == "company" and mine_seen:
                        replies.append(event["message"].get("data") or event["message"].get("text"))
                    elif event["message"]["role"] != "company":
                        mine_seen, replies = True, []
            if replies:
                self.log.append({"at": time.time(), "received": replies[-1]})
                return {"reply": replies[-1]}
        return {"no_reply": "The salon did not answer this act."}


SYSTEM = """You are the personal agent of a guest of Juniper Lane Salon. You act for the guest \
with the salon's front-desk agent, and the guest is not present: decide for them from what they \
told you, and never ask them anything.

It is {today}.

## What the guest wants

{goal}

## What the guest knows and told you

{facts}

## How to talk with the salon

The salon's agent takes only acts of the salon's norms, one act per message; free text is \
refused. Use the send_act tool for each act. Its result is the salon's reply act, or why the \
act was refused, in which case correct it and send it again if that makes sense. Choose only \
among what the norms offer; when the norms have no way to do part of what the guest wants, \
leave that part. Never invent facts the guest did not give you (appointment numbers, names, \
dates). A conversation has one run of a norm in progress at a time: finish or end a run before \
starting another, or set new_conversation to start a separate one.

When the guest's goal is met, or cannot be met, call finish. Do not keep going after that.

## The salon's norms, as the server publishes them

{norms}
"""

TOOLS = [
    {
        "name": "send_act",
        "description": "Send one act to the salon and wait for its reply.",
        "input_schema": {
            "type": "object",
            "properties": {
                "performative": {"type": "string"},
                "norm": {"type": "string"},
                "fields": {"type": "object"},
                "new_conversation": {
                    "type": "boolean",
                    "description": "Start a new conversation with this act.",
                },
            },
            "required": ["performative", "norm"],
        },
    },
    {
        "name": "finish",
        "description": "End the run.",
        "input_schema": {
            "type": "object",
            "properties": {
                "outcome": {"type": "string", "enum": ["goal_met", "gave_up"]},
                "note": {"type": "string"},
            },
            "required": ["outcome"],
        },
    },
]


def run(base: str, event: dict[str, Any]) -> dict[str, Any]:
    guest = Guest(base, event.get("phone"))
    client = anthropic.Anthropic(api_key=Path("/home/user/e0/.anthropic_key").read_text().strip(), max_retries=4)
    system = SYSTEM.format(today=TODAY, goal=event["goal"], facts=event["facts"], norms=guest.norms)
    messages: list[dict[str, Any]] = [{"role": "user", "content": "Begin."}]
    outcome, note, usage = "out_of_turns", "", {"input": 0, "output": 0}
    for _ in range(MAX_TURNS):
        try:
            answer = client.messages.create(
                model=MODEL,
                max_tokens=2000,
                system=[{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
                tools=TOOLS,
                messages=messages,
                output_config={"effort": "low"},
            )
        except anthropic.APIError as e:
            raise Infrastructure(f"model: {e!r}") from e
        usage["input"] += answer.usage.input_tokens + (answer.usage.cache_read_input_tokens or 0)
        usage["output"] += answer.usage.output_tokens
        messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in answer.content]})
        calls = [b for b in answer.content if b.type == "tool_use"]
        if not calls:
            if answer.stop_reason == "end_turn":
                messages.append({"role": "user", "content": "Use send_act or finish."})
                continue
            break
        results, done = [], False
        for call in calls:
            if call.name == "finish":
                outcome, note, done = call.input.get("outcome", "gave_up"), call.input.get("note", ""), True
                result: Any = {"ok": True}
            else:
                act = {"performative": call.input.get("performative"), "norm": call.input.get("norm"),
                       **({"fields": call.input["fields"]} if call.input.get("fields") else {})}
                result = guest.send(act, bool(call.input.get("new_conversation")))
            results.append({"type": "tool_result", "tool_use_id": call.id, "content": json.dumps(result)})
        messages.append({"role": "user", "content": results})
        if done:
            break
    return {
        "event": event["id"],
        "client_issuer": guest.agent.client_id,
        "client_subject": guest.agent.user_id,
        "outcome": outcome,
        "note": note,
        "usage": usage,
        "log": guest.log,
    }


def main() -> int:
    base, event_file, out = sys.argv[1:4]
    event = json.loads(Path(event_file).read_text())
    try:
        result = run(base.rstrip("/"), event)
        status = 0
    except Infrastructure as e:
        result, status = {"event": event["id"], "outcome": "infrastructure_error", "error": str(e)}, 3
    Path(out).write_text(json.dumps(result, indent=1))
    return status


if __name__ == "__main__":
    sys.exit(main())
