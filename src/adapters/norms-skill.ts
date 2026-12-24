/** @file The norms skill both adapters publish. */
import type { Norms } from "../norms.js";

type PublishedNorm = Norms["published"][number];

const SKILL_NAME = "norms";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const SKILL_INTRODUCTION = `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# Norms

For structured messages, specify the norm (\`norm\`) and message type (\`type\`) in the message fields. The message type’s JSON Schema defines the remaining fields.
`;

/** The text of the skill: every published norm as its document declares it. */
export function normsSkill(norms: Norms) {
  const normSections = norms.published.map(normSection);
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

function normSection({ name, document }: PublishedNorm) {
  const source = document.trim();
  return `## ${name}\n\n\`\`\`lisp\n${source}\n\`\`\``;
}
