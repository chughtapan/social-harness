# Post-install checklist

Keep one copy per deployment outside the checkout. Record the endpoint,
mode, operator decisions, limits, exclusions and undo steps. Split rows by route or
destination as needed. Reopen affected rows after a change.

Use Pending, Running, Passed, Blocked, Failed or Not applicable. Give a
reason for Not applicable. Missing dependencies or evidence are Blocked.
Use an approved isolated environment for unsafe checks. Label isolated
results separately. Never use them as proof of live behavior.

| Check | Status | Evidence link or ID | Revision | Time | Next action |
| --- | --- | --- | --- | --- | --- |
| Intended agent, provider, model and [observed outcome](../SKILL.md#5-test) | Pending | | | | |
| Authentication and delivery on all agreed routes, including applicable [PAP](../SKILL.md#5-test) or [MCP](hosting.md#verify-the-connection) checks | Pending | | | | |
| Shadow copies match both original turns and delivery is unchanged | Pending | | | | |
| Approved conversations available for review | Pending | | | | |
| Loaded [norms](norms.md#norm-files) match the [synthesis study](../../norm-synthesis/SKILL.md#outputs) | Pending | | | | |
| Fresh [inference results](../../../docs/reference/events.mdx#monitoringtypeinferencerunevent) for both plain-text turns with at least one expected match. Check declared types separately. | Pending | | | | |
| Approved [signatures](configuration.md#monitoring), threshold sources, matches, nonmatches and an observed [alert](../../../docs/concepts/monitoring.md#alerts) at a crossing | Pending | | | | |
| Intended revision serving, reload status verified where applicable | Pending | | | | |
| Operator can open both turns, decisions, types and applicable alerts from dashboard counts. Refresh adds no duplicate events. | Pending | | | | |
| Fresh [traces and metrics](telemetry.md#traces) at each destination and read-only [event access](telemetry.md#events) | Pending | | | | |
| [Initial run, authorized schedules and reminders](background.md) verified | Pending | | | | |

Report the verified stage (Connected, Collecting evidence, Inferring types
or Monitoring). Use Validated only when all applicable checks pass.
