/** @file The norms skill, which both adapters publish, and the PAP tasks response that advertises it. */
import { createHash } from "node:crypto";
import type { Norms } from "../norms.js";

const SKILL_NAME = "norms";
const SKILL_INDEX_SCHEMA =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const CACHE_CONTROL = "max-age=300";

/** Serve the tasks index and its skill from the public PAP endpoint. */
export function normsSkill(norms: Norms, url: string) {
  const skill = skillText(norms);
  const tasksUrl = `${url}/tasks`;
  const skillsUrl = `${url}/skills`;
  const skillUrl = `${skillsUrl}/${SKILL_NAME}/SKILL.md`;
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
    paths: [new URL(tasksUrl).pathname, new URL(skillsUrl).pathname],
    answer: (method: string, addressed: string): Response | undefined => {
      if (method === "GET" && addressed === tasksUrl) {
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

/** The text of the skill: every published norm as its document declares it. */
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
