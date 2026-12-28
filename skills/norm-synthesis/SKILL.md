---
name: norm-synthesis
description: Design Social Harness norms for a business, improve field descriptions and test them with recorded customer requests.
---

# Norm synthesis

Design the norm around the business's constraints and preferences. Use recorded customer requests to test it.

For a change limited to field descriptions, keep the rest of the norm intact. Follow [Check field descriptions](references/field-descriptions.md) in place of step 2. If you have only saved messages, stop after replay and report task completion as unverified.

## Inputs

Start with the service policy, any existing norm, the recorded requests and the workspace's trial setup. Identify what the business requires of each agent and how it ranks acceptable outcomes. Record your assumptions and stay within the trial budget.

For trace-collection runs, read `run.json`. Match the target repository and revision. The saved IntellAgent event describes intent and its execution records what reached the target. In older files, treat request, goal and success as proposal metadata. Credit only decisions supported by delivered turns, tool evidence or resulting state.

Plain conversations support drafting. Replay needs structured messages. If you turn plain text into candidate messages, label them as examples you wrote.

For a live trial, use the service agent's normal instructions and tools in an isolated environment. Give the customer agent only the goal and facts the customer would know.

## Outputs

Choose a fresh output directory. Save each candidate as `<candidate>/norms/<name>.lisp`, one file per norm. Before evaluating a candidate, run `sharness validate-config <candidate>` or `node dist/main.js validate-config <candidate>` in a built checkout. Verify the output names every candidate norm.

Keep one study record. Link each candidate to its source turns, version and results. For live trials, record each customer's goal, success criteria and evidence for the outcomes with and without the firewall. Count delivered messages and blocked attempts separately.

## Process

1. Separate any tasks reserved for evaluation from the development data. When drafting a new norm, reserve whole tasks yourself if none were set aside and you have enough examples. For a description change, use all attempts supplied for revision. If no independent tasks remain, say so.

   Read the development traces. Identify user goals, choices, information exchanged and outcomes. Check the service policy before treating earlier behavior as correct.

2. Draft for coverage first. Decide what each agent knows when it sends a message and what the recipient needs to act. Let the sender supply known details together. Leave room for information the sender learns later. Put a short Lisp comment on each message type an agent might confuse with another. Explain when to use it and how to recover if an expected reply never arrives.

   Walk through an ordinary exchange, a declined request and a retry after a block. Check who can send the next message and how the conversation ends under the trial's turn rules. Give messages with different permissions separate types. Use facts and preconditions for order and `:max-per-instance` to bound repetition. Check who can reset a limit by starting another instance.

   Use the [norm language](../setup/sections/norms.md) for types, formats, bounds and comparisons. Describe what belongs in each free-form text field. [Check field descriptions](references/field-descriptions.md) before the next trial.

   Use names and references both agents can discover through their interfaces. Keep evaluator-only database keys and invented ID mappings out of agent inputs.

3. Establish the baseline for each trial task. Reuse a direct trace when it records the outcome and matches the customer's goal and knowledge, initial service state and policy. Otherwise run the service agent through its normal interface. Start the firewall trial from an independent copy of the same initial state with the same agent configurations. Let each conversation unfold independently. If a comparable baseline is unavailable, mark the comparison unverified.

4. Use the trial runner or [configure an isolated server](../setup/sections/configuration.md) with the candidate. For a norms-only trial set `SHARNESS_PLAIN_TEXT=false`. Text rules need a configured decision provider. Keep the same provider settings across candidates.

   Connect the customer agent as client and the service agent as server. Each side reads the server's norms and writes its own messages. Only the sender sees block feedback and chooses whether to try again. The evaluator observes without translating messages, feeding answers, or choosing either party's next move.

   For MCP trials, each agent reads the norms with `read_skill` and sends messages with `send_message`. The server agent calls `read_events` without a cursor before the client sends its first message. The client can start reading from the cursor returned by its first send. Each agent resumes from its own read cursor.

5. Grade each pair as soon as its evidence is saved. Use the benchmark's grader when available. Otherwise give an independent grader the criteria and both trajectories. Save the verdict and supporting evidence for each pair. On a grading error or restart, retry grading from the saved evidence while other trials continue. Mark missing comparisons unverified.

   Record what the customer learned from delivered messages and what the service actually changed. Mark each outcome preserved, lost, gained, or missed in both. Check whether the service handled each request as the business requires. A policy-required refusal or handoff can satisfy a task. For a price inquiry, inspect what the customer understood each amount to cover. For a booking, compare the agreed service, time and price with the saved appointment.

   Preserve sender-side refusals, delivered turns, relevant service tool activity and resulting state with private values redacted.

6. When a task stalls or a candidate loses a completed task, find the first decision or missing information that prevented progress. Attribute the failure to the norm, an agent, a service tool or the test setup when evidence permits.

   Use missed outcomes to propose focused changes. Test independent changes in parallel from the same starting norm and record which outcomes each gains or loses. Test the combined candidate against the same criteria.

   If you can change the message structure, minimize free-form string fields once the candidate preserves the required outcomes. Record the count for each candidate. Count each field path per message type where the sender can introduce arbitrary text, including optional fields, nested fields and string list items (once per path). Length limits and prose guidance still count. Exclude validated formats, fixed choices and fields restricted to previously supplied values. Combining several values into one generic text field does not qualify as a reduction.

   Apply each change and repeat steps 3 to 5 on the development tasks while the evidence suggests an improvement and the budget permits. Choose the best measured candidate against the original constraints. Freeze it before evaluating the reserved tasks. If a result informs another revision, count that task as development data. Claim coverage only for decisions the agents actually reached.
