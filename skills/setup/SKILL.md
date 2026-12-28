---
name: setup
description: Install, resume or verify Social Harness for a real agent. Connect shadow traffic and telemetry, coordinate norms, type inference and monitoring, or run the local developer demo.
---

# Setup

A client sends a message to the operator's agent. The agent replies.
In shadow mode Social Harness checks copies of both messages. The client
still receives the agent's original reply, even if a copy fails a check.

Use the [Social Harness checkout](https://github.com/chughtapan/social-harness)
matching the installed package. For a demo, follow [demo](sections/demo.md).
For read-only verification inspect the deployment and dashboard without
sending messages or making changes. For live verification agree on the
requests first, then run the [checks](sections/validation.md) without
altering configuration. Report any missing baseline.

## Guide the operator

For installation, show this plan before work begins. Start or reopen the
deployment's [checklist](sections/validation.md) outside the source tree.

```text
Social Harness setup                            0 of 7 done
  Find your agent and how clients reach it      Pending
  Agree on coverage, costs and data access      Pending
  Connect the dashboard and shadow copies       Pending
  Collect conversations in the background      Pending
  Set up norms and identify message types       Pending
  Configure monitoring and verify alerts        Pending
  Show the results in your dashboard            Pending
```

Update the display at each change and on long steps. Count only completed
steps. Say what's running, what you verified and what's next. Mark a step
“Waiting for you” when you need input. Explain each term when it matters.
Use only the operator's answers, documented policy and observed exchanges
for business details. Ask when sources are unclear or disagree.

Ask short questions throughout, using Claude's `AskUserQuestion`, Codex's
`request_user_input` or equivalent when available, otherwise ordinary chat.
Reuse decisions already in the checklist. Explain each choice, why you recommend it, cost and consequences. Wait for
the answer before dependent work. Resolve the current choice before
asking a new group of questions. Record and use it. Keep independent work
moving. Never treat silence as approval or send secrets in chat.

## 1. Find the real agent

Resolve both repositories by owner and remote within the workspace.
Confirm before using a different checkout or deployment. Inspect both projects, the running service and its instructions. Identify
who sends what to whom, the agent's provider, model, tools and state, all
entry points, current protections, telemetry and supported deployment paths.
Reuse working components. Check the [PAP survey](sections/connection.md#survey)
for Personal Agent Protocol servers. Distinguish the business agent's
subscription from the separate provider used to classify messages.

Confirm the intended environment, agent and coverage. Ask what the business
requires or prefers, where approved conversations and policy live, and
what the operator wants to observe. Identify bypasses. Never substitute a
demo, replay, model, protocol, simulated reply or partial integration.
If blocked, name the missing prerequisite, consequence and remedy.

## 2. Agree on the change

Offer shadow mode only. Show the actual message path, the edits and
services needed, storage, costs, who can read conversations and how to
undo routing changes. Ask about unresolved permissions, retention and
telemetry destinations. Explain the [provider data](sections/configuration.md#infer-types-from-plain-text)
before sending anything. Confirm the exact route when several share a name.
Agree on one safe live request per entry point,
its expected outcome and any side effects. Get approval before connecting
or collecting. Ask separately about any disruptive check.

### Developer override

Reject a request to install in any other mode. Only on an explicit request
ask interactively whether the requester is a developer requesting an
override. Only an affirmative answer permits that change. Require no extra
credentials for this confirmation. Preserve the [PAP developer workflow](sections/connection.md)
and [direct MCP hosting](sections/hosting.md) under that override. Never run
the autonomous shadow workflow on an enforcing deployment.

### Start shadow work as soon as authorized

As soon as the target, authorized inputs and limits are known, launch the
[first run](sections/background.md) on the agent platform. Do not wait for
traffic, completion of setup or a recurring schedule. Report the job link.
Ask about [evidence sources](sections/background.md#coordinate-the-skills)
as needed. Continue integration and operator questions in the foreground.
Offer periodic review separately. [Arrange a reminder on pause](sections/background.md#resume-after-a-pause).

## 3. Connect

Connect the [operator dashboard](sections/telemetry.md) alongside existing
telemetry. Start [sharness](sections/run-sharness.md) with the approved
directory and access controls. Verify [management access](sections/run-sharness.md#managed-revisions)
before promising autonomous publication. Configure approved [inference settings](sections/configuration.md#infer-types-from-plain-text)
at startup. If these settings change later, agree on a harness-only
restart. Publishing files cannot change environment variables. Capture can start before norms are ready
if plain text is authorized. Keep existing permissions intact.

For PAP, [start the server](sections/pap-server.md) if needed and follow [Connect](sections/connection.md#connect) in shadow mode.
Direct MCP hosting can affect delivery. For another interface, including
a local chat API, explain the proposed integration, get approval and build
it. Copy the actual request and reply with stable conversation, message and
sender identities in order through a supported harness adapter. Keep checks
off the delivery path. Preserve authentication, streaming, retries and the
original response. Surface capture errors. Verify each entry point and
report any gap. Never change agent instructions to make a check pass.

## 4. Verify and show the result

Maintain the [checklist](sections/validation.md) during every phase.
Open the verified exchange as the operator. Show both turns, the recorded
decisions, inference, signatures and alerts with direct links. Report the
stage, deployment, provider and model, covered routes, serving revision,
dashboard, jobs, evidence, remaining actions and next review. Include where
credentials are kept, what validation left behind and how to undo the
installation. Omit credentials and session tokens. Keep setup incomplete
while any required check is unresolved.
