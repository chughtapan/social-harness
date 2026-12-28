# Background review

Launch the first run on the agent platform. Offer recurring runs separately.
Explain data access, cost and which changes can go live. If enabled, schedule
the same prompt every 24 hours unless the operator chooses another interval.
Verify the first run and any schedule. Record their links, status and next run
in the [checklist](validation.md). Report launch or scheduling failures.

## First and recurring runs

Fill in the paths and limits. Give the job access to this skill and its links.

> Review `<shadow deployment>` using `<checklist>`, `<approved evidence>`
> and `<limits>`. Prepare evidence while setup continues. Establish monitoring
> on the first run. Review new evidence on later runs. Send progress and
> unresolved decisions to `<operator session>`.
>
> Before each publication, confirm shadow mode and permission to publish.
> [Validate the directory](run-sharness.md#norms) and apply validated changes
> within scope through the harness’s supported management interface only.
> Check the serving [revision](configuration.md#directory). Mark missing
> dependencies blocked. Never change the business agent, enable enforcement
> or trigger updates from individual alerts.
>
> 1. If more evidence is needed, ask whether to collect live shadow traffic,
>    run isolated [trace collection](../../trace-collection/SKILL.md#orchestrator) or do both.
>    Keep the two sources separate.
> 2. Run [norm synthesis](../../norm-synthesis/SKILL.md) against the business’s
>    constraints and preferences. Use customer requests as trial inputs.
>    Record agent errors separately from issues the norm or synthesis can fix.
> 3. Load the selected norms. For approved plain text, verify fresh
>    [inference results](../../../docs/reference/events.mdx#monitoringtypeinferencerunevent)
>    before calibration.
> 4. Use approved [signatures](../../../docs/reference/monitoring/signatures.mdx)
>    or run the installed calibration skill with reviewed legitimate traffic,
>    expected load and the agreed alert budget. Review its output before
>    publication. Never invent thresholds.
>
> Verify affected [checks](validation.md) in `<dashboard>`. Update the
> checklist with evidence links, changes and next actions.

## Resume after a pause

Record the reason and next action. Schedule one reminder for 24 hours later
unless the operator chooses another time. Verify its registration and due time.

> Resume `<deployment>` from `<checklist>`. Show what passed, why setup
> paused and what has changed. Ask for outstanding decisions and continue
> from the first unresolved step.
