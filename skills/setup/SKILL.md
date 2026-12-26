---
name: setup
description: Set up Social Harness for an owner's Server Agent, new or already running. Surveys how Client Agents reach it, connects it by the first pattern that fits, and shows the events in the owner's own telemetry system. Also use to check a deployment or to show a demo.
---

# Setup

Give this skill an owner's Server Agent. It connects the Server Agent to
Social Harness and shows the owner the result in their own telemetry system.

A **Client Agent** reaches the **Server Agent** through a **PAP Server**, the
service that speaks the Personal Agent Protocol (PAP, `poppy` in its paths)
and verifies each request's **Session**. `sharness` is the process that runs
Social Harness.

For a demo, follow [Show the owner how it works](references/demo.md) instead.

## Inputs

- The Server Agent's repository or folder.
- Access to where it is deployed.
- The owner's choice of which conversations endpoints Social Harness sees.
  You propose them in step 1 and wait for the answer.

## Outputs

- `sharness` running beside the Server Agent.
- The Server Agent connected by one pattern from step 2.
- Each exchange on the chosen endpoints shown in the owner's telemetry system.
- The report in step 6.

## Process

### 1. Survey

Answer these yourself from the code and the deployment. Ask the owner only
for what you could not find.

| Question | Where to look |
| --- | --- |
| Does `sharness` already run for this owner, and is anything connected to it? | A `sharness` service, `SHARNESS_*` variables, a proxy in front of the PAP Server, calls to `/pap/messages`. |
| How do Client Agents reach the Server Agent today? | Its entry point and dependencies: a PAP Server, or nothing yet. |
| What is the owner's telemetry system? | `OTEL_*` variables, a collector, dashboards and log drains in the deployment. |
| Where does the PAP Server run, and can you deploy beside it? | The hosting platform's project, services and their sources. |
| What is its public address, and what else is served there? | The service's domains and routes, and `/.well-known/poppy.json` at that address: its `organization.domain` and the `endpoint` of each `poppy` protocol entry. |
| Which conversations endpoints does the owner's Server Agent answer? | The code behind each endpoint in `poppy.json`. |
| How do replies reach Client Agents? | Whether a `POST` returns events, and whether Client Agents page `events` or open a stream. |
| Can a change to the PAP Server be tested and deployed today? | Its tests, its release checks and how a deployment starts. |

Save the bytes of `/.well-known/poppy.json` and the response to a
conversations request with no Session. Step 5 compares against them.

Tell the owner what you found in a few lines. Propose the conversations
endpoints to include and wait for their answer.

### 2. Choose a pattern

Choose the first row that fits. When none fits, tell the owner what is
missing and stop.

| Pattern | Change to the PAP Server | Sees | Use when |
| --- | --- | --- | --- |
| Proxy | None. | Replies a Client Agent reads. | The PAP Server can move behind a proxy that takes its public address, and nothing at that address needs WebSockets. |
| Calls in the PAP Server | One call after it records a message. | Every message. | The PAP Server must keep its public address, or Social Harness must see replies no Client Agent reads. This needs a change you can test and deploy. |
| New Server Agent | Not applicable. | Depends on the choice below. | Nothing serves the Server Agent yet. |

The first two run in shadow mode: every message is delivered as before, and
`sharness` records the result the firewall returns for it.

For a new Server Agent, choose who serves its Client Agents:

- **`sharness` serves them**, over MCP, PAP or both, with enforcement.
  Follow [Host a Server Agent](references/host.md) in place of steps 3 to 5,
  then report.
- **The owner's own PAP Server serves them.** Start it from
  [`pap-server.ts`](references/pap-server.ts), replace its `respond` function
  with a call to the Server Agent, then continue with the Proxy pattern.

### 3. Run `sharness` and connect the telemetry system

Follow [Run Social Harness](references/deploy.md) on the platform the owner
already uses. Keep the default configuration.

Then follow [Show events in the owner's telemetry system](references/observe.md)
with the telemetry system you found in step 1.

### 4. Connect

Before any change, write the undo steps into the report and tell the owner
what will change and when. Move a public address or deploy to the PAP Server
only after the owner says yes.

**Proxy.** Deploy a copy of [`proxy.ts`](references/proxy.ts) as its own
service, as its header says.

1. Start it with `node proxy.ts` on Node 24, with the platform's port in
   `PROXY_PORT` and each chosen endpoint's path in `PROXY_PATH`.
2. Point it at the PAP Server's private address. Confirm through the proxy's
   own address that `poppy.json` matches the saved bytes.
3. Move the public address from the PAP Server to the proxy. Keep the PAP
   Server's configured domain, because it verifies Sessions against it.
4. Remove the PAP Server's own public address.

**Calls in the PAP Server.** After it records a client message or a reply,
send it to
[`POST /pap/messages`](https://github.com/chughtapan/social-harness/blob/main/docs/adapters/pap.md#post-papmessages)
in conversation order, as in the [meeting request example](references/shadow.md).
Take `iss`, `sub` and, when the Session has one, `agent_id` from the verified
Session. A failed call must not change what is delivered.

### 5. Test

These tests are for shadow mode. Tell the owner before you start, because
they send messages to the live Server Agent and stop `sharness` once.

Use a signed PAP client: the owner's own Client Agent, or the validator
`kit/company/validate` in the Personal Agent Protocol repository. The PAP
Server refuses a Session it cannot verify. Complete one exchange, a client
message and its reply, on a chosen endpoint. Then see each of these yourself.

**Messages still flow.**

- The Client Agent receives its reply. When the PAP Server streams, the
  first frame arrives before the stream ends.
- `/.well-known/poppy.json` returns the saved bytes, and a conversations
  request with no Session gets the saved response.
- With `sharness` stopped, the Client Agent still receives its reply. Start
  `sharness` again and confirm the next exchange arrives.

**The owner's telemetry system shows the exchange.**

- One client message, then one reply, each with an `allowed` or `blocked`
  result, under the Client Agent's `iss` and `sub`.
- Reading the conversation again adds nothing.
- An exchange on an endpoint the owner left out adds nothing.

When a test fails, fix it or undo the change.

### 6. Report

Walk the owner through that exchange in their own telemetry system. Say what now
sits in front of their Server Agent, what it does not see, and how to undo
it. Then give them this, with no key, password or Session in it:

```text
Pattern:     <proxy | calls in the PAP Server | new Server Agent>
Endpoints:   <the conversations endpoints Social Harness sees>
Messages:    <full POST /pap/messages URL>
Telemetry:   <where the owner sees the events>
Credentials: <where each key and password is kept>
Tests:       <each test in step 5: seen, failed or not run, with the reason>
Not seen:    <what this pattern does not see>
Test data:   <the test messages left in the events>
To undo:     <the steps that undo the change>
```
