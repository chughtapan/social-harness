---
name: setup
description: Set up Social Harness for an owner's Server Agent, new or already running, in shadow mode or with enforcement. Also use to test a deployment or to show a demo.
---

# Setup

Give this skill an owner's Server Agent. It connects the Server Agent to
Social Harness and shows the owner each exchange in their telemetry system.

The **Server Agent** is the owner's agent. **Client Agents** send it
messages, usually through a **PAP Server**: the service that speaks the
Personal Agent Protocol (PAP, `poppy` in its paths) and verifies the
**Session** that signs each request. `sharness` is the process that runs
Social Harness. It checks each message against the owner's **norms**, which
say what each agent may send. Its result is `allowed`, or `blocked` with
**feedback**: sentences that tell the sender what to change. An **exchange**
is one client message and its reply.

For a demo, follow [Show the owner how it works](sections/demo.md) instead.
To test a deployment that exists, do steps 1 and 5, and skip a comparison
you have no earlier result for. To change its mode, start from step 1,
which finds what is already there.

## Inputs

- The Server Agent's repository or folder.
- Access to where it is deployed.
- The owner's answers in step 2: the mode, and with enforcement the norms.

## Outputs

- `sharness` running beside the Server Agent, connected in one mode.
- Each exchange shown in the owner's telemetry system.
- The report in step 6.

## Process

### 1. Survey

Answer these from the code and the deployment. Ask the owner only for what
you could not find.

| Question | Where to look |
| --- | --- |
| What serves the Server Agent to Client Agents? | Its entry point and dependencies: a PAP Server, or nothing yet. |
| Does `sharness` already run for this owner? | A `sharness` service, `SHARNESS_*` variables, a proxy with `PROXY_MODE`. Reuse what exists and do only the steps that are missing. |
| What is the owner's telemetry system? | `OTEL_*` variables, a collector, dashboards and log drains. |
| Where does the PAP Server run, and can you deploy beside it? | The platform's services, or the machine's units and reverse proxy. |
| What holds its public address, and what else is served there? | Domains and routes. `/.well-known/poppy.json` there gives `organization.domain` and, under `agent.protocols`, the conversations endpoint. |
| Does it answer a tasks endpoint, and which skills does it list? | `tasks.endpoint` in `poppy.json`, and its response. |
| Is the PAP Server built on a PAP SDK, and can a change to it be tested and deployed? | Its dependencies, its tests and how a deployment starts. |
| How does the Server Agent get its instructions, and what does it do with a structured message? | The code that answers a message: the prompt it builds, the files it loads, and whether it reads a message's `data`. |

For a PAP Server, save the bytes of `/.well-known/poppy.json`, the status
and body of a `POST` with no Session to the conversations endpoint, and a
response from whatever else the public address serves. Steps 4 and 5
compare against them.

### 2. Choose a mode

| | Shadow mode | Client enforcement | Full enforcement |
| --- | --- | --- | --- |
| A client message | Delivered. `sharness` records the result. | Held until `sharness` allows it. A blocked one goes no further. | Held until `sharness` gives its result. The Server Agent gets no turn for a blocked one. |
| A reply | Delivered. `sharness` records the result once a Client Agent reads the reply. | As in shadow mode. | Held until `sharness` allows it. The Server Agent gets a blocked reply's feedback and answers once more. |
| The sender of a blocked client message | Is not told. | Receives HTTP 422 with `message_blocked`. | Reads the feedback as the reply. |
| Client Agents discover | What the PAP Server lists. | The norms as well. | The norms as well. |
| The Server Agent | Does not change. | Does not change. | Reads the norms, and receives and sends structured messages. |
| While `sharness` is down | Messages are delivered and not recorded. | A client message is refused with HTTP 503. | As in client enforcement. In place of a reply that cannot be checked, the Client Agent reads a fixed sentence. |
| You add | A proxy. | A proxy. | A proxy, and a hook in the PAP Server. |

Shadow mode changes nothing for either agent. The owner sees each exchange
and the result `sharness` gives each message.

The owner's norms describe structured messages. Text falls under the
built-in `message` norm, which allows any text. Until the owner has norms of
their own, the result is `allowed` for every text message and `blocked` for
every structured one. An owner with norms of their own can remove that norm
by setting `SHARNESS_PLAIN_TEXT` to `false`: every text message is then
blocked.

Client enforcement holds Client Agents to the norms and leaves the Server
Agent as it is. Use it for norms that say only what a client may send. When
they let a client send a structured message, the Server Agent must already
read one: the proxy forwards a client message as it is, so a structured one
reaches the Server Agent as the message's `data`. Keep the built-in
`message` norm: the Server Agent answers in text and may ask for more, and a
Client Agent that cannot send text cannot answer. A Client Agent built on a
PAP SDK learns that its message was blocked and not why, because a PAP
client keeps an error's description from its agent.

Full enforcement holds both agents to the norms. A norm in which the server
sends a structured message needs it.

Social Harness takes an agent's message with either text or data. Any other
client message is delivered unrecorded in shadow mode and refused with
enforcement: one a person wrote, one with both text and data, and one with
neither, such as a message with only `context`.

When nothing serves the Server Agent yet:

- **With enforcement**, `sharness` serves its Client Agents itself, over
  MCP, PAP or both, and holds both agents to the norms. Follow
  [Host a Server Agent](sections/host.md) in place of steps 3 to 5, then
  report.
- **In shadow mode**, or when the owner wants a PAP Server of their own,
  start one as [Start a PAP Server](sections/pap-server.md) says and save
  its responses as in step 1. Then continue as for a PAP Server that exists.

Tell the owner in a few lines what you found, the mode you propose, what
you will add, and what the tests do, from the top of step 5. Say that
`sharness` keeps each message it checks in its database. Propose shadow mode
unless they ask for enforcement. With enforcement, work out the norms with
them: who the clients are, what they may ask of the Server Agent, what it
may commit to, and whether either may still send text.
[Norm language](sections/norms.md) has the syntax. Wait for their answer.
When no mode fits, say what is missing and stop.

### 3. Run `sharness` and connect the telemetry system

Follow [Run Social Harness](sections/run-sharness.md), then
[Show events in the owner's telemetry system](sections/telemetry.md).

### 4. Connect

Before you connect, write the undo steps and run PAP's conversation tests as
[Test client](sections/test-client.md) says. Step 5 compares against their
results.

**Proxy.** Every mode puts a proxy in front of the PAP Server.
[Proxy](sections/proxy.md) says what it does in each mode and how to run
[`proxy.ts`](references/proxy.ts), the reference code. Adapt it to the
owner's setup: run it as it is, port it to their language, or build its
behaviour into the reverse proxy they already run. Whatever you build keeps
what that page says for its mode.
[A meeting request in shadow mode](sections/calls-example.md) shows the two
requests it sends `sharness` for one exchange. Set the mode in `PROXY_MODE`,
and run one proxy process.

1. Through the proxy's own address, with the public `Host` header, confirm
   `poppy.json` matches the saved bytes. With enforcement, when the PAP
   Server named no tasks endpoint, the proxy writes the document again with
   a `tasks` entry: compare the two as JSON.
2. Send the public address to the proxy, and keep the `Host` header. With a
   reverse proxy such as nginx in front, that is one upstream change. On a
   platform, move the domain from the PAP Server to the proxy. The proxy
   sends every other request on to the PAP Server as it is, so whatever
   else the address serves keeps working. It passes no WebSocket and holds
   each request body in memory: when the address serves a WebSocket or
   takes large uploads, send the proxy only `/.well-known/poppy.json`, the
   endpoints named in the `poppy.json` the proxy returns, with the paths
   under each, and, with enforcement, the paths under `/pap/skills/`.
3. Leave the PAP Server's configured domain as it is.
4. With enforcement, leave no way to the endpoints `poppy.json` names except
   through the proxy: a message that does not pass the proxy is not checked.

To undo: send the public address back to the PAP Server, then remove the
proxy.

**Hook.** Full enforcement also adds the hook to the PAP Server, as
[Hook](sections/hook.md) says: [`hook.ts`](references/hook.ts) for the
TypeScript PAP SDK, [`hook.py`](references/hook.py) for the Python one. It
is two wraps, around the service and around the agent. Without an SDK to
wrap, build the behaviour that page describes into the PAP Server.

Set the proxy to `full-enforcement` first, then deploy the hooked PAP
Server. In the other order Client Agents lose replies: the hook cannot check
the reply to a first message until the proxy is in that mode. Between the
two steps, a blocked client message reaches the Server Agent, and `sharness`
receives no reply to check. To leave no such interval, start the hooked PAP
Server beside the running one, then restart the proxy once with the new mode
and with `PROXY_UPSTREAM` set to the hooked one.

The Server Agent receives no turn for a blocked client message. The PAP
Server still records the message, with the feedback as its reply, so a
Server Agent that reads the PAP Server's stored conversation finds both
there.

To undo: deploy the PAP Server without the two wraps, then set the proxy to
another mode or remove it.

**The Server Agent's norms.** Under full enforcement the Server Agent's
replies are held to the norms, so it has to know them. They are the skill
`sharness` serves, without a key, at `/pap/skills/norms/SKILL.md`: the text
Client Agents read. Work from how the Server Agent is built, which you found
in step 1.

1. Give it the skill the way it already gets its instructions: in its
   prompt, or as a file or skill it loads. Read the text from `sharness`,
   not from a copy, so that the Server Agent knows the norms `sharness`
   enforces. Without the text it does not know what it may send, so it
   answers no turn before the text is read. When the PAP Server reads it
   only as it starts, restart the PAP Server after `sharness` restarts with
   new norms.
2. Tell it that it is the server: it sends the message types whose `sender`
   is `server` or `either`.
3. Show it each structured client message. The turn's `data` holds the
   fields, with `norm` and `type`.
4. Let it answer with a structured message: a reply with `data`. A text
   reply is a `say` under the `message` norm. `respond` in
   [`pap-server.ts`](references/pap-server.ts) shows where a turn and a
   reply hold each in the TypeScript SDK.
5. Pass it the turn's text even when the turn has `data`. After a blocked
   reply, the hook gives the turn again with the feedback at the start of
   its text.
6. Keep structured messages, received and sent, in what the Server Agent
   remembers of a conversation, as it keeps text. A norm's later messages
   depend on its earlier ones.

To undo: remove these with the hook.

### 5. Test

The tests send messages to the live Server Agent, and in shadow mode they
stop `sharness` once. Tell the owner before you start, unless you did in
step 2.

Send each message with the owner's own Client Agent, or as the
[test client](sections/test-client.md). Then see each of these yourself.

**Messages still flow.**

- The Client Agent receives the reply to a message the norms allow: by
  default, any text message.
- PAP's conversation tests give the results they gave before you connected,
  apart from those the test client's page lists for enforcement.
- `poppy.json` returns what you saved. With enforcement it may have a new
  `tasks` entry.
- A `POST` with no Session is refused. In shadow mode the response is the
  one you saved.
- Whatever else the public address serves answers as it did.
- In shadow mode, the Client Agent still receives its reply with `sharness`
  stopped. Start `sharness` again.

**The owner's telemetry system shows the exchange.**

- The client message, from the Client Agent's `clientId` and `userId`, then
  the reply, each followed by its result.
- Reading the conversation again adds no event.

**With enforcement, the norms hold.**

- The tasks endpoint lists the owner's skills and `norms`, and the `norms`
  entry's URL returns the skill.
- Send a client message the norms refuse. In client enforcement the Client
  Agent receives HTTP 422 with `message_blocked`. In full enforcement it
  reads the feedback as the reply, and nothing from the Server Agent. The
  telemetry system shows the message blocked, with its feedback.
- In full enforcement, start an exchange under one of the owner's norms,
  with a message the owner agrees to: the Server Agent acts on it. The
  Server Agent answers with a message the norm permits, structured where the
  norm says so, and the telemetry system shows each message allowed. In this
  mode only the hook sends `sharness` a reply, so the reply's events show
  that the hook is in place.

When a test fails, fix it or undo the change.

### 6. Report

Walk the owner through that exchange in their telemetry system, and with
enforcement through the blocked message. Then give them this, with no key,
password or Session in it:

```text
Mode:        <shadow mode | client enforcement | full enforcement>
Added:       <each thing you added, and where it runs>
Endpoint:    <the public conversations endpoint Client Agents use>
Norms:       <the norms sharness holds messages to, and where their files are>
Telemetry:   <where the owner sees the events>
Credentials: <where each key and password is kept>
Tests:       <each test in step 5: seen, failed or not run, with the reason>
Not checked: <what this mode does not record or hold to the norms>
Test data:   <what the tests left: messages in the events, the test agent>
To undo:     <the steps that undo the change>
```

[Proxy](sections/proxy.md) and [Hook](sections/hook.md) say what each mode
leaves out, for `Not checked`.
