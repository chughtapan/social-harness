---
name: setup-server
description: Sets up a Social Harness server and shows an owner how it works. Use when an owner asks to try Social Harness, see how norms work, or set up, deploy, change or debug their own Social Harness server.
---

# Set up a Social Harness server

A Social Harness server connects one **server agent** to many **client**
agents. Each client talks only to the server agent. The server publishes
**norms**: which messages each side may send, in what order, and what each
may contain. It refuses a message that breaks them, from either side.

Read `docs/spec.md` for the settings file and environment variables, and
`docs/norms.md` for the norm language.

## Show the owner how it works

Run a server on the owner's machine and walk them through it. Explain each
step as you do it, and let the owner choose what to try.

1. **Choose what to try.** Read `docs/norms.md` for how norms work, show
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
- `serverAgent.subject` is the token `sub` of the identity the server agent
  signs in with. The owner signs in once before the first start so you can
  read it.
- The `Dockerfile` beside this skill builds an image from a folder that
  holds `settings.json` and the norms.

When it works, a request without a token gets `401` and the server agent's
`status` returns `serverAgent.name`. A `401` with a token means its issuer
or audience differs from the settings. A `403` means the scope is missing or
the `Host` header is not the resource's host.

To let personal agents reach the server agent without a host, add the
`poppy` setting from `docs/spec.md` (its Poppy endpoint section). What must be
true:

- The company's `https://<domain>/.well-known/poppy.json` lists
  `{poppy.url}/conversations` as the `endpoint` of a `poppy` entry in
  `agent.protocols`. Ask the owner who serves that file. Its `description`
  says what the server agent helps with. With norms, it also says that each
  message is an act in `data`, and the file lists `{poppy.url}/tasks` as
  `tasks.endpoint`, where personal agents find the norms as a skill.
- `poppy.identifier` is the company's OAuth issuer, or `https://<domain>` when
  it has none.
- The proxy sends requests under `poppy.url`'s path to the daemon with their
  path and `Host` header unchanged.
- For the server agent to act on a user's account, `poppy.signIn` lists the
  scopes it can ask for. The company's issuer then issues personal agents
  RFC 9068 bearer access tokens, not DPoP-bound, for the resource
  `{poppy.url}/conversations`, with their `client_id`, as Poppy's guide for a conversation endpoint at another
  provider describes, and the proxy also sends the endpoint's
  `/.well-known/oauth-protected-resource` path to the daemon. Ask the owner
  which scopes the server agent needs, and what the server agent may do for
  a signed-in account.

The Poppy company kit's validator (`kit/company/validate` in the Personal
Agent Protocol repository) acts as a personal agent against the deployment.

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
