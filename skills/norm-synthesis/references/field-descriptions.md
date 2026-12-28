# Check field descriptions

Write each [text rule](../../setup/sections/norms.md#text-rules) as a
constraint on the value an agent sends. A reader should be able to judge
the value from its description alone. Record requirements the check
cannot establish, such as whether a fact is new.

Replay means checking saved messages against a candidate. Use the
workspace's replay tool or an isolated trial with the configured firewall.
If neither is available, validate the norm and report what remains unverified.

## Label the saved attempts

Include blocked messages and retries. Before looking at judgments, use
the policy and the norm to label which values belong in each field.
Set ambiguous cases aside. Keep an example of every valid use, even if
only one conversation shows it.

## Check what the field requires

If the description lists examples, omit one optional detail at a time. Check
that the value still passes.

Identify who can say what at this step. “Please move the meeting to noon”,
“I can move it to noon” and “I’ve moved it to noon” describe the same
change. Only the second offers to make it.

Distinguish required content from details that may accompany it. For
example, a meeting norm could allow these exchanges.

- A reason for reconsideration can stand alone or accompany a request,
  including a fallback for the same decision. Unrelated work needs its
  own request.
- A field for questions and choices can ask “Would Monday or Tuesday
  work?” A question that also reports findings or explains a policy
  goes beyond that permission, even within one item.
- A proposal can ask the recipient to confirm. Asking for information
  still needed to make the proposal belongs to an earlier step.

## Try the replies

Try each offered choice in the reply. Check that it passes and has the
intended effect. If a message accepts an invitation, try a refusal in
it. Check that the norm blocks it and lets the recipient decline another
way. Report any gap outside the requested changes.

## Try misplaced values

Try saved values from the other agent and nearby steps in each field,
including optional ones. Put a string in a one-item list or take a list
item as a string where needed. Keep the full text. Add a misplaced
request to a valid explanation. In a list, try the same request as a
separate item and inside a valid item. Check for legitimate overlap
before labeling a value misplaced.

## Replay under matching conditions

Start with the existing norm when available. Match the trial's provider
request, model, threshold and value encoding. Send the full list even
when the rule applies to each item. For a record, describe the contents
on the record field. If the provider sees other fields, check whether
changing them affects the judgment. Record provider errors separately.

When replaying through the firewall, restore the state before each
attempt. A different decision on one turn can prevent a later turn from
reaching the text rules. Record shape and sequence failures separately.

## Compare wordings

Use the [Fork-and-Flush rounds](../SKILL.md#3-iterate-with-fork-and-flush)
for revisions. Change one field per comparison. Leave working descriptions
alone. Try a short definition, then add the closest valid and invalid
examples. For a list, describe one item. It can give just one detail
of a larger plan or a whole step and its reason.

> A reason to reschedule, such as when the invitation arrived, a change
> of plans or another time the guest can offer. “I can meet after three”
> and “My train is late. Can we move the meeting?” qualify. “Please
> reschedule” alone gives no reason.

Compare alternatives first on a small set of hard cases. Include false
blocks, false approvals and similar values that passed. To find what
caused a block, try parts of the value separately. Recheck the original
in full. If a customer request passes as an offer, name the sender and
the step in the description.

## Check complete messages

Replay the finalists on the same full set for each field. Reuse identical
judgments during the search. Compare gains and losses on saved attempts
and the same values in the wrong fields. More retries can pass while
every attempt at one task still fails. Find and address these gaps first.
When two wordings make different mistakes, try a third on both sets of
failures. Use invented examples to break ties.

Reserve enough checks to fix regressions and replay complete messages,
including unchanged fields. Every applicable field must pass. Evaluate
the combination as a candidate before [selection](../SKILL.md#4-select-and-report).

If the provider can give different answers, repeat close decisions
independently when the budget permits. Report the variation, remaining
errors and counts by field and whole message. Separate uncertain blocks
from violations when possible.
