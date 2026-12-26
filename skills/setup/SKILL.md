---
name: setup
description: Connect an owner's existing PAP server to Social Harness, in shadow mode first, and show the owner agent activity in Grafana. Surveys the server, picks the least invasive way to connect it, runs Social Harness, and tests the result before reporting. Also use to check an existing deployment, host a server with MCP, or try the meeting demo.
---

# Set up Social Harness

The owner's PAP server sends each client message and server reply to Social
Harness with [`POST /pap/messages`](https://github.com/chughtapan/social-harness/blob/main/docs/adapters/pap.md#post-papmessages).
Social Harness checks each message and returns a firewall result. The owner
sees agent activity and results in Grafana.

In **shadow mode** the server delivers messages without waiting for or
applying the result. A `blocked` result shows what the firewall would have
stopped, and neither agent receives feedback. Start there.

If the owner wants to host a server with MCP or try the meeting demo, follow
[Host a server with MCP](references/host.md) instead.

Work through the steps in order. The owner's server is in use, so change as
little of it as the chosen pattern needs, and finish Step 6 before you say
the work is done.

## Step 1: Check what exists

Look for a Social Harness that already runs for this owner: `sharness`,
PostgreSQL and Grafana services beside the server, or `SHARNESS_*` variables
on it. Reuse it. Look for a connection already made: a proxy in front of the
server, or calls to `/pap/messages` in its code. If both exist, go to Step 6.

## Step 2: Survey the server

Find these out yourself from the server's code, its deployment configuration,
its variables, its domains and its logs. Ask the owner only for what you could
not find, and for the choices marked as theirs.

| Question | Where to look |
| --- | --- |
| Where does the server run, and can you deploy beside it? | The hosting platform's project, services and their sources. |
| What public address do clients use, and what terminates TLS? | The service's domains, and `/.well-known/poppy.json` at that address: its `organization.domain` and the `endpoint` of its `poppy` protocol entry. |
| Which conversations endpoints does it serve? | The `protocols` list in `poppy.json`. A server can serve several. |
| Which PAP library does it use? | Its dependency file. The Python and TypeScript SDKs both register the Server Agent as an agent with one `respond` function. |
| How do replies reach clients? | Whether a `POST` returns events, and whether clients page `events` or open a stream. |
| Where is the Server Agent's reply produced and recorded? | The call to the agent's `respond`, and what the server does with its result. |
| Can a change to the server be tested and deployed today? | Its tests, its release checks and how a deployment starts. |
| Which endpoints should Social Harness see? | **The owner's choice.** Propose the ones the owner's own agent answers. |

Tell the owner what you found in a few lines before you change anything.

## Step 3: Choose how to connect

Choose the first pattern the survey allows.

| Pattern | Change to the server | Sees | Use when |
| --- | --- | --- | --- |
| [Shadow proxy](#shadow-proxy) | None. The proxy takes the server's public address. | Client messages when the server accepts them. Replies when a client reads them. | You can put a service in front of the server at its own address. |
| [Calls in the server](#calls-in-the-server) | A call where it records client messages and final replies. | Every message, when it is recorded. | The public address cannot move, or unread replies must be seen. |

### Shadow proxy

[`references/proxy.ts`](references/proxy.ts) is the whole proxy: one file for
Node 24 with no dependencies. Its header lists the five variables it reads
and what it does not do. Read the file before you deploy it.

- Run it at the server's public address, with TLS terminated in front of it.
  PAP clients require the address in `poppy.json`, so the proxy cannot live
  at a new one.
- Move the server to an address that only the proxy reaches, and keep the
  server's configured domain unchanged. The proxy does not verify Sessions.
  The server does, against that domain.
- Set `PROXY_PATH` to one conversations endpoint. Requests outside it are
  forwarded and not copied.

### Calls in the server

Find where the server records client messages and final replies, and send
each to `POST /pap/messages` in conversation order, after it is recorded. See
the [meeting request example](references/shadow.md). Take `iss`, `sub` and,
when the Session has one, `agent_id` from the Session the server verified. A
failed call must not change what the server delivers.

## Step 4: Run Social Harness

Choose an address the server or the proxy can reach.

- On the server's own machine, use Docker Compose from the repository root.
  Create `.env` from `.env.example` only if missing. Run
  `docker compose up -d`. Use the published addresses from `docker compose ps`.
  The defaults are `http://localhost:4319` for Social Harness and
  `http://localhost:3000` for Grafana.
- For Railway, use the [deployment template](https://railway.com/deploy/Ae6BsT)
  in the owner's workspace, in the server's project when it has one. Use the
  service URLs for `sharness` and Grafana.

The default configuration accepts nonempty text under the built-in
`message` norm. It needs no decision provider.

Confirm that PostgreSQL, `sharness` and Grafana are running. An
unauthenticated `POST /pap/messages` should return `401`. Grafana can take a
few minutes to initialize. Wait for its `GET /api/health` to report
`database: ok`, then sign in as `admin` with `GF_SECURITY_ADMIN_PASSWORD`.
Verify that the Social Harness dashboard loads and can query PostgreSQL.

## Step 5: Connect

Follow the pattern from Step 3. Before you move the public address or deploy
a change, write down how to put it back, and tell the owner when clients will
see the switch.

## Step 6: Test before you report

Run each check yourself and note its result. A check you could not run is
reported as not run, with the reason.

1. **Nothing changed for clients.** `/.well-known/poppy.json` is the same
   bytes as before the change. A conversations request with no Session gets
   the same refusal as before.
2. **Both directions arrive.** After one real exchange, Grafana shows one more
   incoming message, one more outgoing message and two more results, under
   the client's own IDs. Use the owner's agent or another signed PAP client.
   You cannot fake a Session.
3. **Order holds.** In that conversation the client message precedes its
   reply.
4. **Nothing is counted twice.** Read the conversation's events again and
   reopen its stream. The counts stay the same.
5. **Streams still stream.** A client reading a stream receives the first
   frame before the stream ends.
6. **The scope is right.** An exchange on an endpoint the owner left out adds
   nothing to Grafana.
7. **Social Harness can fail.** Stop `sharness`, or give the connection a wrong
   key, and repeat an exchange. The client gets its reply, and the failure is
   one logged line. Restore it and confirm the next exchange arrives.
8. **The way around is closed.** With a proxy, the server's old address no
   longer answers from outside.

When a check fails, fix the connection or put the server back. Do not report
a partial connection as done.

## Step 7: Report

Give the owner:

```text
Pattern:        <shadow proxy | calls in the server>
Endpoints seen: <conversations endpoints>
Messages URL:   <full POST /pap/messages URL>
Dashboard:      <Grafana URL>
Credentials:    <where SHARNESS_PAP_API_KEY and GF_SECURITY_ADMIN_PASSWORD are kept>
Checks:         <each Step 6 check: passed, failed or not run, with the reason>
Not covered:    <what this pattern does not see or do>
To undo:        <the steps that put the server back>
```

Compose reads both credentials from `.env`. Railway lists each credential in
its service's **Variables** tab.

## Rules

- Never print a key, a password or a Session. Pass credentials by reference
  or from the environment.
- Change the server only as the chosen pattern needs. When a pattern does not
  fit, say what is missing; do not invent a third one in the owner's server.
- Send test messages only through a real client, and tell the owner about any
  you leave in the data.
