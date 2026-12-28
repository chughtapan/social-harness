# Background jobs

Start one background agent with the [job prompt](#job-prompt) and the
limits in the [checklist](post-install-checklist.md). Resolve links and
placeholders in its checkout. With saved conversations alone the job can
draft norms, even when live trials are excluded. If permission is unclear,
ask whether to run that review once.

Confirm the start on the platform. If the job cannot start, mark it Blocked.
When it finishes, check the outputs against the checklist.

## Job prompt

> Set up monitoring for `<deployment>` in shadow mode. Follow the operator’s
> answers and limits in `<checklist>`. Send progress and questions to
> `<operator session>`.
>
> 1. Review `<approved conversations>`. If evidence is missing, ask whether
>    to collect live shadow traffic, run isolated
>    [trace collection](../../trace-collection/SKILL.md#orchestrator) or both.
>    Keep the two sources separate.
> 2. Run [norm synthesis](../../norm-synthesis/SKILL.md) with the business’s
>    constraints and preferences. Test with customer requests. Use
>    Fork-and-Flush when iterating on a norm. Link the candidate norms and study.
>    Separate agent errors from problems the norm or synthesis can fix.
> 3. Once the agreed norms are in use, verify the
>    [message types inferred](../../../docs/reference/events.mdx#monitoringtypeinferencerunevent)
>    for an approved plain-text request and reply before calibrating
>    signatures for those message types. Use declared message types directly.
> 4. Keep the operator’s [signatures](configuration.md#monitoring). For new
>    or changed thresholds, ask which conversations are legitimate, how many
>    conversations to expect per hour and how many false alerts are acceptable.
>    Run the `calibration` skill from the session or selected checkout on
>    the reviewed conversations.
>    Show the operator the proposed signatures and thresholds for review.
>
> If a skill, its tools or its inputs are missing, mark the affected step
> Blocked. Never guess thresholds. [Validate the directory](run-sharness.md#norms)
> before handing approved norms or signatures to the installer. For a running
> deployment, publish only authorized changes through the harness’s management
> interface. Never change the Server Agent, enable enforcement or publish
> in response to an alert.
>
> Verify the serving [revision](configuration.md#directory) and affected
> checks in `<dashboard>`. Update the checklist with evidence and next actions.

## Recurring review

If the operator opts in, schedule the [job](#job-prompt) every 24 hours or
at their chosen interval. Append these instructions.

> Review new conversations and changes to the agent, norms and traffic
> since the previous review. Repeat the affected steps within the recorded
> limits. Report what changed, what remains blocked and the next review.

## Resume after a pause

Record the reason and next action. Schedule one reminder for 24 hours later
unless the operator chooses another time. Verify its registration and due time.

> Resume `<deployment>` from `<checklist>`. Show what passed, why setup
> paused and what has changed. Ask for outstanding decisions and continue
> from the first unresolved step.
