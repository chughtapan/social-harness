---
name: docs
description: |
  Write, review, and maintain Social Harness documentation. Covers reader
  purpose, system descriptions, organization, and distillation.
  Load before editing documentation or flow diagrams.
---

# Documentation

Write documentation that helps readers learn, complete tasks, find precise
answers, or understand the system. This guide records the owner's writing
preferences and the repository's publishing conventions. Refine it as we
review documents together. `AGENTS.md` defines documentation authority.

## Choose the reader's purpose

[Diátaxis](https://diataxis.fr/compass/) distinguishes two dimensions: learning
or working, and action or knowledge. Choose the reader's need before choosing
the document's structure.

| Reader needs | While learning | While working |
| --- | --- | --- |
| Practical action | Tutorial: learn through a guided exercise | How-to guide: accomplish a real task |
| Knowledge | Explanation: understand concepts and relationships | Reference: find precise facts |

- [Reference](https://diataxis.fr/reference/) supports lookup during work.
  Organize facts by the contract or interface they describe. Use consistent
  names and structures so readers can find exact behavior, bounds, defaults,
  and failures without reading the page from the beginning.
- [Explanation](https://diataxis.fr/explanation/) develops understanding of a
  bounded subject. Connect concepts, assumptions, constraints, and
  consequences. Explain why a property matters or a design works. Link to
  decision evidence where it helps, while keeping investigation history in
  its owning record.

Use these forms where readers need them. A short definition or example can
orient a reference reader. Move a sustained lesson or discussion to its own
page when it interrupts that purpose. Create pages for actual needs rather
than four pages for every feature.

Setup instructions live in `skills/`, for an agent to follow.

## Choose the source of truth

Maintain specifications by hand, one level above the implementation. Describe
the participants, exchanges and guarantees so a reader can predict an
interaction and judge a different implementation without opening code.
Introduce concepts before identifiers. Cut function names, internal objects,
storage layouts and execution steps that add no contract.

Match precision to the contract. A format another program parses needs exact
fields and validation rules. An evolving architecture may establish responsibilities
before mechanisms. Keep the assumptions and failure conditions that limit a
guarantee, and state unresolved choices. A discrepancy in code requires a
decision before the specification changes.

Give each layer one coherent contract. Identify what it receives, what it
guarantees, what it returns, and what its callers must handle. Assign each
guarantee to one layer and link to that owner from other specifications. Use
the same responsibility boundaries in specifications and code. A disagreement
between them needs a design decision, not another explanation. Organize around
those responsibilities rather than reproducing the current file tree.
Keep a module's behavior and representation together when readers need both
to understand or implement it. A cross-reference can expose coupling: another
module should rely on the public input and output contract, not follow links
into its protocol or storage machinery. Audit that dependency before adding
another link or creating a smaller page.

Derive types, validators, and language bindings from the declarations and
schemas that own an API wherever they would otherwise repeat the same
contract. Polish JSDoc prose with the same care as a hand-written page.
Keep export inventories and copied signatures out of hand-written specs.

## Review comments by location

Put each fact where the reader needs it. Skip a comment when the code
already answers the question and the checks allow it.

| Location | Include |
| --- | --- |
| `@file` | State the file’s responsibility in one sentence. For an index, name the module’s role. For a test, name the behavior under test. |
| Public type or schema | Explain the concept or invariant the type cannot express. |
| Service method, function or public overload | State the caller’s obligations and observable effects, including failures and resource lifetime when relevant. |
| Field or parameter | Explain meaning the type leaves unclear. For a timestamp, name the event and clock. For an optional field, explain omission. |
| Private helper or inline comment | Explain the invariant a maintainer could accidentally break. |

For example, `conversations/index.ts` records conversation changes and filters
events for each participant. The visibility rule for blocked messages belongs
on the event contract. Link to the owning specification for protocol guarantees.

Distinguish what an author asserts from what a signature proves. Describe
permissions by current authority. For a notification, say whether it carries
work or tells the subscriber to read saved work.

Read the code once with comments hidden. Assume the reader knows the README,
has followed the parent and local `index.ts` files, and can inspect callers
and callees. Restore only what the reader still needs from this module.
Check generated Reference pages separately. Readers there see the signature
without the implementation.

Explain non-obvious invariants in the present tense.
Bugfix rationale, investigation outcomes, failed approaches, and change
history belong in issues, PR descriptions, and commit messages. Cut file tours,
inventories and narration. Flag exceptions that contradict the contract
instead of explaining them away.

## Compose for the reader

Begin each document with a topic sentence that establishes its subject or
practical outcome. Develop it at the level and in the order the reader's
purpose requires. Introduce a card before its fields, authentication before
its signature profile, and a task before its commands.
The [MCP introduction](https://modelcontextprotocol.io/docs/getting-started/intro)
provides an example of moving from a definition to concrete uses and reader
paths.

For a specification or system description, begin with the system's goal and
scope. Then explain:

1. Inputs: what the system receives and the starting conditions it requires.
2. Outputs: what it produces, changes, or makes observable.
3. Transformation: introduce each component's responsibility, then trace how
   inputs become outputs through those components. Use a diagram when it makes
   the flow or relationships easier to understand.
4. Component detail: develop each component at the level the reader needs.
   Apply the same goal, input, and output questions within a component when
   further decomposition helps explain it.

Choose headings and depth to suit the document. A short description can answer
these questions in a paragraph. In a specification, the components describe
contractual responsibilities and required behavior. Keep observable ordering,
state changes, and failure conditions where they affect that contract.

Develop one topic per paragraph. Let its opening sentence establish that
topic and let the following sentences explain or support it. Keep related
words close together and use parallel forms for parallel ideas. These
composition principles come from
[The Elements of Style](https://www.gutenberg.org/files/37134/37134-h/37134-h.htm).
Use the installed `google-documentation-guide` for the broader documentation
guidance.

## Organize and distill

Choose an organizing principle that helps the reader navigate the subject:
tasks, input-to-output flow, a lifecycle, conceptual dependencies, or lookup
keys. As the material evolves, change that principle when it no longer fits
the reader's need. Split a section when it serves an independently useful
purpose or needs a different level of detail. Merge sections that answer the
same question. Reorder material to put prerequisites before dependent ideas.
Settle the structure before polishing sentences.

Put behavior shared by several modes before their differences. A reader who
chooses one mode should not have to read another mode's section to understand
a common result.

Apply DRY and distillation together. Give each fact one authoritative home and
link to it where readers need it. Before replacing a passage with a link,
verify that its target covers every actor and guarantee being removed.
Keep material that helps the reader
understand, act, decide, verify or satisfy a contract. Delete material with no
such use. Move it only when another document needs it. A rarely needed
recovery rule can still be essential.

Improve exposition by removing details and adjectives unnecessary for the
reader's task. Replace an unclear passage instead of adding another
explanation. Cut repeated summaries and callouts. Keep context beside the
action or example that needs it, and links that help readers continue their
task.

## Revise the prose

Choose names that carry the meaning. A precise, familiar name can replace a
paragraph of explanation. Prefer plain words and direct verbs over elaborate
phrases. Apply this care to headings, files, folders, classes, methods,
variables, and APIs as well as prose. Keep distinct concepts distinct, and
give the same concept the same name wherever readers encounter it.

Carry a concept rename through its fields, types, examples and prose. Check
neighboring layers for a name that already means something else. Describe the
responsibility that distinguishes each value before inventing another synonym.
When two fields repeat one value, question the representation before writing
an explanation for the duplication.

Read as someone arriving from the Social Harness paper. Connect its concepts
to the implemented system using consistent terms. Explain a necessary
difference where readers first encounter it. Preserve the distinction between
the paper's goals and the guarantees the implementation currently provides.

- Name the actor and use an active verb: “`sharness` refuses an expired token.”
  Address readers as “you” when giving instructions.
- State the behavior directly. Replace “What the server needs” with the
  requirement itself. In specifications, use MUST for requirements, SHOULD
  for recommendations and MAY for permissions.
- Remove catalogues of rejected designs and
  rhetorical contrasts such as “not X, not Y, but Z.” Retain a precise
  exclusion when it defines a security boundary or rejected input.
- Remove stock transitions, self-praise, inflated claims, vague qualifiers,
  and repeated assurances. State uncertainty only when the evidence leaves
  something unresolved, and identify what remains unknown.
- Prefer complete, connected sentences. Rewrite prose that relies on em
  dashes, semicolons, parenthetical asides, or fragments to join its thoughts.
  Concision means keeping useful meaning, not making every sentence short.
- Introduce precision when the reader needs it. Field names, byte limits,
  library names, and signature profiles do not belong ahead of their purpose.
  Preserve exact commands, identifiers, and protocol requirements where they
  govern an action or result.
- Define an unfamiliar term before relying on it, then use one name for it.
  Use “Social Harness” for the project and each package or executable's exact
  name for that artifact. Bold only UI labels and keyboard keys.

## Review each document and the set

Read the complete draft after editing it. Check that the opening establishes
its purpose, each section serves that purpose, and each paragraph adds
something the intended reader needs. Watch for changes of purpose within a
page, such as a setup procedure turning into a catalogue of every setting.
Rewrite awkward passages in place. Preserve the owner's edits and deliberate
cuts. Rewrite an adequate passage only to fix a concrete reader problem or an
agreed contract change. Reorganizing a document does not justify restoring cut
material or restating it under another heading.

Review a specification with the source closed. Ask the reader to identify
the actors, follow a concrete input through the system, explain the result,
and predict what happens on failure or interruption. Mark every step that
requires a code lookup, an unexplained internal term, or knowledge of this
conversation. Repair the explanation where the gap occurs.
Choose the questions and expected answers from the contract before rewriting.
Give the reader the questions and public prerequisites, and ask them to cite
the clauses supporting their answers. Keep the expected answers and the
author's explanation out of that reader's context.

Read the affected documents together. For each folder, follow the paths
readers use to learn, complete tasks, look up facts, and understand concepts.
Review the applicable guides, explanations, specifications, and source
comments together. Check that useful material has a clear home at the right
level of detail and that links help readers continue.

Review correctness separately from readability. Check implementation claims
against source and public contracts, including guarantees affected by cuts or
moves. Check numerical examples and derived limits against their defining
representation. Use the Social Harness paper to resolve questions of intent, and bring
unresolved design choices to the owner.

Before a docs PR merges, give a reader without source or session context a
task suited to the document. Have a learner complete a tutorial, a practitioner
apply a how-to guide, a reference reader find an exact answer, or an explanation
reader reason through an example. Use
[doc-coauthoring's reader test](https://github.com/anthropics/skills/blob/main/skills/doc-coauthoring/SKILL.md#stage-3-reader-testing)
to find where the draft makes them guess. Have them follow the changed paths,
including their commands and links. Fix blockers or record them as issues
linked from the PR. State who reviewed the draft, what they actually tried,
and what remains unverified. Use context the owner already supplied.

## Write a README

A README helps someone understand what they have found, decide whether it
fits their task, and begin using or changing it. Identify who arrives at this
page and what they already know. A package reader may arrive directly from
npm without seeing the repository's introduction.

For software users, establish the purpose and a concrete use before presenting
detailed choices. Show an ordinary supported interaction early, including its
result. A short example, transcript, or diagram can make the contribution of
the software clear. State the prerequisites an example assumes and link to
their setup. Call it a quickstart only when it gives a complete path to the
promised result.

Use headings that promise what their sections deliver. An installation section
provides installation instructions or clearly identified routes to them. Keep
contributor setup distinct from using a published artifact. Link to the owning
guides and reference for complete procedures and contracts. Keep enough
context on the page for its intended reader to understand the purpose and
next step.

## Site pages

Site pages have `title`, a one-sentence `description`, and `read_when` with
two to four reader situations.
Mintlify renders the title as H1, so body headings start at H2.

```yaml
---
title: Connect an agent
description: Connect your agent to a network and send its first message.
read_when:
  - You have an agent and want it on a network
  - Your agent connects but its messages do not arrive
---
```

Hand-written `.mdx` pages use root-relative site links for content the site
hosts. The `docs/*.md` pages also serve GitHub readers and can use relative
file links. Choose the folder from the
[reader's purpose](#choose-the-readers-purpose), and use the same reader purposes
in site navigation. When a page moves, update repository links and code
diagnostic URLs to its new home.

## Examples and references

Use the smallest complete example of a plausible task. State the working
directory, prerequisites, and replacements before the command. Keep names,
ports, and paths consistent. Use safe identities and obvious secret
placeholders. Prefer a supported CLI to hand-edited configuration.

Put one command in each fenced block with a language tag and no shell prompt.
Use `<angle-bracketed>` placeholders. Label partial configuration, pseudocode,
and representative output. Say what success looks like and show output when
the reader needs to compare it. Verify examples against the implementation.

Configuration references give exact names, accepted values, requiredness,
defaults, and purpose. Explain units, bounds, precedence, activation, and
interactions where they affect use. Document exit status and output streams
when scripts depend on them. Put platform and installation limits beside
the affected instructions.

## Source ownership and checks

Check site links with `pnpm -s docs:check`.

Add a diagram when it makes a relationship or invariant easier to understand.
Keep it with the explanation that owns that fact. API diagrams belong in the
owning symbol's JSDoc.
