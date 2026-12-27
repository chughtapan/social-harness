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
Social Harness. An **exchange** is one client message and its reply.

For a demo, follow [Show the owner how it works](sections/demo.md) instead.
To test a deployment that exists, do steps 1 and 5.

## Inputs

- The Server Agent's repository or folder.
- Access to where it is deployed.
- The owner's answers in step 2: the conversations endpoints, and the mode.

## Outputs

- `sharness` running beside the Server Agent, connected by one pattern.
- Each exchange on the chosen endpoints shown in the owner's telemetry
  system.
- The report in step 6.

## Process

### 1. Survey

Answer these from the code and the deployment. Ask the owner only for what
you could not find.

| Question | Where to look |
| --- | --- |
| What serves the Server Agent to Client Agents? | Its entry point and dependencies: a PAP Server, or nothing yet. |
| Does `sharness` already run for this owner? | A `sharness` service, `SHARNESS_*` variables, calls to `/pap/messages`. Reuse what exists and do only the steps that are missing. |
| What is the owner's telemetry system? | `OTEL_*` variables, a collector, dashboards and log drains. |
| Where does the PAP Server run, and can you deploy beside it? | The platform's services, or the machine's units and reverse proxy. |
| What holds its public address, and what else is served there? | Domains and routes. `/.well-known/poppy.json` there gives `organization.domain` and each conversations endpoint. |
| Which conversations endpoints does the Server Agent answer? | The code behind each endpoint in `poppy.json`. |
| Does it answer a tasks endpoint, and which skills does it list? | `tasks.endpoint` in `poppy.json`, and its response. |
| Can a change to the PAP Server be tested and deployed? | Its tests and how a deployment starts. |

For a PAP Server, save the bytes of `/.well-known/poppy.json` and the status
and body of a `POST` with no Session to one conversations endpoint. Steps 4
and 5 compare against them.

### 2. Choose a pattern and a mode

In **shadow mode** every message is delivered as before, and `sharness`
records the firewall's result for it. With **enforcement** a blocked message
is not delivered, and its sender gets the feedback.

Choose the first pattern that fits.

| Pattern | Use when | Sees | Modes |
| --- | --- | --- | --- |
| Proxy | A proxy like [`proxy.ts`](references/proxy.ts) can sit in front of the PAP Server, and nothing at its address needs WebSockets. No change to the PAP Server. | Client messages, and replies a Client Agent reads. | Shadow mode. Enforcement for client messages. Enforcement for replies too with the hook. |
| Calls in the PAP Server | The owner wants enforcement, or the Proxy does not fit. You can test and deploy a change to the PAP Server. | Every message. | Either. |
| New Server Agent | Nothing serves the Server Agent yet. | Every message. | Either, below. |

For a new Server Agent:

- **With enforcement**, `sharness` serves its Client Agents over MCP, PAP or
  both. Follow [Host a Server Agent](sections/host.md) in place of steps 3
  to 5, then report.
- **In shadow mode**, the owner runs a PAP Server. Start it as the header of
  [`pap-server.ts`](references/pap-server.ts) says, save its responses as in
  step 1, then continue with the Proxy.

Tell the owner in a few lines what you found, the pattern, and what you will
add. Propose the conversations endpoints and the mode: shadow mode first,
unless they ask for enforcement. Wait for their answer. When no pattern
fits, say what is missing and stop.

### 3. Run `sharness` and connect the telemetry system

Follow [Run Social Harness](sections/run-sharness.md), then
[Show events in the owner's telemetry system](sections/telemetry.md).

### 4. Connect

Write the undo steps first.

**Proxy.** `proxy.ts` is reference code. Adapt it to the owner's setup: run
it as it is, port it to their language, or build its behaviour into the
reverse proxy they already run. Whatever you build keeps what its header
promises: each request forwarded once and unchanged, a copy of each client
message and each reply, and no effect on delivery when a copy fails.

With enforcement, set `PROXY_MODE=enforcement`. The proxy then holds each
client message until `sharness` allows it and answers a blocked one itself,
with the feedback. Replies are copied as in shadow mode, so the Server Agent
is never blocked.

1. Through the proxy's own address, confirm `poppy.json` matches the saved
   bytes. It gains a `tasks` entry when the PAP Server had none.
2. Send the public address to the proxy, and keep the `Host` header. With a
   reverse proxy such as nginx in front, that is one upstream change. On a
   platform, move the domain from the PAP Server to the proxy.
3. Leave the PAP Server's configured domain as it is.

To undo: send the public address back to the PAP Server, then remove the
proxy.

**Hook.** To block replies as well, on a PAP Server built on a PAP SDK, add
the hook as its header says: [`hook.ts`](references/hook.ts) for TypeScript,
[`hook.py`](references/hook.py) for Python. It is two wraps, around the
service and around the agent. The hook sends each message to `sharness` and
applies the result. Keep a proxy in front in shadow mode: it stops copying
what the hook has sent. Adapt the hook for another SDK or language.

To undo: remove the two wraps and deploy.

**Calls in the PAP Server.** Without an SDK to hook, write the calls. After the PAP Server verifies a client message,
and before it delivers a reply, send the message to
[`POST /pap/messages`](https://github.com/chughtapan/social-harness/blob/main/docs/adapters/pap.md#post-papmessages)
in conversation order. The [meeting request](sections/calls-example.md) shows the
two requests.

- In shadow mode, deliver without waiting. A failed call changes nothing.
- With enforcement, wait for the result. Give a blocked client message's
  `feedback` to the Client Agent as the reply, and keep the message from the
  Server Agent. Give a blocked reply's `feedback` to the Server Agent, and
  keep the reply from the Client Agent.

To undo: deploy the PAP Server without the calls.

**Norm discovery.** Client Agents find the norms in the tasks response,
beside the owner's own skills. The proxy and the hooks add them. With calls
you wrote, add the skills from `GET /pap/tasks` to the PAP Server's tasks
response. In every case send `GET /pap/skills/` on the public address to
`sharness`: through the proxy, or through the PAP Server with a hook.

### 5. Test

Tell the owner before you start: the tests send messages to the live Server
Agent and stop `sharness` once.

Complete one exchange on a chosen endpoint with the owner's own Client
Agent, or with the [test client](sections/test-client.md). Then see each
of these yourself.

**Messages still flow.**

- The Client Agent receives its reply.
- `poppy.json` and the `POST` with no Session return what you saved, apart
  from a new `tasks` entry.
- The tasks endpoint lists the owner's skills and `norms`, and the `norms`
  entry's URL returns the skill.
- In shadow mode, the Client Agent still receives its reply with `sharness`
  stopped. Start `sharness` again.

**The owner's telemetry system shows the exchange.**

- One client message, then one reply, each followed by `allowed` or
  `blocked`, from the Client Agent's `clientId` and `userId`.
- Reading the conversation again adds no event.
- With the Proxy, an exchange on an endpoint the owner left out adds no
  event.

**With enforcement, a blocked message stops.** Send a message the norms
refuse. The Client Agent receives the feedback, and the Server Agent never
receives the message.

When a test fails, fix it or undo the change.

### 6. Report

Walk the owner through that exchange in their telemetry system. Then give
them this, with no key, password or Session in it:

```text
Pattern:     <proxy | calls in the PAP Server | sharness serves the Client Agents>
Mode:        <shadow mode | enforcement>
Endpoints:   <the conversations endpoints Social Harness sees>
Telemetry:   <where the owner sees the events>
Credentials: <where each key and password is kept>
Tests:       <each test in step 5: seen, failed or not run, with the reason>
Not seen:    <what this pattern does not see>
Test data:   <the test messages left in the events>
To undo:     <the steps that undo the change>
```
