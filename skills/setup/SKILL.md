---
name: setup
description: Connect a Server Agent to Social Harness in shadow mode, resume setup, verify a deployment or run a local demo.
---

# Setup

Use the [Social Harness checkout](https://github.com/chughtapan/social-harness)
for the linked documentation, examples and build files. If you started
from an installed package, use its matching revision.

## Guide the operator

Assume the operator is new to Social Harness. Show what the [agents](../../docs/architecture.md#actors)
send each other and which messages the [firewall](../../docs/architecture.md#firewall)
checks in shadow mode. Use the operator’s answers, documented policy and
observed exchanges. Ask when something is unclear.

Before you begin, explain what will change and show a short plan with
every step marked `Pending`. Update the display at each step. Here’s an
example after the survey of a PAP Server.

```text
Social Harness Setup
[########................................]  1 of 5 done

  Find how Client Agents connect ............ Done
  Agree on coverage and data access ......... Waiting for you
  Connect your Server Agent ................. Pending
  Test a request and its reply .............. Pending
  Verify norms, message types and alerts .... Pending
```

Explain why each step matters as you reach it. Introduce terms when
the operator first needs them.

Ask as decisions arise. Use `AskUserQuestion`, `request_user_input` or the
host’s equivalent when available. Otherwise ask in chat. Explain your
recommendation, costs and consequences. Record and use each answer before
proceeding with work that depends on it.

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
- To connect an agent or change modes, start a [checklist](sections/validation.md)
  and survey the deployment. On resume, reopen it and continue from the
  first unresolved step.

## Inputs

- The Server Agent's repository or folder.
- Access to where it is deployed.
- The operator’s decisions in [step 2](#2-agree-on-the-installation).

## Outputs

- `sharness` running beside the Server Agent, connected in one mode.
- Each exchange shown in the operator's telemetry system.
- The report in step 6.

## Process

### 1. Survey

Check repository remotes where available. Confirm the deployment, agent,
provider, model and routes to cover. Identify existing protections and
bypasses. Ask before using a different checkout or deployment. Skip the
[PAP](../../docs/adapters/pap.md#actors) questions for other interfaces.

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

### 2. Agree on the installation

Offer only shadow mode. If someone explicitly requests another mode,
ask whether they are a developer requesting an override. Decline unless
they confirm interactively. No other proof is needed.

For PAP, show which [client messages](sections/proxy.md#client-messages)
and [replies](sections/proxy.md#replies) the proxy copies. For enforcement,
review [what the hook leaves unchecked](sections/hook.md#not-checked) and
agree on [what each agent may send](sections/norms.md), including
[free text](../../docs/concepts/firewall.md#free-text).

Explain what you found, what you plan to add and which live checks you
will run. Ask what the business requires, prefers and wants to monitor.
Agree on permitted conversations, retention, access and telemetry destinations.
Explain what the decision provider receives for [text rules](sections/norms.md#text-rules)
and [type inference](../../docs/concepts/monitoring.md#observations).
Get approval before connecting, collecting or sharing data. Ask separately
before any disruptive check.

In shadow mode, start the [background run](sections/background.md) as
soon as its inputs are authorized. Continue setup while it runs. On pause,
[arrange a reminder](sections/background.md#resume-after-a-pause).
Record missing prerequisites and how to resolve them. Never substitute
a different agent, model, interface, replay or simulated result.

- For direct MCP hosting under a developer override, follow [Host a Server Agent](sections/hosting.md)
  instead of steps 3 to 5, then [report](#6-report).
- For PAP, [start a PAP Server](sections/pap-server.md)
  if needed and save its responses as in step 1. Continue with step 3.
- For another interface, propose the integration and get approval before
  building it. Continue with step 3.

### 3. Run `sharness` and connect the telemetry system

For approved plain text in shadow mode, configure the
[decision provider](../../docs/reference/configuration.mdx#decision-provider-variables)
separately from the agent’s provider. Enable [type inference](../../docs/reference/configuration.mdx#monitoring-variables)
at startup, even before signatures are available. Preserve
[structured-only deployments](../../docs/reference/configuration.mdx#norm-variables).

Follow [Run Social Harness](sections/run-sharness.md). Connect the operator
dashboard alongside [existing telemetry](sections/telemetry.md). Ask before
using a different destination. Use the terminal only if no visual interface
is possible.

### 4. Connect

Before you connect, write the undo steps. For a custom integration, copy
both turns in order through a supported adapter. Preserve [sender](../../docs/architecture.md#agent-identity),
[conversation](../../docs/architecture.md#conversations) and [message IDs](../../docs/reference/messages.mdx#msgid).
Keep checks off the delivery path. Preserve authentication, streaming,
retries and the original reply. Report capture failures. Continue with step 5.

For PAP, run the agreed
[PAP conversation tests](sections/test-client.md#run-paps-conversation-tests)
and save the results for step 5.

For full enforcement, prepare the [hook](sections/hook.md) and
[give the Server Agent its norms](sections/hook.md#the-server-agents-turns)
before switching traffic. If the PAP Server uses neither supported SDK,
implement the same checks in the PAP Server.

To return to shadow mode, remove the hook and its changes to the Server
Agent’s instructions before switching the proxy back to `shadow`.

Configure one [proxy](sections/proxy.md#run-the-reference) in front of
the PAP Server. Use the agreed mode. You can run the reference proxy or
adapt it to the operator’s existing reverse proxy.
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
   platform, move the domain from the PAP Server to the proxy. Check the
   [proxy limits](sections/proxy.md#memory-and-limits). For addresses serving
   WebSockets or large uploads, send the proxy only `/.well-known/poppy.json`,
   the endpoints named in the `poppy.json` the proxy returns, with the paths
   under each, and, with enforcement, the paths under `/pap/skills/`.
3. Leave the PAP Server's configured domain as it is.
4. With enforcement, leave no way to the endpoints `poppy.json` names except
   through the proxy: a message that does not pass the proxy is not checked.

To remove a shadow proxy, route the public address back to the PAP Server
first.

### 5. Test

Live checks create stored messages and can cause the Server Agent to act.
Agree on a safe request and expected outcome for each route. Verify the
actual agent’s reply or resulting state. Record the [checks](sections/validation.md)
as each capability becomes available.

For direct MCP hosting, use the [MCP checks](sections/hosting.md#verify-the-connection)
and then [report](#6-report).

For a custom integration, [report](#6-report) after the applicable checks.
For PAP, send each message with the operator's own Client Agent, or as the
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

Show both turns and their results in the dashboard. Link the verified
exchange and checklist. Give the next steps and review time if applicable.
Explain skipped checks. Omit keys, passwords and Sessions.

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
