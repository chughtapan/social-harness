# Post-install checklist

Save one copy per deployment outside the source tree. Record the target,
mode, decisions, limits, exclusions and undo steps. Split rows by route or
destination. Reopen affected rows after changes.

Use Pending, Running, Passed, Blocked, Failed or Not applicable. Give a
reason for Not applicable. Missing dependencies or evidence are Blocked.
Use an approved isolated environment for unsafe checks. Label isolated
results separately. Neither replays nor isolated runs prove live behavior.

| Check | Status | Evidence link or ID | Revision | Time | Next action |
| --- | --- | --- | --- | --- | --- |
| Agreed agent, provider, model and [observed outcome](../SKILL.md#5-test) | Pending | | | | |
| Authentication and delivery on every approved route | Pending | | | | |
| Shadow copies match both original turns and delivery is unchanged | Pending | | | | |
| Approved conversations available for review | Pending | | | | |
| Loaded [norms](norms.md#norm-files) match the [synthesis study](../../norm-synthesis/SKILL.md#outputs) | Pending | | | | |
| Fresh [inference results](../../../docs/reference/events.mdx#monitoringtypeinferencerunevent) for both plain-text turns, including an expected match. Check declared types separately. | Pending | | | | |
| Approved [signatures](configuration.md#monitoring) and threshold sources, matches, nonmatches and an [alert](../../../docs/concepts/monitoring.md#alerts) at a crossing | Pending | | | | |
| Expected [revision](configuration.md#directory) serving and reload status if applicable | Pending | | | | |
| Operator can reach both turns, decisions, types and alerts from dashboard counts. Refresh adds no events. | Pending | | | | |
| Fresh [traces and metrics](telemetry.md#traces) at each destination and read-only [event access](telemetry.md#events) | Pending | | | | |
| [Initial run, authorized schedules and reminders](background-jobs.md) verified | Pending | | | | |

Report the verified stage (Connected, Collecting evidence, Inferring types
or Monitoring). Use Validated only when all applicable checks pass.
