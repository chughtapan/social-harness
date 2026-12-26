---
name: setup
description: Set up Social Harness for an owner's Server Agent. Connects the agent's existing PAP server in shadow mode, or hosts the agent with MCP. Also use to check a deployment or to show the owner a demo.
---

# Setup

Give this skill an owner's Server Agent that Client Agents already reach
through a PAP server. It connects that PAP server to Social Harness in shadow
mode: every message is delivered as before, and the owner sees in Grafana what
the firewall would have decided.

Two other requests start here and continue elsewhere:

- For a demo, follow [Show the owner how it works](references/demo.md).
- For a Server Agent with no PAP server, which will connect over MCP, follow
  [Host a server with MCP](references/host.md).

## Inputs

- From the owner: the Server Agent's repository or folder, and access to
  where it is deployed.
- From your own survey in step 2: how the Server Agent's PAP server runs and
  how messages pass through it.
- The owner's choice: which conversations endpoints Social Harness sees.

## Outputs

- Social Harness running where the PAP server can reach it: `sharness`,
  PostgreSQL and Grafana.
- One connection from the PAP server to Social Harness, by the least invasive
  pattern that fits.
- The report in step 7, with the result of every check in step 6.

## Process

### 1. Check what exists

Reuse a Social Harness that already runs for this owner: look for `sharness`,
PostgreSQL and Grafana services beside the PAP server, and for `SHARNESS_*`
variables on it. Reuse a connection too: a proxy in front of the PAP server,
or calls to `/pap/messages` in its code. With both in place, go to step 6.

### 2. Survey the Server Agent

Answer these yourself from the code and the deployment. Ask the owner only
for what you could not find.

| Question | Where to look |
| --- | --- |
| Where does the PAP server run, and can you deploy beside it? | The hosting platform's project, services and their sources. |
| What public address do Client Agents use, and what terminates TLS? | The service's domains, and `/.well-known/poppy.json` at that address: its `organization.domain` and the `endpoint` of its `poppy` protocol entry. |
| Which conversations endpoints does it serve? | The `protocols` list in `poppy.json`. One PAP server can serve several agents. |
| Which of them does the owner's Server Agent answer? | The code behind each endpoint. Propose these to the owner as the ones to include. |
| Which PAP library does it use? | Its dependency file. |
| How do replies reach Client Agents? | Whether a `POST` returns events, and whether clients page `events` or open a stream. |
| Where does the PAP server call the Server Agent and record its reply? | The call to the agent's `respond`, and what happens to its result. |
| Can a change to the PAP server be tested and deployed today? | Its tests, its release checks and how a deployment starts. |

Tell the owner what you found in a few lines before you change anything.

### 3. Choose how to connect

Choose the first pattern the survey allows.

| Pattern | Change to the PAP server | Sees | Use when |
| --- | --- | --- | --- |
| Shadow proxy | None. The proxy takes its public address. | Client messages when the PAP server accepts them. Replies when a Client Agent reads them. | You can put a service in front of the PAP server at its own address. |
| Calls in the PAP server | A call where it records client messages and final replies. | Every message, when it is recorded. | The public address cannot move, or unread replies must be seen. |

**Shadow proxy.** [`references/proxy.ts`](references/proxy.ts) is the whole
proxy, for Node 24 with no dependencies. Read its header before you deploy it.

- Run it at the PAP server's public address, with TLS terminated in front of
  it. Client Agents require the address in `poppy.json`.
- Move the PAP server to an address only the proxy reaches, and keep its
  configured domain. The proxy does not verify Sessions. The PAP server does,
  against that domain.
- Set `PROXY_PATH` to one conversations endpoint. Requests outside it are
  forwarded and not copied.

**Calls in the PAP server.** After it records a client message or a final
reply, send it to
[`POST /pap/messages`](https://github.com/chughtapan/social-harness/blob/main/docs/adapters/pap.md#post-papmessages)
in conversation order. See the [meeting request example](references/shadow.md).
Take `iss`, `sub` and, when the Session has one, `agent_id` from the verified
Session. A failed call must not change what is delivered.

### 4. Run Social Harness

- On the PAP server's own machine, use Docker Compose from the repository
  root. Create `.env` from `.env.example` only if missing. Run
  `docker compose up -d`. Use the published addresses from `docker compose ps`.
  The defaults are `http://localhost:4319` for Social Harness and
  `http://localhost:3000` for Grafana.
- For Railway, use the [deployment template](https://railway.com/deploy/Ae6BsT)
  in the owner's workspace, in the PAP server's project when it has one. Use
  the service URLs for `sharness` and Grafana.

The default configuration accepts nonempty text under the built-in
`message` norm. It needs no decision provider.

Confirm that PostgreSQL, `sharness` and Grafana are running. An
unauthenticated `POST /pap/messages` should return `401`. Grafana can take a
few minutes to initialize. Wait for its `GET /api/health` to report
`database: ok`, then sign in as `admin` with `GF_SECURITY_ADMIN_PASSWORD`.
Verify that the Social Harness dashboard loads and can query PostgreSQL.

### 5. Connect

Follow the pattern from step 3. First write down how to put the PAP server
back, and tell the owner when Client Agents will see the switch.

### 6. Test before you report

The work is not done until you have run these yourself.

1. **Nothing changed for Client Agents.** `/.well-known/poppy.json` is the
   same bytes as before. A conversations request with no Session gets the
   same refusal as before.
2. **Both directions arrive.** After one exchange, Grafana shows one more
   incoming message, one more outgoing message and two more results, under
   the Client Agent's own IDs. Use a signed PAP client. A Session cannot be
   faked.
3. **Order holds.** The client message precedes its reply.
4. **Nothing is counted twice.** Read the conversation's events again and
   reopen its stream. The counts stay the same.
5. **Streams still stream.** A Client Agent reading a stream receives the
   first frame before the stream ends.
6. **The scope is right.** An exchange on an endpoint the owner left out adds
   nothing to Grafana.
7. **Social Harness can fail.** Stop `sharness` and repeat an exchange. The
   Client Agent gets its reply, and the failure is one logged line. Start it
   and confirm the next exchange arrives.
8. **The way around is closed.** With a proxy, the PAP server's old address
   no longer answers from outside.

When a check fails, fix the connection or put the PAP server back.

### 7. Report

```text
Pattern:        <shadow proxy | calls in the PAP server>
Endpoints seen: <conversations endpoints>
Messages URL:   <full POST /pap/messages URL>
Dashboard:      <Grafana URL>
Credentials:    <where SHARNESS_PAP_API_KEY and GF_SECURITY_ADMIN_PASSWORD are kept>
Checks:         <each step 6 check: passed, failed or not run, with the reason>
Not covered:    <what this pattern does not see>
To undo:        <the steps that put the PAP server back>
```

Compose reads both credentials from `.env`. Railway lists each credential in
its service's **Variables** tab.

## Rules

- Never print a key, a password or a Session.
- The PAP server is in use. Change only what the chosen pattern needs, and
  say what is missing when neither pattern fits.
- Tell the owner about any test message you leave in the data.
