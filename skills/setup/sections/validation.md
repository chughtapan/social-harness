# Post-install validation

Keep one durable checklist per deployment in the operator's workspace
outside the checkout. Record the target, endpoint, mode, agreed agent
and model, approved data, limits, decisions, exclusions and undo steps.
Copy the table below. Split each row as needed per route, destination
or check. Every row needs a status, evidence link or ID, serving revision,
verification time and outstanding action.

Use Pending, Running, Passed, Blocked, Failed or Not applicable. Give a
specific reason for Not applicable. Reserve that status for checks outside
the confirmed scope. A missing provider, specialist, dashboard or scheduler
does not remove a required capability. Missing dependencies or unavailable
evidence are Blocked. Mark unexpected outcomes Failed. Reopen affected
rows after changes. Never credit replay or isolated results as live proof.

| Check and required observation | Status | Evidence | Revision | Time | Next action |
| --- | --- | --- | --- | --- | --- |
| Integration — confirm the intended agent, provider and model handled a fresh agreed request. Compare the actual reply or state change with the expected outcome. | Pending | | | | |
| Coverage — exercise every agreed route, authentication and delivery. Record exclusions. Run the applicable [PAP checks](connection.md#check-pap-delivery) or [MCP checks](hosting.md#verify-the-connection). | Pending | | | | |
| Shadow — compare both original turns with the copies. Verify unchanged delivery independently of firewall results. Check outages only with explicit approval and restore service afterwards. | Pending | | | | |
| Evidence — locate approved conversations and any isolated collection output separately. | Pending | | | | |
| Norms — match selected names and files to the serving revision and synthesis study. | Pending | | | | |
| Inference — find a fresh stored classification for each delivered plain-text side. Require a fresh expected match with eligible types. An empty result alone does not prove a provider call. Verify declared types separately. | Pending | | | | |
| Signatures — verify approved files and threshold sources. Locate matches, nonmatches and an observed crossing with signature, reason and conversation. Use an authorized isolated environment for unsafe checks and label that evidence. | Pending | | | | |
| Configuration — compare intended and serving revisions and inspect reload status. | Pending | | | | |
| Dashboard — as an authorized viewer, navigate from counts to both turns, results, types and applicable alerts. Refresh and verify no duplicate events. | Pending | | | | |
| Telemetry — confirm fresh traces and metrics at each destination and read-only access to recorded events. | Pending | | | | |
| Background — link the initial run, any authorized schedule and any required reminder. Check status and next run. | Pending | | | | |

Report Connected after verified delivery and capture, Collecting evidence
while awaiting examples, Inferring types after fresh results and Monitoring
after verified signatures. Use Validated only when all applicable checks
pass. State open items at every stage. During setup fix or undo failed
integration changes. During verification alone report findings without
changing the deployment.
