/** @file What docs/concepts/monitoring.md says of signatures, alerts and inferred message types, over an event store. */

import { scopedLive as it } from "@effect/vitest";
import {
  Clock,
  Duration,
  Effect,
  Either,
  FastCheck as fc,
  Number as Num,
  Record as Records,
  Schedule,
  Schema,
} from "effect";
import { expect } from "vitest";
import {
  openTestDatabase,
  type TestDatabase,
} from "../../tests/support/database.js";
import { agent, messageFrom, say } from "../../tests/support/host.js";
import { openEvents, type Store } from "../database.js";
import {
  DecisionProviderError,
  makeDecisionProvider,
} from "../decision-provider.js";
import { ConversationId, type Message } from "../messages.js";
import { compileNorms, messageNorms, type Norms } from "../norms/index.js";
import {
  signatureSettings,
  startMonitoring,
  type TypeInferenceSettings,
} from "./index.js";

const agentIds = ["one", "two"] as const;
const request = { norm: "booking", type: "request" };

const submission = fc.record({
  /** The Client Agent of the conversation, and which of its conversations. */
  client: fc.constantFrom(...agentIds),
  conversation: fc.nat({ max: 5 }),
  fromServer: fc.boolean(),
  allowed: fc.boolean(),
  fields: fc.constantFrom(request, request, say("Hello")),
  /** How long after the submission before it. */
  days: fc.constantFrom(0, 0, 1 / 64, 0.5, 3, 7),
});

/** One submitted message and the firewall's result, as the store holds them. */
function checked(id: string, day: number, message: Message, allowed = true) {
  const conversationId = ConversationId.make(id);
  const timestamp = Duration.toMillis(Duration.days(day));
  return [
    { type: "message", conversationId, timestamp, message },
    {
      type: allowed ? "allowed" : "blocked",
      conversationId,
      timestamp,
      msgId: message.id,
      ...(allowed ? {} : { feedback: [] }),
    },
  ];
}

/** The system's clock with every sleep cut to a few milliseconds, so that monitoring does not wait between reads. */
const quickClock = Object.assign(Clock.make(), {
  sleep: () => Clock.make().sleep(Duration.millis(5)),
});

/** Starts monitoring and stores the batches. Returns the store's alerts once monitoring has stored `written` events and `processed` holds. */
const alertsAfter = Effect.fn(function* (
  { sql, store }: { sql: TestDatabase["sql"]; store: Store },
  batches: ReadonlyArray<ReturnType<typeof checked>>,
  settings: {
    signatures: unknown;
    norms: Norms["published"];
    typeInference?: TypeInferenceSettings;
  },
  written: number,
  processed: () => boolean,
) {
  const { norms, typeInference } = settings;
  const signatures = Schema.decodeUnknownSync(signatureSettings)(
    settings.signatures,
  );
  yield* Effect.withClock(
    startMonitoring(store, norms, signatures, typeInference),
    quickClock,
  );
  yield* Effect.forEach(batches, store.append, { concurrency: 1 });
  const appended = sql<{ event: { type: string } }>`
    SELECT payload || jsonb_build_object('conversationId', conversation_id) AS event
    FROM events WHERE payload ->> 'type' IN ('alert', 'inferred-types') ORDER BY position`;
  const settled = Effect.gen(function* () {
    yield* Effect.repeat(appended, {
      until: (found) => found.length >= written && processed(),
      schedule: Schedule.spaced("50 millis"),
    });
    yield* Effect.sleep("100 millis");
    return yield* appended;
  });
  const rows = yield* Effect.timeout(settled, "10 seconds");
  const events = rows.map(({ event }) => event);
  return events.filter(({ type }) => type === "alert");
}, Effect.scoped);

/** Stores the first batches, starts monitoring, stores the rest, and expects exactly these alerts. */
const expectAlerts = Effect.fn(function* ({
  batches,
  stored,
  signatures,
  norms,
  alerts,
}: {
  batches: ReadonlyArray<ReturnType<typeof checked>>;
  stored: number;
  signatures: unknown;
  norms: Norms["published"];
  alerts: readonly object[];
}) {
  const { sql, url } = yield* openTestDatabase();
  const store = yield* openEvents(url);
  yield* Effect.forEach(batches.slice(0, stored), store.append, {
    concurrency: 1,
  });
  const appended = yield* alertsAfter(
    { sql, store },
    batches.slice(stored),
    { signatures, norms },
    alerts.length,
    () => true,
  );
  expect(appended).toEqual(alerts);
});

/** The documentation leaves the wording to the signature. */
const reason: unknown = expect.any(String);

/** Whether the client's last 7 days reach the threshold at the last of these days, and did not without it. */
const reaches = (threshold: number, days: readonly number[]) =>
  days.filter((day) => day > (days.at(-1) ?? 0) - 7).length === threshold;

/** What the signatures count of one submission. */
interface Counted {
  readonly agentId: string;
  readonly day: number;
  readonly starts: boolean;
  readonly requests: boolean;
}

/** The value each signature reads at `day`, for this client or the whole server. */
function valuesAt(counted: readonly Counted[], agentId: string, day: number) {
  const own = counted.filter(
    (each) => each.agentId === agentId && each.day > day - 7,
  );
  const lastHour = counted.filter(
    (each) => each.requests && each.day > day - 1 / 24,
  );
  return {
    "client-conversations": own.filter((each) => each.starts).length,
    "client-requests": own.filter((each) => each.requests).length,
    requests: lastHour.length,
    "requesting-clients": new Set(lastHour.map((each) => each.agentId)).size,
  };
}

it.prop(
  "appends one alert each time a client's conversations or messages of a type in 7 days, or a type's messages or clients in an hour, reach a signature's threshold, and none for what was stored before it started",
  [
    fc.array(submission, { minLength: 10, maxLength: 60 }),
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 2 }),
  ],
  ([submissions, stored, conversations, requests, clients]) =>
    Effect.gen(function* () {
      const signatures = {
        "client-conversations": {
          type: "threshold",
          feature: "client-conversation-load",
          threshold: conversations,
        },
        "client-requests": {
          type: "threshold",
          feature: "client-message-type-load",
          messageType: request,
          threshold: requests,
        },
        requests: {
          type: "threshold",
          feature: "message-type-load",
          messageType: request,
          threshold: requests,
        },
        "requesting-clients": {
          type: "threshold",
          feature: "message-type-clients",
          messageType: request,
          threshold: clients,
        },
      };

      const started = new Set<string>();
      const counted: Counted[] = [];
      const alerts: object[] = [];
      const batches = [];
      let day = 0;
      for (const [index, each] of submissions.entries()) {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const starts = !started.has(id);
        started.add(id);
        const message = messageFrom(
          each.fromServer && !starts ? "server" : client,
          each.fields,
          `message-${index}`,
        );
        batches.push(checked(id, day, message, each.allowed));
        const before = valuesAt(counted, each.client, day);
        const isRequest = each.allowed && each.fields === request;
        counted.push({
          agentId: each.client,
          day,
          starts,
          requests: isRequest,
        });
        const after = valuesAt(counted, each.client, day);
        const thresholds = [
          ["client-conversations", conversations, { client }],
          ["client-requests", requests, { client, messageType: request }],
          ["requests", requests, { messageType: request }],
          ["requesting-clients", clients, { messageType: request }],
        ] as const;
        for (const [signature, threshold, about] of thresholds) {
          const reached =
            before[signature] < threshold && after[signature] >= threshold;
          if (index >= stored && reached) {
            alerts.push({
              ...about,
              type: "alert",
              conversationId: id,
              msgId: message.id,
              signature,
              reason,
            });
          }
        }
      }

      yield* expectAlerts({ batches, stored, signatures, norms: [], alerts });
    }),
  { fastCheck: { numRuns: 8 } },
);

const booking = Either.getOrThrow(
  compileNorms([
    `(norm booking :description "The client requests and the server holds, then confirms.")
(message request :sender client (effect (start-instance)))
(message hold :sender server)
(message confirm :sender server (effect (end-instance)))`,
  ]),
).published;

it.prop(
  "appends one alert each time the instances a client's requests started in 7 days, and nothing has ended, reach a signature's threshold",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        conversation: fc.nat({ max: 5 }),
        /** What the server sends when the conversation has an active instance. */
        reply: fc.constantFrom("hold", "confirm"),
        days: fc.constantFrom(0, 0, 0.5, 3, 7),
      }),
      { minLength: 10, maxLength: 60 },
    ),
    fc.integer({ min: 1, max: 4 }),
  ],
  ([steps, threshold]) =>
    Effect.gen(function* () {
      /** The day each active instance started, by conversation. */
      const active = new Map<string, number>();
      const alerts: object[] = [];
      const batches = [];
      let day = 0;
      for (const [index, each] of steps.entries()) {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const type = active.has(id) ? each.reply : "request";
        const message = messageFrom(
          type === "request" ? client : "server",
          { norm: "booking", type },
          `message-${index}`,
        );
        batches.push(checked(id, day, message));
        if (type === "confirm") {
          active.delete(id);
        }
        if (type !== "request") {
          continue;
        }
        active.set(id, day);
        const today = day;
        const unfinished = [...active].filter(
          ([other, started]) =>
            other.startsWith(each.client) && started > today - 7,
        );
        if (unfinished.length === threshold) {
          alerts.push({
            type: "alert",
            conversationId: id,
            msgId: message.id,
            signature: "client-unfinished",
            client,
            messageType: request,
            reason,
          });
        }
      }
      const signatures = {
        "client-unfinished": {
          type: "threshold",
          feature: "client-unfinished-instances",
          messageType: request,
          threshold,
        },
      };
      yield* expectAlerts({
        batches,
        stored: 0,
        signatures,
        norms: booking,
        alerts,
      });
    }),
  { fastCheck: { numRuns: 8 } },
);

const probability = fc.constantFrom(0, 0.79, 0.8, 1, 1);
const TextContent = Schema.parseJson(
  Schema.Struct({
    /** The probability the provider gives each type. */
    request: Schema.Number,
    confirm: Schema.Number,
    /** Whether the provider fails to answer. */
    fails: Schema.Boolean,
  }),
);
const RequestState = Schema.parseJson(
  Schema.Struct({
    conversation: Schema.Array(
      Schema.Struct({ sender: Schema.String, text: Schema.String }),
    ),
  }),
);
type Transcript = (typeof RequestState.Type)["conversation"];

/** A provider that finds in a text the types its content says, and the conversations it was asked about. */
function textReader() {
  const asked: Transcript[] = [];
  const provider = makeDecisionProvider({
    timeoutMilliseconds: 1000,
    answer: Effect.fnUntraced(function* ({ state, questions }) {
      const { conversation } = Schema.decodeSync(RequestState)(state);
      asked.push(conversation);
      const text = conversation.at(-1)?.text ?? "";
      const content = Schema.decodeSync(TextContent)(text);
      if (content.fails) {
        return yield* new DecisionProviderError({ transient: false });
      }
      const answers = Records.map(questions, ({ instructions }) => {
        expect(instructions).toContain('"booking.');
        const isRequest = instructions.includes('"booking.request"');
        const yes = isRequest ? content.request : content.confirm;
        const probabilities = { yes, no: 1 - yes };
        return { choice: yes > 0.5 ? "yes" : "no", probabilities };
      });
      return { answers };
    }),
  });
  return { asked, provider };
}

/** A message that names its type, which the provider is not asked about. */
function typedMessage(sender: string) {
  const type = sender === "server" ? "confirm" : "request";
  const fields = { norm: "booking", type };
  const found = { request: 1, confirm: 1 };
  return { fields, text: JSON.stringify(fields), asks: false, found };
}

/** A text the provider is asked about, and the types it finds unless it fails. */
function sayWith(content: typeof TextContent.Type) {
  const text = JSON.stringify(content);
  const found = content.fails ? undefined : content;
  return { fields: say(text), text, asks: true, found };
}

/** What the messages so far count for each client. */
interface ClientCounts {
  readonly requestDays: Map<string, readonly number[]>;
  /** The day each active instance started, by conversation. */
  readonly active: Map<string, number>;
  readonly thresholds: Readonly<Record<"requests" | "unfinished", number>>;
}

/** Counts a message under the types its content says, and names the signatures it brings to their thresholds. */
function signaturesReached(
  { requestDays, active, thresholds }: ClientCounts,
  {
    id,
    agentId,
    sender,
    content,
    day,
  }: {
    id: string;
    agentId: string;
    sender: string;
    content: Omit<typeof TextContent.Type, "fails">;
    day: number;
  },
): readonly string[] {
  if (sender === "server") {
    if (content.confirm >= 0.8) {
      active.delete(id);
    }
    return [];
  }
  if (content.request < 0.8) {
    return [];
  }
  const reached: string[] = [];
  const days = [...(requestDays.get(agentId) ?? []), day];
  requestDays.set(agentId, days);
  if (reaches(thresholds.requests, days)) {
    reached.push("client-requests");
  }
  if (active.has(id)) {
    return reached;
  }
  active.set(id, day);
  const own = [...active].filter(([other]) => other.startsWith(agentId));
  if (
    reaches(
      thresholds.unfinished,
      own.map(([, started]) => started),
    )
  ) {
    reached.push("client-unfinished");
  }
  return reached;
}

it.prop(
  "counts each allowed say under the types inferred from its text, in order with typed messages, and after a restart keeps those counts without asking again",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        conversation: fc.nat({ max: 2 }),
        fromServer: fc.boolean(),
        allowed: fc.constantFrom(true, true, true, false),
        content: fc.record({
          request: probability,
          confirm: probability,
          fails: fc.constantFrom(false, false, false, true),
        }),
        /** Whether the message names its type instead of saying it in a text. */
        typed: fc.boolean(),
        days: fc.constantFrom(0, 0, 0.5, 1, 3),
      }),
      { minLength: 20, maxLength: 40 },
    ),
    /** After which step monitoring restarts. */
    fc.integer({ min: 6, max: 19 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 3 }),
  ],
  ([steps, restart, requests, unfinished]) =>
    Effect.gen(function* () {
      const transcripts = new Map<string, Transcript>();
      const counts: ClientCounts = {
        requestDays: new Map(),
        active: new Map(),
        thresholds: { requests, unfinished },
      };
      const batches: Array<ReturnType<typeof checked>> = [];
      const expected: Array<{
        asked: Transcript[];
        /** How many events hold the inferred types. */
        inferred: number;
        alerts: object[];
      }> = [];
      let day = 0;
      for (const { client: agentId, content, ...each } of steps) {
        day += each.days;
        const client = agent(agentId);
        const id = `${agentId}-${each.conversation}`;
        const earlier = batches.filter(
          ([stored]) => stored?.conversationId === id,
        );
        const sender =
          each.fromServer && earlier.length > 0 ? "server" : "client";
        const { fields, text, asks, found } = each.typed
          ? typedMessage(sender)
          : sayWith(content);
        // Message IDs repeat, within a conversation and between two.
        const message = messageFrom(
          sender === "server" ? "server" : client,
          fields,
          `message-${earlier.length % 2}`,
        );
        batches.push(checked(id, day, message, each.allowed));
        if (!each.allowed) {
          expected.push({ asked: [], inferred: 0, alerts: [] });
          continue;
        }

        const transcript = [...(transcripts.get(id) ?? []), { sender, text }];
        transcripts.set(id, transcript);
        const reached = found
          ? signaturesReached(counts, {
              id,
              agentId,
              sender,
              content: found,
              day,
            })
          : [];
        const alerts = reached.map((signature) => ({
          type: "alert",
          conversationId: id,
          msgId: message.id,
          signature,
          client,
          messageType: request,
          reason,
        }));
        const asked = asks ? [transcript] : [];
        const inferred = asks && found ? 1 : 0;
        expected.push({ asked, inferred, alerts });
      }

      const signature = { type: "threshold", messageType: request };
      const { asked, provider } = textReader();
      const settings = {
        signatures: {
          "client-requests": {
            ...signature,
            feature: "client-message-type-load",
            threshold: requests,
          },
          "client-unfinished": {
            ...signature,
            feature: "client-unfinished-instances",
            threshold: unfinished,
          },
        },
        norms: [...messageNorms.published, ...booking],
        typeInference: { provider },
      };
      const { sql, url } = yield* openTestDatabase();
      const store = yield* openEvents(url);
      for (const [from, to] of [
        [0, restart],
        [restart, steps.length],
      ]) {
        const soFar = expected.slice(0, to);
        const asks = soFar.flatMap((each) => each.asked);
        const alerts = soFar.flatMap((each) => each.alerts);
        const appended = yield* alertsAfter(
          { sql, store },
          batches.slice(from, to),
          settings,
          alerts.length + Num.sumAll(soFar.map((each) => each.inferred)),
          () => asked.length >= asks.length,
        );
        expect(asked).toEqual(asks);
        expect(appended).toEqual(alerts);
      }
    }),
  { fastCheck: { numRuns: 8 } },
);

it("counts a say once in each of two servers that share the database", () =>
  Effect.gen(function* () {
    const { sql, url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    const { provider } = textReader();
    const signatures = Schema.decodeUnknownSync(signatureSettings)({
      "client-requests": {
        type: "threshold",
        feature: "client-message-type-load",
        messageType: request,
        threshold: 2,
      },
    });
    const typeInference = { provider };
    const starting = startMonitoring(store, booking, signatures, typeInference);
    yield* Effect.all([starting, starting]);
    const text = JSON.stringify({ request: 1, confirm: 0, fails: false });
    for (const id of ["first", "second"]) {
      const message = messageFrom(agent("one"), say(text), id);
      yield* store.append(checked(id, 0, message));
    }

    const alerts = sql<{ conversation: string }>`
      SELECT conversation_id AS conversation FROM events
      WHERE payload ->> 'type' = 'alert'`;
    const bothAlerted = Effect.repeat(alerts, {
      until: (rows) => rows.length >= 2,
      schedule: Schedule.spaced("50 millis"),
    });
    yield* Effect.timeout(bothAlerted, "10 seconds");
    const found = yield* alerts;
    expect(found).toEqual([
      { conversation: "second" },
      { conversation: "second" },
    ]);
    const inferred = yield* sql`
      SELECT 1 FROM events WHERE payload ->> 'type' = 'inferred-types'`;
    expect(inferred).toHaveLength(2);
  }));

it("stores an alert before it asks about the next message", () =>
  Effect.gen(function* () {
    const { sql, url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    const answers = { choice: "yes", probabilities: { yes: 1, no: 0 } };
    const provider = makeDecisionProvider({
      timeoutMilliseconds: 60_000,
      answer: ({ state, questions }) =>
        state.includes("unanswered")
          ? Effect.never
          : Effect.succeed({ answers: Records.map(questions, () => answers) }),
    });
    const signatures = {
      "client-requests": {
        type: "threshold",
        feature: "client-message-type-load",
        messageType: request,
        threshold: 1,
      },
    };
    const batches = ["answered", "unanswered"].map((text) =>
      checked(text, 0, messageFrom(agent("one"), say(text), text)),
    );
    const typeInference = { provider };
    const appended = yield* alertsAfter(
      { sql, store },
      batches,
      { signatures, norms: booking, typeInference },
      2,
      () => true,
    );
    expect(appended).toMatchObject([{ conversationId: "answered" }]);
  }));
