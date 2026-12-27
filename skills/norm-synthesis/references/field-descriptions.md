# Check field descriptions

Write each [text rule](../../setup/references/norms.md#text-rules) as a constraint
on the value an agent sends. Make it possible to judge the value from its
description alone. Record requirements the check cannot establish, such
as whether a fact is new.

Replay means checking saved messages against a candidate. Use the
workspace's replay tool if available. Otherwise use an isolated trial
with the configured firewall. If neither is available, validate the norm
and report which checks remain unverified.

## Build the comparison

Use every saved attempt supplied for revision, including blocked messages
and retries. If the workspace provides a separate evaluation set, leave
it untouched. Otherwise use the full set for development and report
that limitation. Before looking at judgments, use the policy and the
norm to label which values belong in each field. Set ambiguous cases aside.

Group values by what the sender contributes. A single conversation can
be the only example of a valid use. For instance, the timing of an
invitation, a change of plans and an offer of another time can each
give a reason to reschedule a meeting. Keep an example of each.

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

For each field, including optional ones, find the closest mistakes an
agent could make. Try the saved values from that other role or step.
Put a string in a one-item list or take a list item as a string where
needed. Keep the full text, especially when a long explanation ends
in a request. Check a list with one misplaced item near the end.

## Compare wordings

Start with the existing norm when available. Replay the same values and
probes for each wording. Match the trial's provider request, including
the model, threshold, context and value encoding. Send the full list
even when the rule applies to each item. Reuse results for identical requests.
Keep provider errors separate from judgments.

When replaying through the firewall, restore the state before each
attempt. A different decision on one turn can prevent a later turn from
reaching the text rules. Record shape and sequence failures separately.

Change one field per comparison. Run independent comparisons in parallel.
Leave working descriptions alone. Try a short definition, then add the
closest valid and invalid examples. For a list, describe one item. It
can be just one detail of a larger proposal.

> A reason to reschedule, such as when the invitation arrived, a change
> of plans or another time the guest can offer. “I can meet after three”
> and “My train is late. Can we move the meeting?” qualify. “Please
> reschedule” alone gives no reason.

If one group of valid values fails, name the missing use in the
definition. If an exclusion blocks valid messages, narrow it to the
specific mistake. Recheck every group, including those that passed.

## Select a candidate

Compare gains and losses per field. Keep the best wording on saved
attempts and the same values in the wrong fields. Use invented examples
to break ties. If one exposes a real gap, try to close it without losing
a correct decision on the saved values. Report any tradeoff that remains.

Reserve enough checks to combine the winning descriptions and replay
every complete message, including unchanged fields. Every applicable
field must pass. A gain in one field can hide a loss in another.

Freeze the whole norm before evaluating it on any separate conversations.
Report counts by field and whole message, including remaining errors.
Count only judgments you can observe. Separate uncertain blocks from
violations when possible.
