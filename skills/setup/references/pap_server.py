"""Serve one Server Agent using the Python PAP SDK."""

import asyncio
import os

import httpx
import uvicorn
from personal_agent_protocol.company import (
    COMPANY_AGENTS,
    CompanyConfig,
    Reply,
    Turn,
    build_company,
    company_app,
)
from reactor import PluginManifest


class ServerAgent:
    async def respond(self, turn: Turn) -> list[Reply]:
        """Replace this method with a call to your agent."""
        return [Reply(text=f"The placeholder agent received: {turn.text or ''}")]


def pap_server(
    agent, http: httpx.AsyncClient, *, domain: str, name: str, description: str, **options
):
    class Plugin:
        def provide_contributions(self, contributions):
            contributions.contribute(COMPANY_AGENTS, agent, contribution_id="agent")

    config = CompanyConfig(
        domain=domain,
        name=name,
        agent_description=description,
        scopes=(),
        oauth=False,
        device=False,
        direct=False,
        operations=False,
        feedback=False,
    )
    return build_company(
        config,
        http_client=http,
        plugins=[(PluginManifest(name="server-agent", version="1"), Plugin())],
        **options,
    )


def setting(name: str) -> str:
    if not os.getenv(name):
        raise SystemExit(f"Set {name}.")
    return os.environ[name]


async def main():
    port = int(setting("PAP_PORT"))
    async with httpx.AsyncClient() as http:
        service = pap_server(
            ServerAgent(),
            http,
            domain=setting("PAP_DOMAIN"),
            name=setting("PAP_NAME"),
            description=setting("PAP_DESCRIPTION"),
        )
        config = uvicorn.Config(company_app(service), host="0.0.0.0", port=port, lifespan="off")
        await uvicorn.Server(config).serve()


if __name__ == "__main__":
    asyncio.run(main())
