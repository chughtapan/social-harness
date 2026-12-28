# Check field descriptions

Write each [text rule](../../setup/sections/norms.md#text-rules) as a
constraint on the value an agent sends. The decision provider must be able to
check the value from its description alone. Note what the text rule
cannot establish, such as whether the sender already gave that information.

Replay means checking saved messages against a candidate. Label any
messages you reconstruct as examples. Use the workspace's replay tool
or an isolated trial with the configured firewall.
If neither is available, validate the configuration and report the gap.

## Label the development messages

Use all development messages, including blocked messages and retries.
Keep reserved tasks separate. Before looking at judgments, use
the policy and the norm to label which values belong in each field.
Set ambiguous cases aside. Keep an example of every valid use, even if
only one conversation shows it.

## Check what the field requires

Define the category before giving examples. Try a valid value the rule
doesn’t name. If “a diagnostic check on the customer’s phone” lists
signal strength as an example, try checking available storage.
Omit one optional detail at a time and check that the rest still passes.

Identify who can say what at this step. “Please move the meeting to noon”,
“I can move it to noon” and “I’ve moved it to noon” describe the same
change. Only the second offers to make it.

Distinguish required content from details that may accompany it. For
example, a meeting norm could permit these exchanges.

- A reason for reconsideration can stand alone or accompany a request,
  including a fallback for the same decision. Unrelated work needs its
  own request.
- A field for questions and choices can ask “Would Monday or Tuesday
  work?” A question that also reports findings or explains a policy
  goes beyond that permission, even within one item.
- A proposal can ask the recipient to confirm. Asking for information
  still needed to make the proposal belongs to an earlier step.

## Try the replies

Try each offered choice in the reply. Check that the norm permits it
and that it has the intended effect. Put a refusal in a message type
meant for accepting an invitation. The firewall should block that message.
Check that the recipient can still decline through another message type.
Report any gap outside the requested changes.

## Try misplaced values

Try saved values from the other agent and nearby steps in each field,
including optional ones. Put a string in a one-item list or take a list
item as a string where needed. Keep the full text. Add a misplaced
request to a valid explanation. In a list, try the same request as a
separate item and inside a valid item. Check for legitimate overlap
before labeling a value misplaced.

## Replay under matching conditions

Start with the existing norm when available. Keep the decision provider’s
configuration, request format and value encoding fixed. Send the full list even
when the text rule applies to each item. For a record, describe the contents
on the record field. If the decision provider sees other fields, check whether
changing them affects the judgment. Record decision provider errors separately.

When replaying through the firewall, restore the state before each
attempt. A different result for one message can prevent a later message
from reaching the text rules. Record shape and sequence failures separately.

## Compare wordings

Use [Fork-and-Flush](../SKILL.md#4-improve-the-norm-with-fork-and-flush)
to compare candidates. Change one field per comparison. Leave working
descriptions alone. Try a short definition, then add the closest valid
and invalid examples. For a list, describe one item. It can give just one detail
of a larger plan or a whole step and its reason.

> A reason to reschedule, such as when the invitation arrived, a change
> of plans or another time the guest can offer. “I can meet after three”
> and “My train is late. Can we move the meeting?” qualify. “Please
> reschedule” alone gives no reason.

While drafting, try a few hard cases. Include valid messages the
firewall blocked and invalid messages it allowed. Try parts of a value
to locate the problem, then retry the full value. If the firewall allows
a request in an offer, name the sender and the step in the description.

Count these checks against the time, request and cost limits. Only a
comparison on the full development set counts as an evaluation.

## Check complete messages

Evaluate each candidate on the same development messages. Reuse
judgments when the inputs match. Compare gains and losses on saved
messages and on the same values in the wrong fields. The firewall may
allow more retries while still blocking every attempt at one task.
Find and address these gaps first.

When two wordings make different mistakes, try a third on both sets of
failures. Use invented examples to break ties.

Reserve enough checks to fix regressions and replay complete messages,
including unchanged fields. Check every field that has a text rule.
Evaluate the combination as a candidate before
[selection](../SKILL.md#5-choose-the-best-candidate).

If the decision provider’s judgments vary, repeat close checks
independently when the budget permits. Report the variation, remaining
errors and counts by field and whole message. Separate uncertain blocks
from violations when possible.

## Compare disclosures

When you can change the structure and two candidates preserve the
required outcomes, prefer the one with fewer places to send arbitrary
text.

Count each field path once per message type. Include optional and
nested fields. Count a list item once per path. A length limit or text
rule still leaves room for arbitrary text. Exclude checked formats,
fixed choices and values restricted to earlier messages.

When a field disappears, compare what each agent disclosed on tasks
that succeeded under both candidates. Moving several values into a
single catch-all field counts as no reduction.
