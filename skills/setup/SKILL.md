---
name: setup
description: Connect a Server Agent to Social Harness, switch between shadow mode and full enforcement, verify a deployment or run a local demo.
---

# Setup

Client Agents exchange messages with the operator’s Server Agent. In
shadow mode, the firewall checks copies of those messages. In full
enforcement, it can block a message before the other agent receives it.

Use the [Social Harness checkout](https://github.com/chughtapan/social-harness)
for the linked documentation, examples and build files. If you started
from an installed package, use its matching revision.

## Guide the operator

Assume the operator is new to Social Harness. Introduce the agents
through a conversation the operator recognizes.

> A customer’s assistant, the Client Agent, asks for a meeting. Your
> scheduling agent, the Server Agent, replies with available times.

Before you begin, explain what will change and show a short plan with
every step marked `Pending`. Update the display at each step. Here’s an
example after the survey of a PAP Server.

```text
Social Harness Setup
[########................................]  1 of 5 done

  Find how Client Agents connect ............ Done
  Choose shadow mode or full enforcement .... Waiting for you
  Connect your Server Agent ................. Pending
  Test a request and its reply .............. Pending
  Review messages and firewall results ...... Pending
```

Explain why each step matters as you reach it. Introduce terms when
the operator first needs them.

> In shadow mode, the Social Harness firewall checks copies of the
> request and reply. In full enforcement, the firewall can block either
> message before delivery. Which mode would you like to start with?

Mark work in progress `Running`. For long steps, report milestones as
they happen. Say what you verified and what comes next. If you need the
operator’s input, mark the step `Waiting for you` and ask for it. Keep
credentials out of updates.

Count only `Done` steps in the bar. Mark failed or skipped checks
explicitly and explain what remains unverified. If the plan changes,
explain why and show the revised plan.

## Choose the task

- For a demo, follow [Show the operator how it works](sections/demo.md).
- For read-only verification, inspect existing [events](sections/telemetry.md#events)
  and [report](#6-report) what you could verify. Skip live requests.
- For live verification, [survey](#1-survey) the deployment, run the
  applicable [checks](#5-test) and [report](#6-report) the results. Skip comparisons
  without a baseline. Leave the configuration unchanged.
- To connect an agent or change modes, start with the survey.

## Inputs

- The Server Agent's repository or folder.
- Access to where it is deployed.
- The operator's answers in step 2: the mode, and with enforcement the norms.

## Outputs

- `sharness` running beside the Server Agent, connected in one mode.
- Each exchange shown in the operator's telemetry system.
- The report in step 6.

## Process

### 1. Survey

Identify how the Server Agent connects. A PAP Server handles the Personal
Agent Protocol (PAP) and verifies the Session that signs each request.
Skip the PAP Server questions for direct MCP hosting. Ask the operator only
for details you cannot find in the code or deployment.

| Question | Where to look |
| --- | --- |
| How do Client Agents reach the Server Agent? | Look for a PAP Server, a direct MCP connection to `sharness` or an agent that needs hosting. |
| Does `sharness` already run for this operator? | A `sharness` service, `SHARNESS_*` variables, a proxy with `PROXY_MODE`. Reuse what exists and do only the steps that are missing. |
| What is the operator's telemetry system? | `OTEL_*` variables, a collector, dashboards and log drains. |
| Where does the PAP Server run, and can you deploy beside it? | The platform's services, or the machine's units and reverse proxy. |
| What holds its public address, and what else is served there? | Domains and routes. `/.well-known/poppy.json` there gives `organization.domain` and, under `agent.protocols`, the conversations endpoint. |
| Does it answer a tasks endpoint, and which skills does it list? | `tasks.endpoint` in `poppy.json`, and its response. |
| Is the PAP Server built on a PAP SDK, and can a change to it be tested and deployed? | Its dependencies, its tests and how a deployment starts. |
| How does the Server Agent get its instructions, and what does it do with a structured message? | The code that answers a message: the prompt it builds, the files it loads, and whether it reads a message's `data`. |

For an existing PAP Server, save the bytes of `/.well-known/poppy.json`
and the status and body of a `POST` with no Session to the conversations
endpoint. If a proxy already enforces norms, take these responses from
the PAP Server directly with the public `Host` header. Also save a response
from whatever else the public address serves.

### 2. Choose a mode

A Server Agent can connect directly to `sharness` over MCP for enforcement.
For a PAP Server, compare the two modes below. Review [what the hook
leaves unchecked](sections/hook.md#not-checked) before proposing enforcement.

| | Shadow mode | Full enforcement |
| --- | --- | --- |
| A client message | Delivered. `sharness` records the result. | Held until `sharness` gives its result. The Server Agent gets no turn for a blocked one. |
| A reply | Delivered. `sharness` records the result once a Client Agent reads the reply. | Held until `sharness` allows it. The Server Agent gets a blocked reply's feedback and answers once more. |
| The sender of a blocked client message | Is not told. | Reads the feedback as the reply. |
| Client Agents discover | What the PAP Server lists. | The norms as well. |
| The Server Agent | Does not change. | Reads the norms, and receives and sends structured messages. |
| While `sharness` is down | Messages are delivered and not recorded. | A client message is refused with HTTP 503. In place of a reply that cannot be checked, the Client Agent reads a fixed sentence. |
| You add | A proxy. | A proxy, and a hook in the PAP Server. |

By default, the built-in `message` norm permits plain text. Set
`SHARNESS_PLAIN_TEXT=false` to require structured messages. The operator
must then supply at least one norm.

The proxy sends `sharness` only agent messages with exactly one of `text`
or `data`. It forwards other messages without recording them in shadow
mode and refuses them in full enforcement.

Explain what you found, what you plan to add and which live checks you
will run. Tell the operator that `sharness` stores each message it checks and
what the [decision provider](sections/norms.md#text-rules) will receive.
Mention the interruption if you plan to test a shadow deployment with
`sharness` offline.

Propose shadow mode unless the operator asks for enforcement. For enforcement,
agree on who the Client Agents are, what they can ask for, what the Server Agent
can commit to and whether either agent can send text. See the
[norm language](sections/norms.md). Wait for the operator’s answer. If no
mode fits, explain what is missing and stop.

- For direct MCP hosting, follow [Host a Server Agent](sections/hosting.md)
  instead of steps 3 to 5, then [report](#6-report).
- For shadow mode or a separate PAP Server, [start a PAP Server](sections/pap-server.md)
  if needed and save its responses as in step 1. Continue with step 3.

### 3. Run `sharness` and connect the telemetry system

Follow [Run Social Harness](sections/run-sharness.md), then
[Show events in the operator's telemetry system](sections/telemetry.md).

### 4. Connect

Before you connect, write the undo steps. Run the agreed
[PAP conversation tests](sections/test-client.md#run-paps-conversation-tests)
and save the results for step 5.

For full enforcement, prepare the [hook](sections/hook.md) and
[give the Server Agent its norms](sections/hook.md#the-server-agents-turns)
before switching traffic. If the PAP Server uses neither supported SDK,
implement the same checks in the PAP Server.

To return to shadow mode, remove the hook and its changes to the Server
Agent’s instructions before switching the proxy back to `shadow`.

Configure one [proxy](sections/proxy.md) in front of the PAP Server.
Set `PROXY_MODE` to `shadow` or `full-enforcement`. You can run the
reference proxy or adapt it to the operator’s existing reverse proxy.
[A meeting request in shadow mode](sections/calls-example.md) shows
which messages the proxy sends to `sharness`.

When switching to full enforcement, start the hooked PAP Server beside
the running one if possible. Change `PROXY_MODE` and `PROXY_UPSTREAM`
together so the proxy starts enforcing as it switches to the hooked server.

For an in-place switch, change the proxy mode first, then deploy the hook.
Until the hook runs, blocked messages can reach the Server Agent and replies
go unchecked. Deploying the hook first can lose replies because the hook
needs the proxy to check the first message.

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

To remove a shadow proxy, route the public address back to the PAP Server
first.

### 5. Test

Live checks create stored messages and can cause the Server Agent to act.
Agree on the exchanges with the operator.

For direct MCP hosting, use the [MCP checks](sections/hosting.md#verify-the-connection)
and then [report](#6-report).

Send each message with the operator's own Client Agent, or as the
[test client](sections/test-client.md). Then see each of these yourself.

**Messages still flow.**

- The Client Agent receives a reply to a message the norm permits.
- Compare PAP's conversation tests with the saved results. Expect only
  the [changes for enforcement](sections/test-client.md#run-paps-conversation-tests).
  Those changes reverse when you return to shadow mode.
- `poppy.json` matches the PAP Server’s response. Only full enforcement
  can add a missing `tasks` entry.
- A `POST` with no Session is refused. In shadow mode the response is the
  one you saved.
- Whatever else the public address serves answers as it did.
- In shadow mode, run the outage check only if the operator approved the
  interruption. Stop `sharness` and check that the Client Agent still
  receives its reply. Restart `sharness` even if the check fails.

**The operator's telemetry system shows the exchange.**

- The client message, from the Client Agent's `clientId` and `userId`, then
  the reply, each followed by its result.
- Reading the conversation again adds no event.

**With enforcement, the norms hold.**

- The tasks endpoint lists the operator's skills and `norms`, and the `norms`
  entry's URL returns the skill.
- Send a client message that violates its norm. The Client Agent reads the
  feedback as the reply, and nothing from the Server Agent. The telemetry
  system shows the message blocked, with its feedback.
- Send the agreed message under one of the operator’s norms. Confirm
  that the Server Agent acts on it. The Server Agent answers with a
  message the norm permits, structured where the norm says so, and the
  telemetry system shows each message allowed. With enforcement, only the
  hook sends `sharness` a reply, so the reply's events show that the hook is
  in place.

If a check fails during setup, fix or undo your change. For verification
alone, report the failure.

### 6. Report

Show the operator the exchanges you verified. Include only applicable items
and mark skipped checks with the reason. Omit keys, passwords and Sessions.

```text
Mode:        <shadow mode | full enforcement>
Added:       <each thing you added, and where it runs>
Endpoint:    <the endpoint Client Agents use>
Norms:       <the norms sharness holds messages to, and where their files are>
Telemetry:   <where the operator sees the events>
Credentials: <where each key and password is kept>
Tests:       <checks passed, failed or skipped>
Not checked: <what this mode does not record or hold to the norms>
Test data:   <what the tests left: messages in the events, the test agent>
To undo:     <the steps that undo the change>
```

For PAP deployments, see the limits of the [proxy](sections/proxy.md)
and [hook](sections/hook.md#not-checked).
