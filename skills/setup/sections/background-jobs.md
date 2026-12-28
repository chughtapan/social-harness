# Background review

Start the first run on the agent platform without waiting for live traffic.
Offer a separate recurring review every 24 hours or at the operator’s chosen
interval. Explain the cost, data access and which changes can go live.
Verify each job and record its link, status and next run or failure in the
[checklist](post-install-checklist.md).

## First and recurring runs

Fill in the placeholders and resolve links for the job’s workspace.

> Set up monitoring for `<deployment>` within `<limits>`. Read `<checklist>`
> and `<approved evidence>`. On later runs, review new evidence. Send progress
> and unresolved decisions to `<operator session>`.
>
> Before loading changes, confirm shadow mode and permission to publish.
> [Validate the directory](run-sharness.md#norms) and publish only through
> the harness’s management interface. Leave the agent unchanged. Never
> enable enforcement or publish in response to an alert.
>
> 1. If more evidence is needed, ask whether to collect live shadow traffic,
>    run isolated [trace collection](../../trace-collection/SKILL.md#orchestrator) or do both.
>    Keep the two sources separate.
> 2. Run [norm synthesis](../../norm-synthesis/SKILL.md) against the business’s
>    constraints and preferences. Use customer requests as trial inputs.
>    Record agent errors separately from issues the norm or synthesis can fix.
> 3. Load the selected norms. For approved plain text, [verify inference](post-install-checklist.md)
>    before calibration.
> 4. Use approved [signatures](../../../docs/reference/monitoring/signatures.mdx)
>    or run the installed calibration skill with reviewed legitimate traffic,
>    expected load and the agreed alert budget. Review its output before
>    publication. Never invent thresholds.
>
> Verify the serving [revision](configuration.md#directory) and affected
> checks in `<dashboard>`. Update the checklist with evidence and next actions.

## Resume after a pause

Record the reason and next action. Schedule one reminder for 24 hours later
unless the operator chooses another time. Verify its registration and due time.

> Resume `<deployment>` from `<checklist>`. Show what passed, why setup
> paused and what has changed. Ask for outstanding decisions and continue
> from the first unresolved step.
