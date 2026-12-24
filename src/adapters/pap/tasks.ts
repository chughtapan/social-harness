/** @file The norms skill and the PAP tasks response that advertises it. */
import { createHash } from "node:crypto";
import type { Norms } from "../../norms.js";

const SKILL_NAME = "norms";
const SKILL_INDEX_SCHEMA =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const CACHE_CONTROL = "max-age=300";

const SIGNING_IN = `
## Signing in

Some messages need your user's account. The agent then adds an \`authorization\`
event that names the scopes it needs, after your latest message. Sign your user in
for those scopes, then keep reading the conversation from that event with the
access token: the agent answers your message once the account is in use. Don't
send the message again.
`;

/** Serve the tasks index and its skill from the public PAP endpoint. */
export function normsSkill(norms: Norms, url: string, signIn = false) {
  const skill = signIn ? skillText(norms) + SIGNING_IN : skillText(norms);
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
    answer: (method: string, addressed: string): Response | undefined => {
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

/** Host one skill for both PAP and MCP. */
export function skillText(norms: Norms) {
  return [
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
}
