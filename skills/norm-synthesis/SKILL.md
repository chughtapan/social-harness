---
name: norm-synthesis
description: Mine candidate Social Harness norms from recorded agent interactions and evaluate whether independent customer and service agents can use them to complete real tasks through the firewall.
---

# Norm synthesis

Give this skill recorded conversations. It drafts Social Harness norms from those traces and tests whether customers can still complete the same tasks through the firewall.

## Inputs

For trace-collection runs, read run.json. Its saved IntellAgent event describes intent and its execution records what reached the target. In older files, treat request, goal and success as proposal metadata. Credit only decisions supported by delivered turns, tool evidence or resulting state.

Use the existing conversation and tool traces, the service agent's instructions and normal tools, its isolated test environment, and the Social Harness checkout. A customer agent can be a fresh model conversation acting for the guest. Give it the guest's goal and the facts the guest would actually know.

## Outputs

Keep candidate Lisp documents and a single study record. For each candidate, record the source conversations and turns, the norm version tested, the customer's goal and observable success criteria, the baseline outcome through the service's normal interface, and the outcome through the firewall. Link evidence for both. Report which user decisions were exercised and which remain open.

## Process

1. Read the traces. Identify user goals, choices, information exchanged and outcomes. Check the applicable service policy before treating earlier behavior as correct. Reserve related tasks for evaluation before drafting. If the data is too sparse for a held-out case, record that limitation.

2. Draft for coverage first. Add a short Lisp comment beside acts that agents could confuse. Explain when to choose each act and how to recover if an expected reply never arrives, using only facts visible to that agent. If a trace suggests unclear wording, test a comment-only revision with fresh agents before attributing the failure to the documentation.

   Use missed outcomes in the direct-versus-firewall comparison to propose focused changes. Test independent changes in parallel from the same starting norm and record which outcomes each gains or loses. If you combine changes, test the combination against the same criteria.

   To try [Fork-and-Flush](https://arxiv.org/abs/2610.07447), set checkpoints in advance. At each checkpoint, start fresh sessions from separate copies of the best workspace so far. Include development results and leave out chat history and held-out tasks.

   Give each session the same goal, constraints, development tasks and number of trials. Record all results in the study. Reserve at least one more trial for the session with the best result under those constraints to continue alone. Keep the previous best norm if no revision improves it.

   Once a candidate preserves the required outcomes, minimize its free-form string fields and rerun those checks. Record the count for each candidate: count each field path per act where the sender can introduce arbitrary text, including optional fields, nested fields and string list items (once per path). Length limits and prose guidance still count. Exclude validated formats, fixed choices and fields restricted to previously supplied values. Combining several values into one generic text field does not qualify as a reduction.

   Give every string field a `:description` stating exactly what the sender may put there, even when the string has a validated format. For lists of strings, describe each allowed item on the list field. Describe nested strings in the enclosing record description.

   For each required field, establish how the sender learns its value and how the recipient understands it at that turn. Use customer-visible service names or references obtained in the interaction. If the two parties need a shared reference, make its discovery possible through their actual interfaces. Keep evaluator-only database keys and invented ID mappings out of agent inputs.

3. Establish the baseline for each evaluation task. Reuse an existing direct trace when the guest goal, guest knowledge, starting service state, and policy match and the trace records the outcome. Otherwise run the actual service agent through its normal interface. Start the firewall trial from an independent copy of the same initial state with the same agent configurations. Let each conversation unfold independently. If a comparable baseline is unavailable, mark the comparison unverified.

4. Compile and publish the candidate on a fresh test `sharness`. Use the repository's norm language and messaging contract in `docs/norms.md` and `docs/spec.md`. Connect an independent customer agent as client and the actual service agent as server. For the salon, run the receptionist's own agent loop with its normal salon tools and isolated state. Each side reads the published norms with `read_norms`, authors its own acts, sends with `send_message`, and reads peer messages with `receive_messages`. Transport may forward messages verbatim. Only the sender sees refusal feedback and chooses whether to try again. The evaluator observes without translating acts, feeding answers, or choosing either party's next move.

5. Compare the two runs against each success criterion. As soon as a trial saves its evidence, the runner gives an independent grading agent the task criteria and both trajectories. The agent cites delivered turns or state evidence for each paired verdict and marks missing comparisons unverified. The runner saves its verdict. A trial is complete when both are saved. On a grading error or restart, retry grading from the saved evidence while other trials continue.

   Record what the customer learned from delivered messages and what the service actually changed. Mark each outcome preserved, lost, gained, or missed in both. Judge correctness against the guest's goal and current policy. A loss is a candidate regression; inspect the first divergence before attributing it to the norm. For a price inquiry, inspect what the customer understood each amount to cover. For a booking, compare the agreed service, time and price with the saved appointment. A policy-required refusal or handoff can satisfy a task.

   Preserve sender-side refusals, delivered turns, relevant service tool activity and resulting state with private values redacted.

6. When a task stalls, identify the first decision or missing information that prevented progress. Attribute the failure to the norm, an agent, a service tool or the test setup when evidence permits.

   After each development round, use the current norm, paired trajectories and grades to choose the next change yourself. Repeat steps 2 to 5 while the evidence suggests a way to recover a missed outcome or remove a free-form field without losing coverage. Keep the best tested revision, then freeze it and evaluate it on a fresh held-out task. If a held-out result informed another revision, use a different task for its evaluation. Report successes, failures and blocked attempts separately. Claim coverage only for decisions the agents actually reached.
