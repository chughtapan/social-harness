/**
 * @file A server with norms publishes them to personal agents: its tasks
 * response lists a skill whose digest is that of the skill it serves, and
 * the skill gives every norm document and how to send an act as data.
 */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, Schema } from "effect";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import {
  inProcessPoppy,
  POPPY_URL,
} from "../../tests/support/in-process-poppy.js";
import { compileNorms } from "../norms/index.js";

/** Two small norms, so the skill has more than one document. */
const documents = [
  `(norm exchange :description "Open and close.")
(act open :by client :starts true :sets opened)
(act close :by server :when opened :ends true)
`,
  `(norm ask :description "Ask once.")
(act question :by client :starts true :ends true
  (field words :type string :max-length 80))
`,
];

const SkillEntry = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  type: Schema.String,
  url: Schema.String,
  digest: Schema.String,
});

const TasksResponse = Schema.Struct({
  skill_index: Schema.Struct({
    $schema: Schema.String,
    skills: Schema.Tuple(SkillEntry),
  }),
});

it("lists one skill in its tasks response, without a Session, whose digest is the SHA-256 of the skill it serves", () =>
  Effect.gen(function* () {
    const { send, endpoint } = yield* inProcessPoppy({
      norms: Either.getOrThrow(compileNorms(documents)),
    });
    const tasks = yield* send(new Request(`${POPPY_URL}/tasks`));
    expect(tasks.status).toBe(200);
    const {
      skill_index: {
        $schema: schema,
        skills: [entry],
      },
    } = yield* Schema.decodeUnknown(TasksResponse)(tasks.body);
    expect(schema).toBe(
      "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    );
    expect(entry).toMatchObject({
      name: "norms",
      type: "skill-md",
      url: `${POPPY_URL}/skills/norms/SKILL.md`,
    });

    const skill = yield* Effect.tryPromise(() =>
      endpoint.fetch(new Request(entry.url)),
    );
    const text = yield* Effect.tryPromise(() => skill.text());
    expect(skill.headers.get("content-type")).toMatch(/^text\/markdown/u);
    expect(entry.digest).toBe(
      `sha256:${createHash("sha256").update(text).digest("hex")}`,
    );
    expect(
      text.startsWith(
        `---\nname: norms\ndescription: ${entry.description}\n---\n`,
      ),
    ).toBe(true);
    expect(entry.description).not.toMatch(/: | #|^[\s"'&*!|>%@`[{-]/u);
    for (const document of documents) {
      expect(text).toContain(document.trim());
    }
    expect(text).not.toContain("## Signing in");
    const head = yield* Effect.tryPromise(() =>
      endpoint.fetch(new Request(entry.url, { method: "HEAD" })),
    );
    expect(head.status).toBe(200);
  }));

it("names the skill when it refuses a message, and publishes no skill for a server without norms", () =>
  Effect.gen(function* () {
    const withNorms = yield* inProcessPoppy({
      norms: Either.getOrThrow(compileNorms(documents)),
    });
    const refused = yield* withNorms.call("POST", "/conversations", {
      body: {
        id: "plain",
        message: { author: { type: "agent" }, text: "Hello" },
      },
    });
    expect(refused.body?.error_description).toContain(
      `${POPPY_URL}/skills/norms/SKILL.md`,
    );

    const withoutNorms = yield* inProcessPoppy();
    for (const path of ["/tasks", "/skills/norms/SKILL.md"]) {
      const answered = yield* Effect.tryPromise(() =>
        withoutNorms.endpoint.fetch(new Request(`${POPPY_URL}${path}`)),
      );
      expect(answered.status).toBe(404);
    }
  }));
