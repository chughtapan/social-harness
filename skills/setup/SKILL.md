---
name: setup
description: Set up Social Harness for an owner's Server Agent, new or already running. Surveys how Client Agents reach it, connects it by the least invasive pattern, and shows the activity in the owner's own telemetry. Also use to check a deployment or to show a demo.
---

# Setup

Give this skill an owner's Server Agent. It puts Social Harness between the
Server Agent and its Client Agents by the least invasive pattern that fits,
and shows the owner the activity where they already look.

For a demo, follow [Show the owner how it works](../references/demo.md).

## Inputs

- From the owner: the Server Agent's repository or folder, and access to
  where it is deployed.
- From your own survey in step 2: how Client Agents reach the Server Agent
  today, and what the owner uses for telemetry.
- The owner's choice: which conversations Social Harness sees.

## Outputs

- Social Harness running beside the Server Agent.
- One connection between them.
- The owner's telemetry showing the activity.
- The report in step 7, with the result of every check in step 6.

## Process

### 1. Check what exists

Reuse a Social Harness that already runs for this owner: look for a
`sharness` service and for `SHARNESS_*` variables on the owner's services.
Reuse a connection too: a proxy in front of the PAP server, calls to
`/pap/messages` in its code, or a Server Agent connected to `/mcp`. With both
in place, go to step 6.

### 2. Survey the Server Agent

Answer these yourself from the code and the deployment. Ask the owner only
for what you could not find.

| Question | Where to look |
| --- | --- |
| How do Client Agents reach the Server Agent today? | Its entry point and dependencies: a PAP server, or nothing yet. The rest of the table is for a PAP server. |
| Where does the PAP server run, and can you deploy beside it? | The hosting platform's project, services and their sources. |
| What public address do Client Agents use, and what terminates TLS? | The service's domains, and `/.well-known/poppy.json` at that address: its `organization.domain` and the `endpoint` of its `poppy` protocol entry. |
| Which conversations endpoints does it serve? | The `protocols` list in `poppy.json`. One PAP server can serve several agents. |
| Which of them does the owner's Server Agent answer? | The code behind each endpoint. Propose these to the owner as the ones to include. |
| Which PAP library does it use? | Its dependency file. |
| How do replies reach Client Agents? | Whether a `POST` returns events, and whether clients page `events` or open a stream. |
| Where does the PAP server call the Server Agent and record its reply? | The call to the agent's `respond`, and what happens to its result. |
| Can a change to the PAP server be tested and deployed today? | Its tests, its release checks and how a deployment starts. |
| What does the owner use for telemetry? | `OTEL_*` variables, a collector, dashboards and log drains in the deployment. |

Tell the owner what you found in a few lines before you change anything.

### 3. Choose how to connect

Choose the first pattern the survey allows.

| Pattern | Change to the Server Agent's side | Mode | Use when |
| --- | --- | --- | --- |
| Shadow proxy | None. The proxy takes the PAP server's public address. | Shadow. Sees a reply when a Client Agent reads it. | A service can sit in front of the PAP server at its own address. |
| Calls in the PAP server | A call where it records client messages and final replies. | Shadow. Sees every message when it is recorded. | The public address cannot move, or unread replies must be seen. |
| New Server Agent | It connects to Social Harness, which serves its Client Agents over MCP, PAP or both. | Enforcing. | Nothing serves the Server Agent yet. |

In shadow mode every message is delivered as before, and Social Harness
records what the firewall would have decided.

**Shadow proxy.** [`proxy.ts`](../references/proxy.ts) is the whole proxy,
for Node 24 with no dependencies. Read its header before you deploy it.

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
in conversation order. See the [meeting request example](../references/shadow.md).
Take `iss`, `sub` and, when the Session has one, `agent_id` from the verified
Session. A failed call must not change what is delivered.

**New Server Agent.** Follow [Host a Server Agent](../references/host.md)
for steps 4 and 5.

### 4. Run Social Harness

Follow [Run Social Harness](../references/deploy.md) on the platform the
owner already uses. The default configuration accepts nonempty text under the
built-in `message` norm and needs no decision provider.

Then follow [Show the owner what happened](../references/observe.md): send
traces to the owner's collector and chart the events in the owner's own
dashboards. Add the Grafana in that reference only when the owner has none.

### 5. Connect

Follow the pattern from step 3. First write down how to put the PAP server
back, and tell the owner when Client Agents will see the switch.

### 6. Test before you report

The work is done when these three things are true and you have seen each one
yourself.

**Messages still flow.** A Client Agent completes an exchange with the Server
Agent exactly as it did before.

- `/.well-known/poppy.json` is the same bytes as before, and a conversations
  request with no Session gets the same refusal.
- A Client Agent reading a stream receives the first frame before the stream
  ends.
- With `sharness` stopped, the Client Agent still gets its reply. Start it
  again afterwards.

**The activity arrives where the owner looks.** That exchange appears in the
owner's telemetry.

- One client message and one reply, in that order, under the Client Agent's
  own IDs.
- Reading the conversation again adds nothing.
- An exchange the owner left out of scope adds nothing.

**The owner understands what changed.** Walk the owner through one exchange
in their own telemetry. Say what now sits between their Server Agent and its
Client Agents, what it does not see, and how to remove it.

Use a signed PAP client for the exchanges. A Session cannot be faked. When a
check fails, fix the connection or put the Server Agent's side back.

### 7. Report

```text
Pattern:        <shadow proxy | calls in the PAP server | new Server Agent>
Seen:           <the conversations Social Harness sees>
Messages URL:   <full POST /pap/messages URL>
Activity:       <where the owner sees it>
Credentials:    <where each key and password is kept, never its value>
Checks:         <each of the three in step 6: seen, failed or not run, with the reason>
Not covered:    <what this pattern does not see>
To undo:        <the steps that put the PAP server back>
```

## Rules

- Never print a key, a password or a Session.
- The PAP server is in use. Change only what the chosen pattern needs, and
  say what is missing when neither pattern fits.
- Tell the owner about any test message you leave in the data.
