/** @file The norms skill both adapters publish. */
import type { Norms } from "../norms.js";

const SKILL_NAME = "norms";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";

/** The text of the skill: every published norm as its document declares it. */
export function normsSkill(norms: Norms) {
  const text = [
    `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# Norms

For structured messages, specify the norm (\`norm\`) and message type (\`type\`) in the message fields. The message type’s JSON Schema defines the remaining fields.
`,
    ...norms.published.map(
      ({ name, document }) =>
        `## ${name}\n\n\`\`\`lisp\n${document.trim()}\n\`\`\``,
    ),
  ].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}
