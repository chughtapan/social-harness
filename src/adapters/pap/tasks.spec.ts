/**
 * @file A server with norms publishes them to personal agents: its tasks
 * response lists a skill whose digest is that of the skill it serves, and
 * the skill gives every norm document and how to send a message as data.
 */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, Schema } from "effect";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import {
  inProcessPoppy,
  POPPY_URL,
} from "../../../tests/support/in-process-poppy.js";
import { compileDefinitions } from "../../norms.js";

/** Two small norms, so the skill has more than one document. */
const documents = [
  `(norm exchange :description "Open and close.")
(message open :sender client (effect (start-instance) (set opened)))
(message close :sender server (precondition opened) (effect (end-instance)))
`,
  `(norm ask :description "Ask once.")
(message question :sender client
  (field words :type string :max-length 80)
  (effect (start-instance) (end-instance)))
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
      norms: Either.getOrThrow(compileDefinitions(documents)),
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

it("publishes the configured norms and the built-in text norm in their respective deployments", () =>
  Effect.gen(function* () {
    const deployed = yield* inProcessPoppy({
      norms: Either.getOrThrow(compileDefinitions(documents)),
    });
    const defaults = yield* inProcessPoppy();
    for (const [server, norm] of [
      [deployed, "exchange"],
      [defaults, "message"],
    ] as const) {
      const skill = yield* Effect.tryPromise(() =>
        server.endpoint.fetch(
          new Request(`${POPPY_URL}/skills/norms/SKILL.md`),
        ),
      );
      expect(yield* Effect.tryPromise(() => skill.text())).toContain(
        `(norm ${norm}`,
      );
    }
  }));
