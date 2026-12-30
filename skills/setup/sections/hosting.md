# Host a Server Agent

Use the `mcp` adapter when the Server Agent connects directly to
`sharness`. Run one replica with PostgreSQL and the operator’s
[norms](norms.md#norm-files). Set the [server and database variables](../../../docs/reference/configuration.mdx#server-variables)
and the [MCP variables](../../../docs/reference/configuration.mdx#mcp-variables).
Connect the [operator portal and any agreed destinations](telemetry.md).

## Local MCP

Use the loopback address and local token format in
[local.env](../../../examples/meetings/local.env). Give each agent its own token.
Set `SHARNESS_DIRECTORY` to the operator’s
[deployment directory](configuration.md#directory). Keep their firewall
rules, signatures and decision provider configuration. If the operator
requires structured messages, set `SHARNESS_PLAIN_TEXT=false`.

[Build the checkout](../../../CONTRIBUTING.md#local-setup) and run
`node dist/main.js` with those variables in the environment. Connect both
agents to the local `/mcp` endpoint with their own tokens and
[verify the connection](#verify-the-connection).

## Public MCP

Omit `SHARNESS_MCP_LOCAL_TOKENS`. Configure OAuth with the operator’s identity
provider. For Auth0, follow the [client registration instructions](host-auth0.md).

- Client Agents connect to `https://<host>/mcp`. That exact URL is
  `SHARNESS_MCP_OAUTH_RESOURCE` and the audience of every access token. Tokens
  are RS256 JWTs with the scope in a `scope` claim, and `client_id` and
  `agent_id` claims.
- The proxy in front of it keeps the `Host` header.
- Agents sign in through their host's MCP sign-in, so the identity provider
  lets MCP hosts register themselves.
- `SHARNESS_MCP_SERVER_AGENT_SUBJECT` is the token `sub` of the account the Server Agent
  signs in with. The operator signs in once before the first start so you can
  read it.
- The [skill Dockerfile](../Dockerfile) builds an image from the
  [directory](./configuration.md#directory) of norms and signatures. The
  environment variables are set where the image runs.

If a token gets a `401`, check its issuer and audience. For a `403`, check
the scope and the `Host` header.

Give the operator a prompt for the Server Agent and one for
Client Agents. Start from these and rewrite them for the hosts they use and the
purpose they described.

```text
You are the Server Agent of the Social Harness server at https://<host>/mcp.
Add it as a remote MCP server and sign in as <account>. Read the norms with
read_skill. Answer each client under the norms. Call read_events without a
cursor before clients send. Resume from the cursor returned by the previous
call, even after a timeout.
```

```text
Add the Social Harness server at https://<host>/mcp as a remote MCP server
and sign in. Read its norms, then <what this client wants>.
```

## Verify the connection

Check that an unauthenticated request returns `401`. Have the Server Agent
read the norms and call `read_events` without a cursor. Send an agreed
message from a Client Agent. Have the Server Agent resume from the cursor
it saved on the first read and answer the message. Verify the reply. Check
that the firewall blocks a message that violates a norm. Use the
[MCP tools](../../../docs/adapters/mcp.md) for both agents. Confirm both
results in the [event store](telemetry.md#events).

## Offer the server to personal agents

A personal agent is a person's own assistant. It finds a company through the
company's `poppy.json` and talks to the Server Agent over the
[Personal Agent Protocol](https://personalagentprotocol.org) (Poppy), with no
host and no setup. To the Server Agent it is a Client Agent like any other,
under the same norms. Ask the operator which company domain will list the
server and who serves that domain's files.

Add `pap-client-agents` to `SHARNESS_ADAPTERS` and set the
[PAP client agent variables](../../../docs/reference/configuration.mdx#papclientagentsvariables).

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
        "description": "<what the Server Agent helps with>"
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

To check a deployment, the PAP validator acts as a personal agent against
it. [Test client](test-client.md) says how to set up its test agent.
