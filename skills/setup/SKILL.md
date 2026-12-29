---
name: setup
description: Set up Social Harness for an agent in shadow mode, resume an installation, verify a deployment or run a local demo.
---

# Setup

## Guide the operator

If the operator named only a project, repository or agent, open with
“Should I start your agent or connect to one already running?”
Offer those two choices. Get the machine or address if needed. Wait for
the answer before reading project files or looking for running services.

Use `AskUserQuestion` in Claude Code or `request_user_input` in Codex when
available, otherwise ask in chat. Ask one short question per decision.
Use action labels and brief options (about 12 words each). Explain your
recommendation and any cost. Record and use the answer.

For a new installation, show this plan once in chat when the target is
clear. Keep it out of questions. Use bold status labels and native colors.

**Setup** · Trace messages → Agree on access → Connect → Test → Check monitoring

Show the progress bar with the plan and at each milestone, outside questions.
Record completed plan steps in the checklist. Fill one segment per
recorded step and restore the bar from the checklist on resume.

Assume no prior knowledge. Explain each new step in **one line** of at
most 20 words, for example
“`███ ░░░ ░░░ ░░░ ░░░` **1/5 done** · Let’s agree on which messages
to copy.” Count only verified steps. Within a step, give at most one such
update per minute, only for a new result. Surface failures and decisions
immediately. Use **Waiting for you** when asking in chat.

Send only the plan, decisions, progress and [report](#6-report). Skip
preambles, tool commentary and reminders of agreed limits. Read only the
sections and fields needed. Use short, quiet commands one at a time.
Edit only affected checklist rows. Keep logs and credentials out of chat.

## Choose the task

- **Install.** Start a [post-install checklist](sections/post-install-checklist.md)
  and [survey the deployment](#1-survey).
- **Resume.** Open the checklist and check the jobs it links to. In shadow
  mode, [start the first job](sections/background-jobs.md) if it never ran.
  If only the review is due, leave the checkout and evidence checks to that
  job. Otherwise use the recorded answers to resume the first unresolved step.
- **Verify.** Leave the deployment unchanged. For read-only verification,
  inspect [recorded events](sections/telemetry.md#events). For a live check,
  [survey](#1-survey) the deployment and run the [agreed checks](#5-test).
  [Report](#6-report) the results and any missing baseline.
- **Demo.** Follow [Show the operator how it works](sections/demo.md).

For a packaged skill, open linked files in the matching
[Social Harness revision](https://github.com/chughtapan/social-harness).

## Process

### 1. Survey

Limit the survey to the selected projects and deployment. Check the owner
and remote of each checkout. Ask where to find missing configuration.
Do not read other deployments’ files or process environments.

Trace a request and reply. Show the operator
[who sends what to whom](../../docs/architecture.md#actors). Confirm the
agent, model, provider and exact routes to cover. Identify any bypasses.
Preserve existing protections, `sharness` and telemetry.

#### Existing PAP servers

For a [PAP Server](../../docs/adapters/pap.md#actors), check the domain,
conversations endpoint, [advertised skills](sections/proxy.md#norm-discovery),
shared routes and where the proxy can run. For enforcement, check SDK
support, how the agent receives instructions and how it handles
[structured messages](sections/hook.md#the-server-agents-turns).

Save the bytes of `/.well-known/poppy.json` and the status and body
of a `POST` with no Session to the conversations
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

Ask what the business requires, prefers and wants to monitor. Use the
operator’s answers, documented policy and observed exchanges. Explain
what will change, which messages will be copied and what the decision
provider receives for [text rules](sections/norms.md#text-rules) and
[type inference](../../docs/concepts/monitoring.md#observations).

On every installation, offer the [operator portal](sections/telemetry.md#operator-portal)
alongside existing tools. It shows conversations, message types and alerts
together. Record the choice in the [checklist](sections/post-install-checklist.md#installation-record).

Agree on data access, retention and destinations before connecting,
collecting or sharing data. Ask separately before any disruptive check.

Live messages are stored and can cause the agent to act. Before sending
even a baseline message, agree on the exact request and expected outcome
for each route. Wait for the operator’s answer.

In shadow mode, [start the background job](sections/background-jobs.md)
for norm synthesis and signature calibration as soon as access is approved.
Continue independent setup steps while it runs. Offer a
[recurring review](sections/background-jobs.md#recurring-review). On pause,
[schedule a reminder](sections/background-jobs.md#resume-after-a-pause).
If a prerequisite is missing, record what it blocks and how to resolve it.
Do not offer a stand-in for the agent, model or interface.

- For direct MCP hosting under a developer override, follow [Host a Server Agent](sections/hosting.md)
  instead of steps 3 to 5, then [report](#6-report).
- For PAP, [start a PAP Server](sections/pap-server.md)
  if needed and save its responses as in step 1. Continue with step 3.
- For another interface, propose the integration and get approval before
  building it. Continue with step 3.

### 3. Run `sharness` and connect the telemetry system

For approved plain text in shadow mode, configure the
[decision provider](../../docs/reference/configuration.mdx#decision-provider-variables)
separately from the Server Agent’s model provider. Enable
[message type inference](../../docs/reference/configuration.mdx#monitoring-variables)
at startup, even before signatures are available. Preserve
[structured-only deployments](../../docs/reference/configuration.mdx#norm-variables).

Follow [Run Social Harness](sections/run-sharness.md). Connect the dashboard
to the [operator’s telemetry system](sections/telemetry.md). Ask before
using a different destination. Use the terminal only if no visual interface
is possible.

### 4. Connect

Write the undo steps before connecting.

For a custom integration, copy both turns in order through a supported
adapter. Preserve [sender](../../docs/architecture.md#agent-identity),
[conversation](../../docs/architecture.md#conversations) and [message IDs](../../docs/reference/messages.mdx#msgid).
Keep checks off the delivery path. Preserve authentication, streaming,
retries and the original reply. Report capture failures. Continue with step 5.

#### PAP

Run the agreed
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

Use the [agreed request](#2-agree-on-the-installation) on each route.
Compare the agent’s actual reply or resulting state with the expected
outcome. Record the [checks](sections/post-install-checklist.md) as each capability
becomes available.

For direct MCP hosting, use the [MCP checks](sections/hosting.md#verify-the-connection)
and then [report](#6-report).

For a custom integration, [report](#6-report) after the applicable checks.

#### PAP

Send each message with the operator's own Client Agent, or as the
[test client](sections/test-client.md). Then see each of these yourself.

**Messages still flow.**

- The Client Agent receives a reply to a message the norm permits.
- Compare [PAP’s conversation tests](sections/test-client.md#run-paps-conversation-tests)
  with the saved results for the previous mode.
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

- Check [norm discovery](sections/proxy.md#norm-discovery) and open the
  advertised `norms` skill.
- Send a client message that violates its norm. The Client Agent reads the
  feedback as the reply, and nothing from the Server Agent. The telemetry
  system shows the message blocked, with its feedback.
- Send the agreed message under one of the operator’s norms. Confirm
  that the Server Agent acts on it. The Server Agent answers with a
  message the norm permits, structured where the norm says so, and the
  telemetry system shows each message allowed. Verify the
  [hook](sections/hook.md#replies) from the reply’s events.

### 6. Report

If a check failed during setup, fix or undo your change. For verification
alone, report the failure. Show both turns and their results in the
dashboard. Update the [installation record](sections/post-install-checklist.md#installation-record).

Show the bar above these four lines. Keep each under 72 visible
characters, including expanded links. Omit empty lines. Use paths relative
to the workspace for local files. Keep other links in the checklist.

- **Verified** · Stage or result the evidence supports
- **Blocked** · What is missing and why
- **Next** · One action
- Two links only · `Exchange` and `Checklist`

For PAP deployments, see the limits of the [proxy](sections/proxy.md)
and [hook](sections/hook.md#not-checked).
