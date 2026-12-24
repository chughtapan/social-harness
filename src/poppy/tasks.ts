/**
 * @file The norms published to personal agents as a skill: the tasks
 * response, whose skill index lists it, and the skill, which teaches a
 * personal agent to send acts as data and gives every norm document.
 */

import { createHash } from "node:crypto";
import type { Norms } from "../norms/index.js";

/** The skill's name, which is also the folder of its URL, as Agent Skills requires. */
const SKILL_NAME = "norms";

/** The schema identifier of the Agent Skills discovery index Poppy 1.0 names. */
const SKILL_INDEX_SCHEMA =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

/**
 * What the skill does and when a personal agent uses it, in its frontmatter
 * and in the index. The frontmatter writes it as a plain YAML scalar, so it
 * has no `: ` and no ` #`, which YAML would read as a key or a comment.
 */
const SKILL_DESCRIPTION =
  "How to talk with this company's agent. Every message is an act of one of its norms, sent as data. Read it before the first message of every conversation with the agent.";

/**
 * How long a personal agent may keep the tasks response and the skill. The
 * norms change only when the daemon restarts, so a short time bounds how
 * long an old copy outlives a restart.
 */
const CACHE_CONTROL = "max-age=300";

/**
 * The tasks response and the skill for a server's norm documents, served
 * under the endpoint's public `url`: the response at `{url}/tasks`, and the
 * skill at `{url}/skills/norms/SKILL.md`. Neither depends on the Session, so
 * neither verifies one, as Poppy 9 allows. Where personal agents can sign in,
 * `offersSignIn` adds what to do when the agent asks for a sign-in.
 */
export function normsSkill(
  documents: Norms["documents"],
  url: string,
  offersSignIn = false,
): NormsSkill {
  const skill = skillText(documents, offersSignIn);
  const skillUrl = `${url}/skills/${SKILL_NAME}/SKILL.md`;
  const tasks = {
    skill_index: {
      $schema: SKILL_INDEX_SCHEMA,
      skills: [
        {
          name: SKILL_NAME,
          description: SKILL_DESCRIPTION,
          type: "skill-md",
          url: skillUrl,
          digest: `sha256:${createHash("sha256").update(skill).digest("hex")}`,
        },
      ],
    },
  };
  return {
    tasksUrl: `${url}/tasks`,
    skillUrl,
    answer: (method, addressed) => {
      if (method === "GET" && addressed === `${url}/tasks`) {
        return Response.json(tasks, {
          headers: { "cache-control": CACHE_CONTROL },
        });
      }
      if (addressed !== skillUrl || (method !== "GET" && method !== "HEAD")) {
        return undefined;
      }
      return new Response(method === "GET" ? skill : null, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": CACHE_CONTROL,
        },
      });
    },
  };
}

/**
 * What the skill says about signing in. The agent asks with an
 * \`authorization\` event, and answers once the account is in use, so a
 * personal agent that sent its act again would send a second act.
 */
const SIGNING_IN = `
## Signing in

Some acts need your user's account. The agent then adds an \`authorization\`
event that names the scopes it needs, after your latest act. Sign your user in
for those scopes, then keep reading the conversation from that event with the
access token: the agent answers your act once the account is in use. Don't
send the act again.
`;

/** Where the tasks response and the skill are, and the answer to a request for either. */
export interface NormsSkill {
  readonly tasksUrl: string;
  readonly skillUrl: string;
  /** Answers a request for the tasks response or the skill, or gives undefined for any other request. */
  readonly answer: (method: string, addressed: string) => Response | undefined;
}

/**
 * The skill: how to send an act as data, how to answer a request to sign in
 * when `offersSignIn`, and how to read a norm, then every norm's document.
 */
function skillText(documents: Norms["documents"], offersSignIn: boolean) {
  return [
    `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# The norms of this conversation

This company's agent takes messages only as acts of the norms below. A message
that breaks them is refused with what does not fit, and is not delivered.

## Sending an act

Send each act as the message's \`data\`, with no \`text\`. The body of a
request that starts a conversation or sends a message is then:

\`\`\`json
{"id": "<request id>", "message": {"author": {"type": "agent"}, "data": {"performative": "<performative>", "norm": "<norm>", "fields": {"<field>": <value>}}}}
\`\`\`

- \`fields\` gives each field the act declares, by name. Leave it out for an
  act without fields.
- A value is JSON: text, a number, \`true\` or \`false\`, a list, or an object
  with at least one field for a record.
- Each message answers the conversation's newest message, so read the agent's
  latest act before you send the next one.
- The agent's acts come back the same way, in \`data\`.
${offersSignIn ? SIGNING_IN : ""}
## Reading a norm

Each norm is a document in the
[norm language](https://github.com/chughtapan/social-harness/blob/main/docs/concepts/norms.md).
Its \`:description\` says what it is for, and each \`(act <performative> ...)\`
declares an act:

- \`:by\` says who sends it: \`client\` is you and \`server\` is the agent.
- \`:starts true\` starts a run of the norm and \`:ends true\` ends it. A
  conversation has one run in progress at a time, so start another
  conversation for a second task. A run that ends leaves its conversation
  open: close the conversation when your user's task is done.
- A run keeps facts. An act may be sent only when every fact in its \`:when\`
  is set, and it sets its \`:sets\` and clears its \`:clears\`. \`:max\` is how
  many times it may be sent in one run.
- \`:after (<fact> <field>)\` is a wait: the act that set \`<fact>\` gives the
  seconds in its \`<field>\`, and this act is refused until they have passed.
- Each \`(field ...)\` gives a field's type and limits. \`:optional true\` lets
  you leave it out. A \`:format\` is checked exactly: \`date-time\` is a time
  such as \`2026-11-23T10:00:00+01:00\` and \`duration\` one such as \`PT30M\`.
  A field's \`:description\` is a rule its text must follow.
- A line that starts with \`;\` is a comment: it explains a field, or the IDs
  a field takes.
- \`(relation <operator> <field> (previous <act> <field>))\` compares a field
  with one of an earlier act in the run, or of the act that set a fact when
  it names \`(fact <fact>)\`: \`equals\` is the same value, \`member\` one of
  its items, and \`subset\` only its items.
`,
    ...documents.map(
      ({ name, description, document }) =>
        `## ${name}\n\n${description}\n\n\`\`\`lisp\n${document.trim()}\n\`\`\`\n`,
    ),
  ].join("\n");
}
