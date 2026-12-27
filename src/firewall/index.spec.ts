/** @file Checks the firewall’s rule types, the order of its rules, and how it handles text rules and provider failures. */

import { FetchHttpClient } from "@effect/platform";
import { scopedLive as it } from "@effect/vitest";
import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  Either,
  FastCheck as fc,
  Layer,
  Redacted,
  Schedule,
} from "effect";
import { expect } from "vitest";
import type { BaseEvent } from "../events.js";
import type { AgentCard } from "../identity.js";
import {
  openTestDatabase,
  testStoreLayer,
} from "../../tests/support/database.js";
import {
  type Answer,
  answersTo,
} from "../../tests/support/decision-provider.js";
import { agent, messageFrom } from "../../tests/support/host.js";
import {
  type DecisionClient,
  DecisionProviderError,
  jevClient,
  makeDecisionProvider,
} from "../decision-provider.js";
import { ConversationId, type Participant } from "../messages.js";
import { parseMessage, parseNorm } from "../norms/index.js";
import {
  ConversationMessageReceivedEvent,
  EventStore,
  PAGE_SIZE,
} from "../storage.js";
import { Firewall, firewallConfig, firewallLayer } from "./index.js";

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
  (effect (start-instance) (end-instance)))
(message tell :sender either (effect (start-instance) (end-instance)))`,
    ),
  ),
];

const ask = { norm: "asked", type: "ask", seats: 1 };

const allowed = { type: "firewall.allowed" };

const judgment = fc.record({
  choice: fc.constantFrom("compliant", "violation"),
  /** In whole percents, so that two of them compare exactly. */
  percent: fc.integer({ min: 50, max: 100 }),
});

const minutes = (count: number) => Duration.toMillis(Duration.minutes(count));

const openStore = Effect.gen(function* () {
  const { sql } = yield* openTestDatabase();
  return yield* Effect.provide(EventStore, testStoreLayer(sql));
});

/** A firewall with these rule files, on a server whose only signature is `busy`. */
const openFirewall = Effect.fn(function* (
  store: EventStore,
  rules: Readonly<Record<string, object>>,
) {
  const texts = new Map(
    Object.entries(rules).map(([name, rule]) => [name, JSON.stringify(rule)]),
  );
  const config = yield* firewallConfig(texts, new Set(["busy"]));
  const layer = firewallLayer(norms, config);
  const building = Effect.provideService(Layer.build(layer), EventStore, store);
  return Context.get(yield* building, Firewall);
});

/** Checks a message that arrives at this minute in a conversation of the client. */
function checkAt(
  firewall: Firewall,
  client: AgentCard,
  minute: number,
  fields: Readonly<Record<string, unknown>> = ask,
  sender: Participant = client,
) {
  const messageEvent = ConversationMessageReceivedEvent.make({
    type: "conversation.message-received",
    conversationId: ConversationId.make(`conversation-${minute}`),
    timestamp: minutes(minute),
    message: messageFrom(sender, fields),
    client,
  });
  return firewall.check(messageEvent, new Map());
}

/** An event of another component, as the store holds it. */
function stored(type: string, minute: number, fields: object): BaseEvent {
  const conversationId = ConversationId.make("stored");
  const event = { type, conversationId, timestamp: minutes(minute), ...fields };
  return event;
}

function alert(minute: number, signature: string, about: object) {
  return stored("monitoring.alert", minute, {
    signature,
    reason: "",
    ...about,
  });
}

type Answering = Pick<DecisionClient, "answer">;

const check = Effect.fnUntraced(function* (
  fields: readonly FieldName[],
  provider?: Answering & { readonly timeoutMilliseconds?: number },
  minimumProbability?: number,
) {
  const client = agent("client");
  const config = yield* firewallConfig(
    new Map(),
    new Set(),
    provider && {
      provider: makeDecisionProvider({
        timeoutMilliseconds: 5000,
        ...provider,
      }),
      minimumProbability: minimumProbability ?? 0.8,
      maximumConcurrentChecks: 4,
    },
  );
  const rule = yield* config.textFirewallRule;
  const message = messageFrom(client, {
    ...ask,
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
  return yield* Effect.merge(rule.check(parsed, context));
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

it("runs the rule files from the lowest priority to the highest, then the norm rule and the text rule, and names the rule that blocks", () =>
  Effect.gen(function* () {
    const atMost = (limit: number) => ({
      type: "client-message-limit",
      limit,
      windowMinutes: 1,
    });
    const firewall = yield* openFirewall(yield* openStore, {
      "10-second": atMost(1),
      "9-first": atMost(2),
    });
    const [limited, other] = [agent("one"), agent("two")];
    const broken = { ...ask, seats: "many", topic: "Thesis" };
    const described = { ...ask, topic: "Thesis" };
    const unknown = { ...ask, type: "shout" };

    expect(yield* checkAt(firewall, limited, 0)).toMatchObject(allowed);
    expect(yield* checkAt(firewall, limited, 0)).toMatchObject({
      type: "firewall.blocked",
      rule: "10-second",
      feedback: [expect.any(String)],
    });
    expect(yield* checkAt(firewall, limited, 0, broken)).toMatchObject({
      rule: "9-first",
    });
    expect(yield* checkAt(firewall, other, 0, broken)).toMatchObject({
      rule: "norm",
    });
    expect(yield* checkAt(firewall, other, 0, unknown)).toMatchObject({
      rule: "norm",
    });
    const third = agent("three");
    expect(yield* checkAt(firewall, third, 0, described)).toMatchObject({
      rule: "text",
    });
  }));

it.prop(
  "allows each Client Agent at most `limit` messages in any window, across its conversations, and never limits the Server Agent",
  [
    fc.integer({ min: 1, max: 3 }),
    fc.array(
      fc.record({
        client: fc.constantFrom("one", "two"),
        fromServer: fc.boolean(),
        /** Minutes since the previous message. */
        later: fc.constantFrom(0, 0, 0.5, 1, 3),
      }),
      { minLength: 10, maxLength: 30 },
    ),
  ],
  ([limit, steps]) =>
    Effect.gen(function* () {
      const window = 2;
      const firewall = yield* openFirewall(yield* openStore, {
        "1-burst": {
          type: "client-message-limit",
          limit,
          windowMinutes: window,
        },
      });
      const allowedAt = new Map<string, readonly number[]>();
      let previous = 0;
      for (const { client, fromServer, later } of steps) {
        const minute = previous + later;
        previous = minute;
        const sender = fromServer ? "server" : agent(client);
        const times = allowedAt.get(client) ?? [];
        const recent = times.filter((at) => minute - at < window);
        const isBlocked = !fromServer && recent.length >= limit;
        const checking = checkAt(firewall, agent(client), minute, ask, sender);
        const event = yield* checking;
        expect(event).toMatchObject(
          isBlocked ? { type: "firewall.blocked", rule: "1-burst" } : allowed,
        );
        if (!fromServer && !isBlocked) {
          allowedAt.set(client, [...recent, minute]);
        }
      }
    }),
  { fastCheck: { numRuns: 20 } },
);

it("blocks a Client Agent for `blockHours` after a signature raises an alert about it, before and after a restart", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const rules = {
      "5-flagged": { type: "client-alert", signature: "busy", blockHours: 2 },
    };
    const [flagged, other] = [agent("one"), agent("two")];
    const firewall = yield* openFirewall(store, rules);
    expect(yield* checkAt(firewall, flagged, 0)).toMatchObject(allowed);

    yield* store.append([
      alert(60, "busy", { client: flagged }),
      alert(60, "quiet", { client: other }),
      alert(60, "busy", { messageType: { norm: "asked", type: "ask" } }),
    ]);
    yield* Effect.repeat(checkAt(firewall, flagged, 61), {
      until: ({ type }) => type === "firewall.blocked",
      schedule: Schedule.spaced("10 millis"),
    }).pipe(Effect.timeout("5 seconds"));

    const blocked = { type: "firewall.blocked", rule: "5-flagged" };
    for (const opened of [firewall, yield* openFirewall(store, rules)]) {
      expect(yield* checkAt(opened, flagged, 61)).toMatchObject(blocked);
      expect(yield* checkAt(opened, flagged, 179)).toMatchObject(blocked);
      expect(yield* checkAt(opened, flagged, 180)).toMatchObject(allowed);
      expect(yield* checkAt(opened, flagged, 61, ask, "server")).toMatchObject(
        allowed,
      );
      expect(yield* checkAt(opened, other, 61)).toMatchObject(allowed);
    }
  }));

it("blocks new Client Agents on a message type for `blockHours` after a signature raises an alert about that type alone", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const [old, recent, unseen] = [agent("old"), agent("new"), agent("unseen")];
    const others = Arr.makeBy(PAGE_SIZE + 1, (index) =>
      stored("conversation.started", 0, { client: agent(`other-${index}`) }),
    );
    yield* store.append([
      ...others,
      stored("conversation.started", 0, { client: old }),
      stored("conversation.started", 600, { client: recent }),
      stored("conversation.started", 610, { client: old }),
      alert(620, "busy", { messageType: { norm: "asked", type: "ask" } }),
      alert(620, "busy", {
        client: old,
        messageType: { norm: "asked", type: "tell" },
      }),
    ]);
    const firewall = yield* openFirewall(store, {
      "5-new": {
        type: "message-type-alert",
        signature: "busy",
        blockHours: 2,
        newClientHours: 1,
      },
    });
    const blocked = { type: "firewall.blocked", rule: "5-new" };

    expect(yield* checkAt(firewall, recent, 621)).toMatchObject(blocked);
    expect(yield* checkAt(firewall, unseen, 621)).toMatchObject(blocked);
    expect(yield* checkAt(firewall, old, 621)).toMatchObject(allowed);
    const tell = { norm: "asked", type: "tell" };
    expect(yield* checkAt(firewall, recent, 621, tell)).toMatchObject(allowed);
    expect(yield* checkAt(firewall, recent, 621, ask, "server")).toMatchObject(
      allowed,
    );
    expect(yield* checkAt(firewall, recent, 660)).toMatchObject(allowed);
    expect(yield* checkAt(firewall, unseen, 660)).toMatchObject(blocked);
    expect(yield* checkAt(firewall, unseen, 740)).toMatchObject(allowed);
  }));
