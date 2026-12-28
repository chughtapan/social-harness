"""Send messages, read a conversation or list skills as the PAP validator's test agent."""

import asyncio
import json
import sys
from pathlib import Path

import httpx
import jwt
from personal_agent_protocol import (
    SESSION_SIGNERS,
    SIGNERS,
    ConversationClient,
    DelegatedSessionSigner,
    DiscoveryClient,
    InMemoryDelegatedKeys,
    JoseSigner,
    Message,
    PersonalAgentProtocolError,
    SessionClient,
    SessionHttpClient,
    TasksClient,
    build_pap_reactor,
)
from personal_agent_protocol.apis import conversation_endpoint
from personal_agent_protocol.models import Author
from reactor import PluginManifest

USAGE = """Usage: python test_client.py DOMAIN skills
       python test_client.py DOMAIN send MESSAGE [CONVERSATION]
       python test_client.py DOMAIN read CONVERSATION"""


class AgentKeys:
    def __init__(self, key):
        self.signer = JoseSigner(jwt.PyJWK.from_dict(key).key, key_id=key["kid"])

    def provide_contributions(self, contributions):
        delegated = DelegatedSessionSigner(InMemoryDelegatedKeys(), signer=self.signer)
        contributions.contribute(SIGNERS, self.signer, contribution_id="agent-key")
        contributions.contribute(SESSION_SIGNERS, delegated, contribution_id="delegated")


def message_of(text: str) -> Message:
    try:
        content = json.loads(text)
    except ValueError:
        content = None
    if (
        isinstance(content, dict)
        and len(content) == 1
        and (isinstance(content.get("text"), str) or isinstance(content.get("data"), dict))
    ):
        return Message(author=Author(type="agent"), **content)
    raise ValueError("Give the message as JSON with text or with data.")


def credentials(folder):
    try:
        config = json.loads((folder / "config.json").read_text())
        keys = AgentKeys(json.loads((folder / "private-key.jwk").read_text()))
        client_id = config["client_id"]
        users = config["user_ids"]
    except (OSError, ValueError, TypeError, KeyError, jwt.PyJWTError) as error:
        raise ValueError(
            f"Create the test agent in {folder} first, with the PAP validator's keygen."
        ) from error

    return keys, client_id, users


async def run(args, http, folder=Path(".poppy"), *, agent_id=None, **options):
    if len(args) <= 1 or args[1] not in ("skills", "send", "read"):
        raise ValueError(USAGE)
    domain, command, *rest = args
    if command == "send":
        message = message_of(rest[0] if rest else "")
    if command == "read" and not rest:
        raise ValueError(USAGE)
    keys, client_id, users = credentials(folder)
    reactor, _ = build_pap_reactor(
        http_client=http,
        plugins=[(PluginManifest(name="test-client", version="1"), keys)],
        **options,
    )
    discovery = DiscoveryClient(reactor=reactor, http_client=http)
    company = await discovery.discover(domain)
    if not isinstance(users, dict) or not isinstance(users.get(company.identifier), str):
        raise ValueError(
            f"Run the PAP validator against {domain} first to get the test agent's User ID."
        )
    session = await SessionClient(reactor=reactor, http_client=http).start(
        client_id=client_id,
        pairwise_user_id=users[company.identifier],
        issuer=company.identifier,
        tenant_id="test",
        agent_id=agent_id,
        company=company,
    )
    transport = SessionHttpClient(reactor=reactor, http_client=http)
    if command == "skills":
        listed = await TasksClient(transport=transport).get(company, session=session, fresh=True)
        lines = []
        for skill in listed.skills:
            text = await discovery.fetch_skill(skill)
            lines.extend([f"skill {skill.name}", text.decode(errors="replace")])
        return lines

    endpoint = conversation_endpoint(company.document)
    if endpoint is None:
        raise ValueError(f"{domain} names no conversations endpoint.")
    conversations = ConversationClient(transport=transport)
    if command == "read":
        conversation_id = rest[0]
    elif len(rest) == 1:
        started = await conversations.start(endpoint, message, session=session)
        conversation_id = started.conversation_id
    else:
        sent = await conversations.send(endpoint, rest[1], message, session=session)
        conversation_id = sent.conversation_id

    page = await conversations.read_until_done(endpoint, conversation_id, session=session)
    lines = [f"conversation {conversation_id}"]
    for event in page.events:
        if event.message is not None:
            lines.append(
                event.message.model_dump_json(include={"role", "text", "data"}, exclude_none=True)
            )
    return lines


async def main():
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(5, read=60)) as http:
            for line in await run(sys.argv[1:], http):
                print(line)
    except PersonalAgentProtocolError as error:
        if error.status_code:
            code = error.details.get("error", error.code)
            raise SystemExit(f"HTTP {error.status_code} {code}") from error
        raise SystemExit(str(error)) from error
    except (ValueError, httpx.HTTPError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    asyncio.run(main())
