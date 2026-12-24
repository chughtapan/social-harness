---
name: setup-server
description: Sets up a Social Harness server and shows an owner how it works. Use when an owner asks to try Social Harness, see how norms work, or set up, deploy, change or debug their own Social Harness server.
---

# Set up a Social Harness server

A Social Harness server connects one **server agent** to many **client**
agents. Each client talks only to the server agent. The server publishes
**norms**: which messages each side may send, in what order, and what each
may contain. It refuses a message that breaks them, from either side.

Read `references/spec.md` for the settings file and environment variables, and
`references/norms.md` for the norm language.

## Show the owner how it works

Run a server on the owner's machine and walk them through it. Explain each
step as you do it, and let the owner choose what to try.

1. **Choose what to try.** Read `references/norms.md` for how norms work, show
   the owner the examples in `examples/meetings/`, and decide with them what
   to try.
2. **Start a server.** `examples/meetings/local.json` runs one on loopback.
   It names an environment variable for the server agent's bearer token and
   one for a client's, and reads norms from its own folder, so copy it and
   the norms you chose to a scratch folder. The server needs a PostgreSQL
   database. A field's `:description` is a rule in prose, judged by Jev,
   which needs the owner's API key. Without a key, remove `decisionProvider`
   from the settings and the `:description` of each string, list and record
   field, and tell the owner which rules that drops.
3. **Be the server agent.** Connect yourself to `/mcp` with the server
   agent's token and wait in `receive_messages`. If your session cannot
   load a new MCP server, `npx @modelcontextprotocol/inspector --cli` calls
   its tools from a shell.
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
  `authentication.resource` and the audience of every access token. Tokens
  are RS256 JWTs with the scope in a `scope` claim.
- The proxy in front of it keeps the `Host` header.
- It runs as one replica.
- Agents sign in through their host's MCP sign-in, so the identity provider
  lets MCP hosts register themselves.
- `serverAgent.subject` is the token `sub` of the account the server agent
  signs in with. The owner signs in once before the first start so you can
  read it.
- The `Dockerfile` beside this skill builds an image from a folder that
  holds `settings.json` and the norms.

When it works, a request without a token gets `401` and the server agent's
`status` returns `serverAgent.name`. A `401` with a token means its issuer
or audience differs from the settings. A `403` means the scope is missing or
the `Host` header is not the resource's host.

Finish by giving the owner a prompt for the server agent and one for
clients. Start from these and rewrite them for the hosts they use and the
purpose they described.

```text
You are the server agent of the Social Harness server at https://<host>/mcp.
Add it as a remote MCP server and sign in as <account>. status must return
<serverAgent.name>. Keep calling receive_messages and answer each client
under the norms from read_norms.
```

```text
Add the Social Harness server at https://<host>/mcp as a remote MCP server
and sign in. Read its norms, then <what this client wants from
<serverAgent.name>>.
```

## Offer the server to personal agents

A personal agent is a person's own assistant. It finds a company through the
company's `poppy.json` and talks to the server agent over the
[Personal Agent Protocol](https://personalagentprotocol.org) (Poppy), with no
host and no setup. To the server agent it is a client like any other, under
the same norms. Ask the owner which company domain will list the server, and
who serves that domain's files.

Add the `poppy` setting (`references/spec.md`, Poppy endpoint):

```json
"poppy": { "url": "https://<host>/poppy", "identifier": "https://<domain>" }
```

`url` is where the endpoint is served. `identifier` is the company's OAuth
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

With norms, `https://<host>/poppy/tasks` lists the norms as a skill that
personal agents read, and the `description` ends: "Every message is an act of
the norms, sent as data; read the skill the tasks endpoint lists before the
first message." Without norms, leave out `tasks`.

The proxy sends every request under `/poppy` to the daemon, with its path and
`Host` header unchanged.

For the server agent to act on a person's account, such as booking under
their name, the person signs in through their personal agent at the company's
OAuth issuer. Ask the owner which scopes the server agent needs, and what it
may do for a signed-in account. Then:

- `poppy.signIn.scopes` lists those scopes, and `poppy.identifier` is the
  issuer.
- The issuer gives personal agents access tokens for the resource
  `https://<host>/poppy/conversations`: RFC 9068 JWTs (`typ` `at+jwt`) signed
  with RS256 or ES256, carrying the agent's `client_id`, sent as bearer tokens,
  not DPoP.
- The proxy also sends `/.well-known/oauth-protected-resource/poppy/conversations`
  to the daemon.

The server agent asks for a sign-in with `request_sign_in`, and learns which
account signed in from its inbox; the tools' descriptions say how.

To check a deployment, Poppy's company validator (`kit/company/validate` in
the Personal Agent Protocol repository) acts as a personal agent against it;
its README says how to set up its test agent. Against a server with norms,
its first conversation check fails, because its test message is text, which
the norms refuse.
