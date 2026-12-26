/** @file Writes the norms skill that both adapters publish. */

import type { Norm } from "./norm.js";

const SKILL_NAME = "norms";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const SKILL_INTRODUCTION = `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# Norms

For structured messages, specify the norm (\`norm\`) and message type (\`type\`) in the message fields. The message type’s \`fieldsSchema\` is the JSON Schema of the remaining fields. [Norms](https://github.com/chughtapan/social-harness/blob/main/docs/concepts/norms.md) defines \`precondition\` and \`effect\`.
`;

/** The norms skill both adapters publish: each norm as JSON under its name. */
export function normsSkill(norms: readonly Norm[]): NormsSkill {
  const normSections = norms.map(({ name, description, messageTypes }) => {
    const norm = JSON.stringify({ name, description, messageTypes }, null, 2);
    return `## ${name}\n\n\`\`\`json\n${norm}\n\`\`\``;
  });
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

/** A skill as SKILL.md text, with the name and description from its front matter. */
export interface NormsSkill {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}
