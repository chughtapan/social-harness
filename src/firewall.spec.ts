/** @file What a field's description lets a message contain, as the decision provider judges it, and what the firewall does without a judgment. */

import { FetchHttpClient } from "@effect/platform";
import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc, Redacted } from "effect";
import { expect } from "vitest";
import { type Answer, answersTo } from "../tests/support/decision-provider.js";
import { agent, messageFrom } from "../tests/support/host.js";
import {
  type DecisionClient,
  DecisionProviderError,
  jevClient,
  makeDecisionProvider,
} from "./decision-provider.js";
import { Firewall, firewallLayer, textRuleCheck } from "./firewall.js";
import { ConversationId } from "./messages.js";
import { parseMessage, parseNorm } from "./norms/index.js";

const describedFields = {
  topic: { type: "string", value: "Thesis", description: "The subject." },
  slots: { type: "list", value: ["mon"], description: "One day." },
  place: {
    type: "record (field room :type string)",
    value: { room: "4" },
    description: "The room.",
  },
};
type FieldName = keyof typeof describedFields;
const names = ["topic", "slots", "place"] as const;

const norms = [
  Either.getOrThrow(
    parseNorm(
      `(norm asked)
(message ask :sender either (field seats :type integer :description "Seats.")
  ${names.map((name) => `(field ${name} :type ${describedFields[name].type} :optional true :description "${describedFields[name].description}")`).join("\n  ")}
  (effect (start-instance) (end-instance)))`,
    ),
  ),
];

const judgment = fc.record({
  choice: fc.constantFrom("compliant", "violation"),
  /** In whole percents, so that two of them compare exactly. */
  percent: fc.integer({ min: 50, max: 100 }),
});

/** How a test's provider answers. The test's firewall gives it its limits. */
type Answering = Pick<DecisionClient, "answer">;

/** Checks a message with these described fields. An unavailable check gives the provider's error. */
const check = Effect.fnUntraced(function* (
  fields: readonly FieldName[],
  provider?: Answering & { readonly timeoutMilliseconds?: number },
  minimumProbability?: number,
) {
  const client = agent("client");
  const rule = yield* textRuleCheck(
    provider && {
      provider: makeDecisionProvider({
        timeoutMilliseconds: 5000,
        ...provider,
      }),
      minimumProbability: minimumProbability ?? 0.8,
      maximumConcurrentChecks: 4,
    },
  );
  const message = messageFrom(client, {
    norm: "asked",
    type: "ask",
    seats: 1,
    ...Object.fromEntries(
      fields.map((name) => [name, describedFields[name].value]),
    ),
  });
  const messageEvent = {
    type: "conversation.message-received" as const,
    conversationId: ConversationId.make("conversation"),
    timestamp: 0,
    message,
  };
  const parsed = Either.getOrThrow(parseMessage(norms, messageEvent));
  const context = { client, activeInstances: [] };
  const firewall = yield* Effect.provide(
    Firewall,
    firewallLayer(norms, [rule]),
  );
  return yield* Effect.merge(firewall.check(parsed, context));
});

const answer = ({ choice, percent }: { choice: string; percent: number }) =>
  ({
    choice,
    probabilities: {
      compliant: 1 - percent / 100,
      violation: 1 - percent / 100,
      [choice]: percent / 100,
    },
  }) satisfies Answer;

it("blocks a message that includes a described field when the server has no decision provider, and allows one that includes none", () =>
  Effect.gen(function* () {
    expect(yield* check(["topic"])).toEqual({
      type: "blocked",
      feedback: [expect.any(String)],
    });
    expect(yield* check([])).toEqual({ type: "allowed" });
  }));

it.prop(
  "allows a message when the provider finds with enough probability that each described field contains only what its description says, and otherwise tells the sender the descriptions it breaks, or those it might break",
  [
    fc.subarray([...names]),
    fc.record({ topic: judgment, slots: judgment, place: judgment }),
    fc.integer({ min: 50, max: 100 }),
  ],
  ([sent, judgments, minimum]) =>
    Effect.gen(function* () {
      const result = yield* check(
        sent,
        {
          answer: (request) =>
            Effect.succeed(
              answersTo(
                request,
                Object.fromEntries(
                  names.map((name) => [
                    `asked.ask.${name}`,
                    answer(judgments[name]),
                  ]),
                ),
              ),
            ),
        },
        minimum / 100,
      );
      const unsure = sent.filter((name) => judgments[name].percent < minimum);
      const broken = sent.filter(
        (name) =>
          !unsure.includes(name) && judgments[name].choice === "violation",
      );
      const blocking = broken.length > 0 ? broken : unsure;
      expect(result).toEqual(
        blocking.length === 0
          ? { type: "allowed" }
          : {
              type: "blocked",
              feedback: blocking.map((name): unknown =>
                expect.stringContaining(describedFields[name].description),
              ),
            },
      );
    }),
);

it.prop(
  "neither allows nor blocks a message when the provider fails, answers late or gives no usable answer",
  [
    fc.subarray([...names], { minLength: 1 }),
    fc.constantFrom<Parameters<typeof check>[1]>(
      {
        answer: () =>
          Effect.fail(new DecisionProviderError({ transient: false })),
      },
      { answer: () => Effect.never, timeoutMilliseconds: 10 },
      { answer: () => Effect.succeed({ answers: {} }) },
      {
        answer: (request) => Effect.succeed(answersTo(request, {}, "perhaps")),
      },
    ),
  ],
  ([sent, provider]) =>
    Effect.gen(function* () {
      expect(yield* check(sent, provider)).toBeInstanceOf(
        DecisionProviderError,
      );
    }),
);

it.prop(
  "asks Jev twice more after a rate limit or a server failure and once after any other refusal, and never repeats the key",
  [fc.oneof(fc.constant(429), fc.integer({ min: 400, max: 599 }))],
  ([status]) =>
    Effect.gen(function* () {
      const key = "unit-test-credential";
      let requests = 0;
      const result = yield* check(
        ["topic"],
        jevClient(Redacted.make(key), {
          model: "jev",
          timeoutMilliseconds: 15_000,
        }),
      ).pipe(
        Effect.provideService(FetchHttpClient.Fetch, () => {
          requests += 1;
          return Promise.resolve(new Response(`Refused ${key}`, { status }));
        }),
      );
      expect(result).toBeInstanceOf(DecisionProviderError);
      expect(requests).toBe(status === 429 || status >= 500 ? 3 : 1);
      expect(JSON.stringify(result)).not.toContain(key);
    }),
  { fastCheck: { numRuns: 8 } },
);
