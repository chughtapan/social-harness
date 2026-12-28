# Compare live trials

Use an isolated environment within the operator’s approved limits.
For each task, record the customer’s goal, the business’s criteria for
success and the evidence needed to decide whether they were met.

## Establish the baseline

Reuse a direct trace if it records the outcome and matches the customer’s
goal and knowledge, initial service state and policy. Otherwise run the
service agent through its normal interface without the firewall. Keep
its usual instructions and tools. Give the customer agent only its goal
and facts the customer would know.

Start the firewall trial from an independent copy of the same initial
state with the same agent configurations. Let the conversations unfold
independently. Mark a missing or incomparable baseline unverified.

## Run the candidate

Use the trial runner or [configure an isolated server](../../setup/sections/configuration.md)
with the validated candidate. Set `SHARNESS_PLAIN_TEXT=false` for a
norms-only trial. Text rules require a decision provider. Keep its settings
fixed across candidates.

Connect the customer’s Client Agent and the business’s Server Agent.
Each reads the server’s norms and writes its own messages. Only the
sender sees [block feedback](../../../docs/concepts/firewall.md#blocked-messages)
and chooses whether to retry. Observe without translating messages,
supplying answers or choosing either agent’s next move.

For [MCP](../../../docs/adapters/mcp.md), each agent reads the norms
with `read_skill` and sends with `send_message`. The Server Agent calls
`read_events` without a cursor before the first client message. The Client
Agent can start reading from the cursor returned by its first send.
Each agent resumes from its own read cursor.

## Grade each pair

Save delivered turns, blocked attempts and feedback, relevant service
tool activity and resulting state. Redact private values. Count delivered
messages and blocked attempts separately.

As soon as the evidence is saved, use the benchmark’s grader if available.
Otherwise give an independent grader the criteria and both trajectories.
Save the judgment and supporting evidence. On a grading error or restart,
retry grading from the saved evidence while other trials continue.
Mark missing comparisons unverified.

Check what the customer learned and what the service changed. For a
price inquiry, check what the customer understood each amount to cover.
For a booking, compare the agreed service, time and price with the saved
appointment. Record whether the firewall trial preserved, lost or gained
the outcome, or both trials missed it.
