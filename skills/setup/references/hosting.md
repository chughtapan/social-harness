# Host a server with MCP

A Social Harness server connects one **server agent** to many **client**
agents. Each client talks only to the server agent. The server has
**norms**: which messages each side may send, in what order, and what each
may contain. It refuses a message that breaks them, from either side.

Read `skills/setup/references/configuration.md` for the environment variables, and
`skills/setup/references/norms.md` for the norm language.

## Show the owner how it works

Run a server on the owner's machine and walk them through it. Explain each
step as you do it, and let the owner choose what to try.

1. **Choose what to try.** Read `skills/setup/references/norms.md` for how norms work, show
   the owner the examples in `examples/meetings/`, and decide with them what
   to try.
2. **Start a server.** `examples/meetings/local.env` lists the environment
   variables that run one on loopback: fill in a bearer token for the server
   agent and one for a client. It reads norms from the `norms` folder of the
   working directory, so copy it and the norms you chose to a scratch folder
   and run `node --env-file=local.env` on `sharness` from there. The server needs a PostgreSQL
   database. A field's `:description` is a rule in prose, judged by Jev,
   which needs the owner's API key. Without a key, remove the
   `SHARNESS_DECISION_PROVIDER_*` lines and the `:description` of each
   string, list and record field, and tell the owner which rules that drops.
3. **Be the server agent.** Connect yourself to `/mcp` with the server
   agent's token. Call `read_events` without a cursor before the client
   sends its first message. Include the previous read’s cursor in each
   subsequent call, even after a timeout.
   If your session cannot load a new MCP server,
   `npx @modelcontextprotocol/inspector --cli` calls its tools from a shell.
4. **Hand the owner the client.** Give them a prompt for a separate agent
   session, so they try it themselves. Keep it to the server's URL, the
   client's token and a task to ask for.

## Host a server for the owner

Work out with the owner what the server is for: who the clients are, what
they may ask of the server agent, and what the server agent may commit to.
Write the norms from that. Use the identity provider, cloud account and
database the owner already has. Platform-specific notes are in `references/`.

What the server needs from where it runs:

- Clients reach it at `https://<host>/mcp`. That exact URL is
  `SHARNESS_MCP_OAUTH_RESOURCE` and the audience of every access token. Tokens
  are RS256 JWTs with the scope in a `scope` claim, and `client_id` and
  `agent_id` claims.
- The proxy in front of it keeps the `Host` header.
- It runs as one replica.
- Agents sign in through their host's MCP sign-in, so the identity provider
  lets MCP hosts register themselves.
- `SHARNESS_MCP_SERVER_AGENT_SUBJECT` is the token `sub` of the account the server agent
  signs in with. The owner signs in once before the first start so you can
  read it.
- The [skill Dockerfile](../Dockerfile) builds an image from the
  [directory](./configuration.md#directory) of norms and signatures. The
  environment variables are set where the image runs.

When it works, a request without a token gets `401` and the server agent
can call `read_events`. A `401` with a token means its issuer
or audience differs from the `SHARNESS_MCP_OAUTH_*` variables. A `403` means the scope is missing or
the `Host` header is not the resource's host.

Finish by giving the owner a prompt for the server agent and one for
clients. Start from these and rewrite them for the hosts they use and the
purpose they described.

```text
You are the server agent of the Social Harness server at https://<host>/mcp.
Add it as a remote MCP server and sign in as <account>. Read the norms with
read_skill. Answer each client under the norms. Call read_events without a
cursor before clients send. Include the previous read’s cursor in each
later call, even after a timeout.
```

```text
Add the Social Harness server at https://<host>/mcp as a remote MCP server
and sign in. Read its norms, then <what this client wants>.
```

## Offer the server to personal agents

A personal agent is a person's own assistant. It finds a company through the
company's `poppy.json` and talks to the server agent over the
[Personal Agent Protocol](https://personalagentprotocol.org) (Poppy), with no
host and no setup. To the server agent it is a client like any other, under
the same norms. Ask the owner which company domain will list the server, and
who serves that domain's files.

Add `pap-client-agents` to `SHARNESS_ADAPTERS` and set its variables
(`skills/setup/references/configuration.md`):

```text
SHARNESS_ADAPTERS=mcp,pap-client-agents
SHARNESS_PAP_CLIENT_AGENTS_URL=https://<host>/poppy
SHARNESS_PAP_CLIENT_AGENTS_IDENTIFIER=https://<domain>
```

The URL is where the endpoint is served. The identifier is the company's OAuth
issuer if it has one, and `https://<domain>` otherwise.

The company's `https://<domain>/.well-known/poppy.json` lists the endpoint:

```json
{
  "protocol_version": "1.0",
  "organization": { "name": "<company>", "domain": "<domain>" },
  "tasks": { "endpoint": "https://<host>/poppy/tasks" },
  "agent": {
    "protocols": [
      {
        "type": "poppy",
        "endpoint": "https://<host>/poppy/conversations",
        "description": "<what the server agent helps with>"
      }
    ]
  }
}
```

`https://<host>/poppy/tasks` lists the norms as a skill that
personal agents read, and the `description` ends: "Read the skill the tasks
endpoint lists before the first message."

The proxy sends every request under `/poppy` to `sharness`, with its path and
`Host` header unchanged.

To check a deployment, Poppy's company validator (`kit/company/validate` in
the Personal Agent Protocol repository) acts as a personal agent against it;
its README says how to set up its test agent. Against a server with a norms
directory, its first conversation check fails, because its test message is text, which
the norms refuse.
