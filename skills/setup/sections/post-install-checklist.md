# Post-install checklist

Save one copy per deployment outside the source tree. Record the target,
mode, operator’s answers, limits, exclusions and undo steps. Split rows by
route or destination. Reopen affected rows after changes.

Use Pending, Running, Passed, Blocked, Failed or Not applicable. Give a
reason for Not applicable. Missing dependencies or evidence are Blocked.
Use an approved isolated environment for unsafe checks. Label isolated
results separately. Neither replays nor isolated runs prove live behavior.

| Check | Status | Evidence link or ID | Revision | Time | Next action |
| --- | --- | --- | --- | --- | --- |
| Agreed Server Agent, model provider, model and [observed outcome](../SKILL.md#5-test) | Pending | | | | |
| Authentication and delivery on every approved route | Pending | | | | |
| Shadow copies match both original turns and delivery is unchanged | Pending | | | | |
| [Background job](background-jobs.md) started on the agent platform. Link its status and outputs. | Pending | | | | |
| Approved conversations and any isolated [trace collection](../../trace-collection/SKILL.md#outputs) available separately | Pending | | | | |
| Loaded [norms](norms.md#norm-files) match the [synthesis study](../../norm-synthesis/SKILL.md#outputs) | Pending | | | | |
| A fresh request and reply show the sender’s message type or, for `say`, the [inferred message types](../../../docs/reference/events.mdx#monitoringtypeinferencerunevent). Verify an expected match for plain text. | Pending | | | | |
| Approved [signatures](configuration.md#monitoring) and source of each threshold. Link calibration inputs and output where used. | Pending | | | | |
| Each signature raises an [alert](../../../docs/concepts/monitoring.md#alerts) when its conditions first hold and none while they do not | Pending | | | | |
| Expected [revision](configuration.md#directory) serving and reload status if applicable | Pending | | | | |
| Operator can sign in to the [portal](telemetry.md#operator-portal) and open both messages, firewall results, message types and alerts. Refresh adds no events. | Pending | | | | |
| Fresh [traces and metrics](telemetry.md#traces) at each destination and read-only [event access](telemetry.md#events) | Pending | | | | |
| [Recurring review](background-jobs.md#recurring-review) confirmed on the platform with its next run time, if accepted | Pending | | | | |
| [Reminder](background-jobs.md#resume-after-a-pause) confirmed with its due time if setup paused | Pending | | | | |

Report the verified stage (Connected, Collecting evidence, Inferring message
types or Monitoring). Mark setup complete only when all applicable checks pass.

## Installation record

Keep this record in the checklist. Link existing evidence and explain
skipped checks. Omit keys, passwords and Sessions.

```text
Mode:        <shadow mode | full enforcement>
Added:       <each thing you added, and where it runs>
Endpoint:    <the endpoint Client Agents use>
Norms:       <the norms sharness holds messages to, and where their files are>
Signatures:  <which signatures monitoring uses and which need review>
Jobs:        <job links, status and next review or reminder>
Portal:      <sign-in URL and link to the verified exchange>
Telemetry:   <additional destinations, if any>
Credentials: <where each key and password is kept>
Tests:       <checks passed, failed or skipped>
Not checked: <what this mode does not record or hold to the norms>
Test data:   <what the tests left: messages in the events, the test agent>
To undo:     <the steps that undo the change>
```
