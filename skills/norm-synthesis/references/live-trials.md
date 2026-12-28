# Compare live trials

For each task, record the customer’s goal, the business’s criteria for
success and the evidence needed to decide whether they were met.

## Match the trials

Compare the same request with and without the firewall. Start each trial
from an independent copy of the same service state. Keep the policy,
agent instructions and tools fixed. Give the customer’s agent only its
goal and facts the customer would know. Reuse a recorded baseline if
it matches these conditions and shows the outcome.

For a norms-only trial, check that every message must follow one of the
candidate’s norms. Keep decision provider settings fixed across candidates.

Let each conversation unfold independently. The agents write their own
messages. Only the sender sees [block feedback](../../../docs/concepts/firewall.md#blocked-messages)
and decides whether to retry. Observe without translating messages,
supplying answers or choosing either agent’s next move.

## Grade each pair

Save delivered turns, blocked attempts and feedback, relevant service
tool activity and resulting state. Redact private values. Count delivered
messages and blocked attempts separately.

Grade each pair as soon as the evidence is saved. Use the benchmark’s
grader if available. Otherwise give an independent grader the criteria
and the evidence from both trials. Retry failed grading from the saved
evidence. Mark missing or incomparable results unverified.

Check what the customer learned and what the service changed. For a
price inquiry, check what the customer understood each amount to cover.
For a booking, compare the agreed service, time and price with the saved
appointment. Record whether the firewall trial preserved, lost or gained
the outcome, or both trials missed it. Cite the evidence for each judgment.
