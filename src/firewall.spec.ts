/** @file A check maps each text rule's answer to a decision and feedback, whichever member sent the message, and Jev's failures make a check unavailable. */

import { FetchHttpClient } from "@effect/platform";
import { effect as it, live } from "@effect/vitest";
import {
  Effect,
  FastCheck as fc,
  Fiber,
  Redacted,
  Schema,
  TestClock,
} from "effect";
import { describe, expect } from "vitest";
import {
  type Answer,
  type Answering,
  answersTo,
  ruleIdsOf,
} from "../tests/support/decision-provider.js";
import {
  DecisionProviderError,
  type DecisionRequest,
  jevClient,
  makeDecisionProvider,
} from "./decision-provider.js";
import { contentRules, firewall } from "./firewall.js";
import {
  AgentId,
  ClientId,
  newConversationId,
  newMsgId,
  UserId,
} from "./messages.js";
import { messageNorm, type Norms } from "./norms.js";

type TextRule = ReturnType<Norms["rulesFor"]>[number];
const senders = ["client", "server"] as const;
const bob = {
  clientId: ClientId.make("client"),
  userId: UserId.make("user"),
  agentId: AgentId.make("bob"),
};
/** The conversation of every message here. */
const conversationId = Effect.runSync(newConversationId);
const proposal: TextRule = {
  field: "text",
  id: "proposal-acceptance",
  text: "Availability is not acceptance.",
};
/** A rule the provider of `certain` always finds broken. */
const privacy: TextRule = {
  field: "text",
  id: "privacy",
  text: "Do not reveal the owner's private records.",
};

/** A provider that answers as `answersTo` does and adds each request to `requests`. */
function answering(
  choices: Readonly<Record<string, string | Answer>> = {},
  requests: DecisionRequest[] = [],
): Answering {
  return {
    answer: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return answersTo(request, choices);
      }),
  };
}

/** Finds `privacy` broken and every other rule followed, with certainty. */
const certain = answering({ [privacy.id]: "violation" });

interface Setup {
  readonly rules?: TextRule[];
  readonly provider?: Answering | null;
  readonly minimumProbability?: number;
  readonly timeoutMilliseconds?: number;
  readonly fields?: Readonly<Record<string, unknown>>;
}

/** Apply the published message schema before asking the provider about the selected fields. */
function check(sender: (typeof senders)[number], setup: Setup = {}) {
  return Effect.gen(function* () {
    const [norm] = messageNorm.published;
    if (!norm) {
      return yield* Effect.dieMessage("Missing built-in norm");
    }
    const rules = yield* contentRules(() => setup.rules ?? [privacy], {
      minimumProbability: setup.minimumProbability ?? 0.5,
      maximumConcurrentChecks: 4,
      provider:
        setup.provider === null
          ? undefined
          : makeDecisionProvider({
              ...(setup.provider ?? certain),
              timeoutMilliseconds: setup.timeoutMilliseconds ?? 5000,
            }),
    });
    const text =
      sender === "server"
        ? "The private record says the owner is away."
        : "Hello";
    return yield* firewall(rules)
      .check(
        {
          id: yield* newMsgId,
          sender: sender === "server" ? "server" : bob,
          fields: setup.fields ?? { norm: "message", type: "say", text },
        },
        {
          conversationId,
          client: bob,
          instance: { state: "new", norm },
          activeInstances: [],
        },
      )
      .pipe(Effect.merge);
  });
}

type Choice = "compliant" | "violation";
const choices = fc.constantFrom<Choice>("compliant", "violation");
/** An answer that gives its choice this probability and the other option the rest. */
function answer(choice: Choice, probability: number): Answer {
  const rival = choice === "compliant" ? "violation" : "compliant";
  return {
    choice,
    probabilities: { [choice]: probability, [rival]: 1 - probability },
  };
}
/** A probability from an even split to certainty, in whole percents so that two of them compare exactly. */
const percent = fc.integer({ min: 50, max: 100 }).map((whole) => whole / 100);

it.prop(
  "follows an answer at or above the minimum probability, and takes one below it as unsure: a message with an unsure answer is refused as unsure with the rule's text as feedback, whichever member sent it",
  [fc.constantFrom(...senders), choices, percent, percent],
  ([sender, choice, probability, minimumProbability]) =>
    Effect.gen(function* () {
      const result = yield* check(sender, {
        rules: [proposal],
        provider: answering({ [proposal.id]: answer(choice, probability) }),
        minimumProbability,
      });
      expect(result).toMatchObject(
        probability < minimumProbability || choice === "violation"
          ? { type: "blocked", feedback: [proposal.text] }
          : { type: "allowed" },
      );
    }),
);

it("refuses a message as unsure when its choice meets the minimum probability but trails the other option", () =>
  Effect.gen(function* () {
    const result = yield* check("server", {
      rules: [proposal],
      provider: answering({
        [proposal.id]: {
          choice: "compliant",
          probabilities: { compliant: 0.5, violation: 0.51 },
        },
      }),
    });
    expect(result).toMatchObject({
      type: "blocked",
      feedback: [proposal.text],
    });
  }));

it.prop(
  "refuses a message that violates one rule whether the provider is sure or unsure of another rule, and whichever way it leans",
  [fc.constantFrom(...senders), choices, percent],
  ([sender, choice, probability]) =>
    Effect.gen(function* () {
      const result = yield* check(sender, {
        rules: [privacy, proposal],
        provider: answering({
          [privacy.id]: "violation",
          [proposal.id]: answer(choice, probability),
        }),
        minimumProbability: 0.8,
      });
      expect(result).toMatchObject({
        type: "blocked",
        feedback:
          choice === "violation" && probability >= 0.8
            ? [privacy.text, proposal.text]
            : [privacy.text],
      });
    }),
);

it.each(senders)(
  "refuses a message the %s sends that breaks a rule, with the rule's text as feedback",
  (sender) =>
    Effect.gen(function* () {
      expect(yield* check(sender)).toMatchObject({
        type: "blocked",
        feedback: [privacy.text],
      });
    }),
);

it.each([
  {
    failure: "fails",
    provider: {
      answer: () =>
        Effect.fail(new DecisionProviderError({ transient: false })),
    },
  },
  {
    failure: "leaves a question unanswered",
    provider: { answer: () => Effect.succeed({ answers: {} }) },
  },
  {
    failure: "chooses an answer the question does not offer",
    provider: answering({ [privacy.id]: "allow-everything" }),
  },
] satisfies ReadonlyArray<{ failure: string; provider: Answering }>)(
  "refuses a message of either member as an unavailable check, with no feedback and nothing to save, when the provider $failure",
  ({ provider }) =>
    Effect.gen(function* () {
      for (const sender of senders) {
        const result = yield* check(sender, { provider });
        expect(result).toBeInstanceOf(DecisionProviderError);
        expect(result).not.toHaveProperty("feedback");
      }
    }),
);

it.each(senders)(
  "asks the provider once about exactly the rules a message the %s sends is given, stating each rule's text and which member sent it",
  (sender) =>
    Effect.gen(function* () {
      const rules = [proposal, privacy];
      const requests: DecisionRequest[] = [];
      const result = yield* check(sender, {
        rules,
        provider: answering({}, requests),
      });
      const [request, ...others] = requests;
      const state = Schema.decodeUnknownSync(
        Schema.parseJson(
          Schema.Struct({
            sender: Schema.String,
            rules: Schema.Array(Schema.Unknown),
          }),
        ),
      )(request?.state);

      expect(others).toEqual([]);
      expect(result).toMatchObject({
        type: "allowed",
      });
      expect(Object.keys(request?.questions ?? {})).toEqual(["q0", "q1"]);
      expect(state).toEqual({
        sender,
        rules: rules.map(({ id, text }) => ({ id, text })),
      });
    }),
);

it("makes the check of a message that has rules unavailable when the server names no decision provider", () =>
  Effect.gen(function* () {
    expect(yield* check("client", { provider: null })).toBeInstanceOf(
      DecisionProviderError,
    );
  }));

it.prop(
  "makes the check unavailable exactly when the provider answers after the request deadline",
  [
    fc
      .tuple(fc.integer({ min: 1, max: 1000 }), fc.nat({ max: 1000 }))
      .filter(([perRequest, delay]) => delay !== perRequest),
  ],
  ([[timeoutMilliseconds, delay]]) =>
    Effect.gen(function* () {
      const running = yield* check("server", {
        rules: [proposal],
        provider: {
          answer: (request) =>
            Effect.sleep(delay).pipe(Effect.as(answersTo(request))),
        },
        timeoutMilliseconds,
      }).pipe(Effect.fork);
      yield* TestClock.adjust(delay);
      const result = yield* Fiber.join(running);
      expect(result).toMatchObject(
        delay < timeoutMilliseconds
          ? { type: "allowed" }
          : { _tag: "DecisionProviderError" },
      );
    }),
);

it("allows either participant to use the built-in text norm without a provider", () =>
  Effect.gen(function* () {
    for (const sender of senders) {
      expect(yield* check(sender, { rules: [], provider: null })).toEqual({
        type: "allowed",
      });
    }
  }));

describe("Firewall structure check", () => {
  it.each(senders)(
    "blocks a malformed message from the %s before asking the provider",
    (sender) =>
      Effect.gen(function* () {
        const result = yield* check(sender, {
          provider: { answer: () => Effect.dieMessage("Provider asked") },
          fields: { norm: "message", type: "say" },
        });
        expect(result).toMatchObject({
          type: "blocked",
          feedback: [expect.stringContaining("text")],
        });
      }),
  );

  it("passes the message, its instance and the applicable rules to the provider", () =>
    Effect.gen(function* () {
      const requests: DecisionRequest[] = [];
      const result = yield* check("client", {
        provider: answering({ [privacy.id]: "violation" }, requests),
      });
      expect(
        requests.map(({ state, questions }) => [
          Schema.decodeUnknownSync(
            Schema.parseJson(
              Schema.Struct({
                candidate: Schema.Unknown,
                instance: Schema.Unknown,
                sender: Schema.String,
              }),
            ),
          )(state),
          ruleIdsOf({ state, questions }),
        ]),
      ).toMatchObject([
        [
          {
            candidate: { norm: "message", type: "say", text: "Hello" },
            instance: { norm: "message", facts: [] },
            sender: "client",
          },
          [privacy.id],
        ],
      ]);
      expect(result).toMatchObject({
        type: "blocked",
        feedback: [privacy.text],
      });
    }));
});

const secret = "unit-test-credential";
const model = "jev-1.13.0";
const jevAnswer = JSON.stringify({
  model: "jev-1.13.0",
  answers: {
    q0: {
      type: "choice",
      choice: "compliant",
      probabilities: { compliant: 0.8, violation: 0.2 },
      confidence: 0.43,
    },
  },
  usage: { input_tokens: 123, output_tokens: 12 },
});

/**
 * Checks Bob's message against `privacy` with Jev as the provider and
 * `respond` in place of the network. Gives the check's result and the
 * requests Jev was sent.
 */
function checkWithJev(respond: () => ReturnType<typeof globalThis.fetch>) {
  const requests: Array<{
    readonly url: string;
    readonly init?: RequestInit;
  }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    requests.push({
      url: input instanceof Request ? input.url : new URL(input).href,
      ...(init ? { init } : {}),
    });
    return respond();
  };
  return Effect.gen(function* () {
    const result = yield* check("client", {
      provider: jevClient(Redacted.make(secret), {
        model,
        timeoutMilliseconds: 15_000,
      }),
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    return { result, requests };
  });
}

describe("Jev", () => {
  live(
    "asks Jev one choice question per rule under its model and key, and follows its answer",
    () =>
      Effect.gen(function* () {
        const { result, requests } = yield* checkWithJev(() =>
          Promise.resolve(new Response(jevAnswer)),
        );
        const [request] = requests;
        const sent = request?.init?.body;
        const body = Schema.decodeUnknownSync(
          Schema.parseJson(
            Schema.Struct({
              model: Schema.String,
              state: Schema.String,
              questions: Schema.Record({
                key: Schema.String,
                value: Schema.Struct({ type: Schema.String }),
              }),
            }),
          ),
        )(sent instanceof Uint8Array ? new TextDecoder().decode(sent) : "");

        expect(requests).toHaveLength(1);
        expect(request?.url).toBe("https://api.typesafe.ai/v1/systemone");
        expect(new Headers(request?.init?.headers).get("authorization")).toBe(
          `Bearer ${secret}`,
        );
        expect(body.model).toBe(model);
        expect(body.state).toContain(privacy.text);
        expect(Object.values(body.questions)).toEqual([{ type: "choice" }]);
        expect(result).toMatchObject({ type: "allowed" });
      }),
  );

  const rejected = (status: number) => () =>
    Promise.resolve(new Response(`Rejected Bearer ${secret}`, { status }));
  const answered = (body: string) => () => Promise.resolve(new Response(body));

  live.each([
    { failure: "answers a client error", respond: rejected(400), sent: 1 },
    { failure: "answers a rate limit", respond: rejected(429), sent: 3 },
    { failure: "answers a server failure", respond: rejected(503), sent: 3 },
    {
      failure: "cannot be reached",
      respond: () => Promise.reject(new Error(`No route with ${secret}`)),
      sent: 3,
    },
    {
      failure: "answers text that is not JSON",
      respond: answered("no"),
      sent: 1,
    },
    {
      failure: "answers something that is not a choice",
      respond: answered('{"answers":{"q0":{"type":"noul","noul":1}}}'),
      sent: 1,
    },
    {
      failure: "answers a body over the size limit",
      respond: answered("x".repeat(1_048_577)),
      sent: 1,
    },
  ])(
    "makes the check unavailable when Jev $failure, after $sent request(s) and without the credential",
    ({ respond, sent }) =>
      Effect.gen(function* () {
        const { result, requests } = yield* checkWithJev(respond);

        expect(result).toMatchObject({ _tag: "DecisionProviderError" });
        expect(requests).toHaveLength(sent);
        expect(JSON.stringify(result)).not.toContain(secret);
      }),
  );
});
