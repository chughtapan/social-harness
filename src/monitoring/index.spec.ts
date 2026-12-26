/** @file What docs/concepts/monitoring.md says of signatures, alerts and inferred message types, over an event store. */

import { SqlClient } from "@effect/sql";
import { scopedLive as it } from "@effect/vitest";
import {
  Clock,
  ConfigProvider,
  Duration,
  Effect,
  Either,
  FastCheck as fc,
  Number as Num,
  Record as Records,
  Schedule,
  Schema,
  Struct,
} from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../../tests/support/database.js";
import { agent, messageFrom, say } from "../../tests/support/host.js";
import {
  createEventStore,
  type EventStore,
  type StoredEvent,
} from "../database.js";
import {
  DecisionProviderError,
  makeDecisionProvider,
} from "../decision-provider.js";
import { ConversationId, type Message } from "../messages.js";
import { MESSAGE_NORM, type Norm, parseNorm } from "../norms/index.js";
import {
  monitoringConfig,
  signatureConfig,
  startMonitoring,
  type TypeInferenceConfig,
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

/** The system's clock with every sleep cut to a few milliseconds, so that monitoring does not wait between reads. */
const quickClock = Object.assign(Clock.make(), {
  sleep: () => Clock.make().sleep(Duration.millis(5)),
});

/** The documentation leaves the wording to the signature. */
const reason: unknown = expect.any(String);

/** How long a test waits for monitoring before it fails. */
const WAIT = "10 seconds";

/** Names the barrier's signature, and starts the ID of each barrier's conversation, message and Client Agent. */
const BARRIER = "barrier";

/**
 * Raises an alert at each barrier, which is the first conversation of a Client
 * Agent of its own. It raises alerts at the other clients' conversations too,
 * and `alertsIn` leaves out them all.
 */
const barrierSignature = {
  type: "client-conversations-started",
  windowHours: 1,
  threshold: 1,
};

const isRaisedByBarrier = Schema.is(
  Schema.Struct({ signature: Schema.Literal(BARRIER) }),
);

const openStore = Effect.fn(function* () {
  const { sql } = yield* openTestDatabase();
  const store = yield* createEventStore().pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  return { sql, store };
});

/** One submitted message and the firewall's result. */
interface Submitted {
  readonly conversationId: string;
  /** When the message arrived, in days. */
  readonly day: number;
  readonly message: Message;
  /** Default true. Whether the firewall allowed the message. */
  readonly allowed?: boolean;
}

/** What monitoring runs in a test: the signatures as their files hold them, under their names. */
interface Monitored {
  readonly signatures: Readonly<Record<string, object>>;
  readonly norms: readonly Norm[];
  readonly typeInference?: TypeInferenceConfig;
}

/** Starts monitoring, stores the messages, and returns the store's alerts once monitoring has observed them all. Monitoring stops when it returns. */
const alertsAfter = Effect.fn(function* ({
  store,
  submitted,
  ...monitored
}: Monitored & {
  readonly store: EventStore;
  readonly submitted: readonly Submitted[];
}) {
  yield* monitorQuickly(store, monitored);
  yield* submit(store, submitted);
  yield* caughtUp(store);
  return yield* alertsIn(store);
}, Effect.scoped);

/** Starts monitoring with the signatures and the barrier's, on a clock that does not wait. */
const monitorQuickly = Effect.fn(function* (
  store: EventStore,
  { signatures, norms, typeInference }: Monitored,
) {
  const decoded = Schema.decodeUnknownSync(signatureConfig)({
    ...signatures,
    [BARRIER]: barrierSignature,
  });
  yield* Effect.withClock(
    startMonitoring(store, norms, { signatures: decoded, typeInference }),
    quickClock,
  );
});

/** Stores each message with its firewall result, in order. */
const submit = (store: EventStore, submitted: readonly Submitted[]) =>
  Effect.forEach(submitted, (each) => store.append(eventsOf(each)), {
    concurrency: 1,
    discard: true,
  });

/** The message and the firewall's result, as the store holds them. */
function eventsOf({ message, day, allowed = true, ...submitted }: Submitted) {
  const conversationId = ConversationId.make(submitted.conversationId);
  const timestamp = Math.round(Duration.toMillis(Duration.days(day)));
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

/**
 * Returns once monitoring has observed every event stored before the call, and
 * so has appended every alert it raises for them.
 *
 * Stores a barrier: a blocked message that starts a conversation of a Client
 * Agent no other message has. Monitoring observes events in order and appends
 * the alerts of one before it reads the next, so the barrier's alert follows
 * every alert of the events before it. A blocked message is not delivered, so
 * no count of messages, instances or clients of a message type includes it,
 * and no type is inferred for it. Its Client Agent has no instance to abandon.
 * A signature under test that counts the conversations each Client Agent starts
 * does count it, for the barrier's Client Agent alone, and `alertsIn` leaves
 * out what it raises there.
 */
const caughtUp = Effect.fn(function* (store: EventStore) {
  // The cursor grows with each barrier, so no two share an ID.
  const id = `${BARRIER}-${yield* store.lastCursor}`;
  const message = messageFrom(agent(id), say(id), id);
  yield* submit(store, [
    { conversationId: id, day: 0, message, allowed: false },
  ]);
  const conversationId = ConversationId.make(id);
  const raised = Effect.repeat(store.readPage({ conversationId }), {
    until: ({ entries }) => entries.some(({ type }) => type === "alert"),
    schedule: Schedule.spaced("10 millis"),
  });
  yield* Effect.timeout(raised, WAIT);
});

/** The store's alerts in order, as monitoring appended them, less those a barrier is behind. */
const alertsIn = Effect.fn(function* (store: EventStore) {
  const alerts: object[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = yield* store.readPage({ cursor });
    for (const event of page.entries) {
      if (event.type === "alert" && !isBarrier(event)) {
        alerts.push(Struct.omit(event, "cursor", "timestamp", "messageEvent"));
      }
    }
    if (!page.hasMore) {
      return alerts;
    }
    cursor = page.cursor;
  }
});

/** Whether the barrier's signature raised the alert, or another signature raised it at a barrier. */
function isBarrier(alert: StoredEvent) {
  const isAtBarrier = alert.conversationId.startsWith(`${BARRIER}-`);
  return isAtBarrier || isRaisedByBarrier(alert);
}

/** A submitted message, and what each alert it raises has beside its conversation, message and reason. */
interface Submission extends Submitted {
  readonly alerts: readonly object[];
}

/** Stores the first `stored` submissions, starts monitoring, stores the rest, and expects exactly the alerts of the rest. */
const expectAlerts = Effect.fn(function* ({
  submissions,
  stored,
  ...monitored
}: Monitored & {
  readonly submissions: readonly Submission[];
  readonly stored: number;
}) {
  const { store } = yield* openStore();
  yield* submit(store, submissions.slice(0, stored));
  const later = submissions.slice(stored);
  const appended = yield* alertsAfter({
    store,
    submitted: later,
    ...monitored,
  });
  expect(appended).toEqual(later.flatMap(alertsOf));
});

/** The alerts that the documentation says the submission raises, as `alertsIn` returns them. */
function alertsOf({ conversationId, message, alerts }: Submission) {
  return alerts.map((alert) => ({
    type: "alert",
    conversationId,
    msgId: message.id,
    reason,
    ...alert,
  }));
}

/** What the signatures count of one submission. */
interface Counted {
  readonly agentId: string;
  readonly day: number;
  readonly starts: boolean;
  readonly requests: boolean;
}

/** The value each signature reads at `day`, for this client or the whole server, over windows in days. */
function valuesAt(
  counted: readonly Counted[],
  agentId: string,
  day: number,
  windows = { client: 7, server: 1 / 24 },
) {
  const own = counted.filter(
    (each) => each.agentId === agentId && each.day > day - windows.client,
  );
  const recent = counted.filter(
    (each) => each.requests && each.day > day - windows.server,
  );
  return {
    "client-conversations": own.filter((each) => each.starts).length,
    "client-requests": own.filter((each) => each.requests).length,
    requests: recent.length,
    "requesting-clients": new Set(recent.map((each) => each.agentId)).size,
  };
}

it.prop(
  "appends one alert each time a client's conversations or messages of a type, or a type's messages or clients, reach a signature's threshold in its window, and none for what was stored before it started",
  [
    fc.array(submission, { minLength: 10, maxLength: 60 }),
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 2 }),
    /** In days. */
    fc.record({
      client: fc.constantFrom(1, 7),
      server: fc.constantFrom(1 / 24, 1),
    }),
  ],
  ([steps, stored, conversations, requests, clients, windows]) =>
    Effect.gen(function* () {
      const signatures = {
        "client-conversations": {
          type: "client-conversations-started",
          windowHours: windows.client * 24,
          threshold: conversations,
        },
        "client-requests": {
          type: "client-messages-delivered",
          windowHours: windows.client * 24,
          messageType: request,
          threshold: requests,
        },
        requests: {
          type: "total-messages-delivered",
          windowHours: windows.server * 24,
          messageType: request,
          threshold: requests,
        },
        "requesting-clients": {
          type: "message-type-clients",
          windowHours: windows.server * 24,
          messageType: request,
          threshold: clients,
        },
      };

      const started = new Set<string>();
      const counted: Counted[] = [];
      let day = 0;
      const submissions = steps.map((each, index): Submission => {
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
        const before = valuesAt(counted, each.client, day, windows);
        const isRequest = each.allowed && each.fields === request;
        counted.push({
          agentId: each.client,
          day,
          starts,
          requests: isRequest,
        });
        const after = valuesAt(counted, each.client, day, windows);
        const thresholds = [
          ["client-conversations", conversations, { client }],
          ["client-requests", requests, { client, messageType: request }],
          ["requests", requests, { messageType: request }],
          ["requesting-clients", clients, { messageType: request }],
        ] as const;
        const reached = thresholds.filter(
          ([signature, threshold]) =>
            before[signature] < threshold && after[signature] >= threshold,
        );
        const alerts = reached.map(([signature, , about]) => ({
          ...about,
          signature,
        }));
        const { allowed } = each;
        return { conversationId: id, day, message, allowed, alerts };
      });

      yield* expectAlerts({ submissions, stored, signatures, norms: [] });
    }),
  { fastCheck: { numRuns: 8 } },
);

/** When a count rose, and by how much. */
type Rise = readonly [time: number, rise: number];

/** What the running sum loses between two times in hours, at twice the usual rate of each hour. */
function drained(rises: readonly Rise[], from: number, to: number) {
  let total = 0;
  for (let hour = Math.floor(from); hour < to; hour += 1) {
    const length = Math.min(to, hour + 1) - Math.max(from, hour);
    total += 2 * usualRise(rises, hour) * length;
  }
  return total;
}

/** The usual rise in the hour of `at`. An hour's rises count from the third hour after it, and half as much a day later. */
function usualRise(rises: readonly Rise[], at: number) {
  const decay = 2 ** (-1 / 24);
  const parts = rises.map(([hour, rise]) => {
    const age = Math.floor(at) - 3 - Math.floor(hour);
    return age < 0 ? 0 : rise * (1 - decay) * decay ** age;
  });
  return Num.sumAll(parts);
}

it.prop(
  "appends one alert each time a running sum that drains at twice the usual rate reaches its threshold, and none while the count is below the base threshold",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        days: fc.constantFrom(0, 0, 1 / 64, 1 / 64, 1 / 8, 0.5),
      }),
      { minLength: 20, maxLength: 80 },
    ),
    fc.constantFrom(
      ["total-messages-delivered-increase", "requests"] as const,
      ["message-type-clients-increase", "requesting-clients"] as const,
    ),
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 5 }),
    fc.integer({ min: 1, max: 3 }),
  ],
  ([steps, [type, value], stored, increaseThreshold, threshold]) =>
    Effect.gen(function* () {
      const counted: Counted[] = [];
      const rises: Rise[] = [];
      let day = 1;
      let sum = 0;
      const submissions = steps.map((each, index): Submission => {
        sum = Math.max(
          0,
          sum - drained(rises, day * 24, (day + each.days) * 24),
        );
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${index}`;
        const message = messageFrom(client, request, `message-${index}`);
        const before = valuesAt(counted, each.client, day)[value];
        counted.push({
          agentId: each.client,
          day,
          starts: true,
          requests: true,
        });
        const after = valuesAt(counted, each.client, day)[value];
        const wasReached = sum >= increaseThreshold && before >= threshold;
        sum += after - before;
        rises.push([day * 24, after - before]);
        const isReached = sum >= increaseThreshold && after >= threshold;
        const alert = { signature: "increase", messageType: request };
        const alerts = isReached && !wasReached ? [alert] : [];
        return { conversationId: id, day, message, alerts };
      });
      const signatures = {
        increase: {
          type,
          messageType: request,
          windowHours: 1,
          increaseThreshold,
          threshold,
        },
      };
      yield* expectAlerts({ submissions, stored, signatures, norms: [] });
    }),
  { fastCheck: { numRuns: 12 } },
);

/** Follows the instances that started in 7 days less those that ended. Returns whether they newly reach the threshold. */
function startedLessEnded(threshold: number) {
  const changes: Rise[] = [];
  let wasReached = false;
  return (day: number, by: number) => {
    const inWindow = changes.filter(([other]) => other > day - 7);
    const before = Num.sumAll(inWindow.map(([, each]) => each));
    changes.push([day, by]);
    const stays = wasReached && before >= threshold;
    wasReached = before + by >= threshold;
    return wasReached && !stays;
  };
}

const plainText = [MESSAGE_NORM];

const booking = [
  Either.getOrThrow(
    parseNorm(
      `(norm booking :description "The client requests and the server holds, then confirms.")
(message request :sender client (effect (start-instance)))
(message hold :sender server)
(message confirm :sender server (effect (end-instance)))`,
    ),
  ),
];

it.prop(
  "appends one alert each time the instances that started in a client's conversations in 7 days, less those that ended, reach a signature's threshold",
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
      const active = new Set<string>();
      const balances = new Map(
        agentIds.map((agentId) => [agentId, startedLessEnded(threshold)]),
      );
      let day = 0;
      const submissions = steps.map((each, index): Submission => {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const type = active.has(id) ? each.reply : "request";
        const message = messageFrom(
          type === "request" ? client : "server",
          { norm: "booking", type },
          `message-${index}`,
        );
        const submitted = { conversationId: id, day, message };
        if (type === "hold") {
          return { ...submitted, alerts: [] };
        }
        const starts = type === "request";
        if (starts) {
          active.add(id);
        } else {
          active.delete(id);
        }
        const isReached = balances.get(each.client)?.(day, starts ? 1 : -1);
        const alert = {
          signature: "client-unfinished",
          norm: "booking",
          client,
        };
        return { ...submitted, alerts: isReached === true ? [alert] : [] };
      });
      const signatures = {
        "client-unfinished": {
          type: "client-unfinished-instances",
          norm: "booking",
          windowHours: 7 * 24,
          threshold,
        },
      };
      yield* expectAlerts({
        submissions,
        stored: 0,
        signatures,
        norms: booking,
      });
    }),
  { fastCheck: { numRuns: 8 } },
);

/** The score of an abuser, and the highest a score can be. */
const highestScore = Math.log(0.99 / 0.05);

/** What one client has done with the instances it started. */
interface Standing {
  score: number;
  /** The last allowed message of each open instance, by conversation. */
  readonly open: Map<
    string,
    { readonly minute: number; readonly held: boolean }
  >;
}

/** Moves the score for the instances a message shows are abandoned or ended. A request starts its conversation. Returns whether the score newly reached that of an abuser. */
function updateScore(
  standing: Standing,
  message: {
    readonly id: string;
    readonly minute: number;
    readonly type: "request" | "hold" | "confirm";
    readonly allowed: boolean;
    readonly usualAbandonment: number;
  },
) {
  const { id, minute, type, allowed, usualAbandonment } = message;
  const wasReached = standing.score === highestScore;
  for (const [other, last] of standing.open) {
    const isLate = minute - last.minute > 30;
    if (last.held && (type === "request" || isLate)) {
      standing.open.delete(other);
      const abandoned = Math.log(0.8 / usualAbandonment);
      standing.score = Math.min(highestScore, standing.score + abandoned);
    }
  }
  if (allowed && type === "confirm" && standing.open.delete(id)) {
    const ended = Math.log(0.2 / (1 - usualAbandonment));
    standing.score = Math.max(0, standing.score + ended);
  }
  const continues = type === "hold" && standing.open.has(id);
  if (allowed && (type === "request" || continues)) {
    standing.open.set(id, { minute, held: type === "hold" });
  }
  return standing.score === highestScore && !wasReached;
}

it.prop(
  "appends one alert each time a client's score, which rises with each instance it abandons and falls with each that ends, reaches that of an abuser",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        type: fc.constantFrom<"request" | "hold" | "confirm">(
          "request",
          "request",
          "hold",
          "hold",
          "confirm",
          "confirm",
        ),
        /** Which of the client's last conversations the server answers in. */
        back: fc.nat({ max: 2 }),
        allowed: fc.constantFrom(true, true, true, false),
        minutes: fc.constantFrom(0, 29, 29, 31, 24 * 60),
      }),
      { minLength: 20, maxLength: 80 },
    ),
    fc.integer({ min: 0, max: 10 }),
    fc.constantFrom(0.1, 0.3),
  ],
  ([steps, stored, usualAbandonment]) =>
    Effect.gen(function* () {
      const standings = new Map<string, Standing>(
        agentIds.map((agentId) => [agentId, { score: 0, open: new Map() }]),
      );
      const requested: string[] = [];
      let minute = 0;
      const submissions = steps.map((each, index): Submission => {
        minute += each.minutes;
        const client = agent(each.client);
        const answered = requested
          .filter((id) => id.startsWith(each.client))
          .at(-1 - each.back);
        const starts = each.type === "request" || answered === undefined;
        const type = starts ? "request" : each.type;
        const allowed = starts || each.allowed;
        const id = starts ? `${each.client}-${index}` : answered;
        if (starts) {
          requested.push(id);
        }
        const message = messageFrom(
          starts ? client : "server",
          { norm: "booking", type },
          `message-${index}`,
        );
        const day = minute / (24 * 60);
        const submitted = { conversationId: id, day, message, allowed };
        const standing = standings.get(each.client);
        if (standing === undefined) {
          return { ...submitted, alerts: [] };
        }
        const newlyReached = updateScore(standing, {
          id,
          minute,
          type,
          allowed,
          usualAbandonment,
        });
        const alert = { client, signature: "abuser" };
        return { ...submitted, alerts: newlyReached ? [alert] : [] };
      });
      const signatures = {
        abuser: { type: "client-abandonment", usualAbandonment },
      };
      yield* expectAlerts({
        submissions,
        stored,
        signatures,
        norms: booking,
      });
    }),
  { fastCheck: { numRuns: 40 } },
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

/** What monitoring sends with its questions about a say. */
const AskedState = Schema.parseJson(
  Schema.Struct({
    questionEdition: Schema.NonEmptyString,
    conversation: Schema.Array(Schema.Struct({ text: Schema.String })),
  }),
);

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
  /** The conversations with an active instance. */
  readonly active: Set<string>;
  readonly balances: ReadonlyMap<string, ReturnType<typeof startedLessEnded>>;
  /** The threshold of the requests. */
  readonly requests: number;
}

/** Counts a message under the types its content says, and names the signatures it brings to their thresholds. */
function signaturesReached(
  { requestDays, active, balances, requests }: ClientCounts,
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
  const isRequest = sender === "client" && content.request >= 0.8;
  const isConfirm = sender === "server" && content.confirm >= 0.8;
  const reached: string[] = [];
  if (isRequest) {
    const days = [...(requestDays.get(agentId) ?? []), day];
    requestDays.set(agentId, days);
    if (reaches(requests, days)) {
      reached.push("client-requests");
    }
  }
  const starts = isRequest && !active.has(id);
  const ends = isConfirm && active.delete(id);
  if (starts) {
    active.add(id);
  }
  const isReached =
    (starts || ends) && balances.get(agentId)?.(day, starts ? 1 : -1);
  if (isReached === true) {
    reached.push("client-unfinished");
  }
  return reached;
}

/** A submission, and the conversations the provider is asked about at it. */
interface Asking extends Submission {
  readonly asked: readonly Transcript[];
}

/** Whether the client's last 7 days reach the threshold at the last of these days, and did not without it. */
function reaches(threshold: number, days: readonly number[]) {
  const last = days.at(-1) ?? 0;
  return days.filter((day) => day > last - 7).length === threshold;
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
        active: new Set(),
        balances: new Map(
          agentIds.map((agentId) => [agentId, startedLessEnded(unfinished)]),
        ),
        requests,
      };
      /** How many messages each conversation has. */
      const lengths = new Map<string, number>();
      let day = 0;
      const submissions = steps.map((step): Asking => {
        const { client: agentId, content, ...each } = step;
        day += each.days;
        const client = agent(agentId);
        const id = `${agentId}-${each.conversation}`;
        const earlier = lengths.get(id) ?? 0;
        lengths.set(id, earlier + 1);
        const sender = each.fromServer && earlier > 0 ? "server" : "client";
        const { fields, text, asks, found } = each.typed
          ? typedMessage(sender)
          : sayWith(content);
        // Message IDs repeat, within a conversation and between two.
        const message = messageFrom(
          sender === "server" ? "server" : client,
          fields,
          `message-${earlier % 2}`,
        );
        const { allowed } = each;
        const submitted = { conversationId: id, day, message, allowed };
        if (!allowed) {
          return { ...submitted, asked: [], alerts: [] };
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
          signature,
          client,
          ...(signature === "client-requests"
            ? { messageType: request }
            : { norm: "booking" }),
        }));
        return { ...submitted, asked: asks ? [transcript] : [], alerts };
      });

      const { asked, provider } = textReader();
      const config = {
        signatures: {
          "client-requests": {
            type: "client-messages-delivered",
            messageType: request,
            windowHours: 7 * 24,
            threshold: requests,
          },
          "client-unfinished": {
            type: "client-unfinished-instances",
            norm: "booking",
            windowHours: 7 * 24,
            threshold: unfinished,
          },
        },
        norms: [...plainText, ...booking],
        typeInference: { provider, minimumProbability: 0.8 },
      };
      const { store } = yield* openStore();
      for (const [from, to] of [
        [0, restart],
        [restart, steps.length],
      ]) {
        const soFar = submissions.slice(0, to);
        const appended = yield* alertsAfter({
          store,
          submitted: submissions.slice(from, to),
          ...config,
        });
        expect(asked).toEqual(soFar.flatMap((each) => each.asked));
        expect(appended).toEqual(soFar.flatMap(alertsOf));
      }
    }),
  { fastCheck: { numRuns: 8 } },
);

it("stores an alert before it asks about the next message", () =>
  Effect.gen(function* () {
    const { store } = yield* openStore();
    const answers = { choice: "yes", probabilities: { yes: 1, no: 0 } };
    const askedNext = yield* Effect.makeLatch();
    const provider = makeDecisionProvider({
      timeoutMilliseconds: 60_000,
      answer: Effect.fnUntraced(function* ({ state, questions }) {
        if (state.includes("unanswered")) {
          yield* askedNext.open;
          return yield* Effect.never;
        }
        return { answers: Records.map(questions, () => answers) };
      }),
    });
    const signatures = {
      "client-requests": {
        type: "client-messages-delivered",
        messageType: request,
        windowHours: 1,
        threshold: 1,
      },
    };
    const submitted = ["answered", "unanswered"].map((text) => ({
      conversationId: text,
      day: 0,
      message: messageFrom(agent("one"), say(text), text),
    }));
    const typeInference = { provider, minimumProbability: 0.8 };
    yield* monitorQuickly(store, { signatures, norms: booking, typeInference });
    yield* submit(store, submitted);
    yield* Effect.timeout(askedNext.await, WAIT);
    const appended = yield* alertsIn(store);
    expect(appended).toMatchObject([{ conversationId: "answered" }]);
  }));

it("starts once the database answers again, and then raises the alerts of the messages that follow", () =>
  Effect.gen(function* () {
    const { sql, store } = yield* openStore();
    const signatures = {
      "client-conversations": {
        type: "client-conversations-started",
        windowHours: 1,
        threshold: 1,
      },
    };
    yield* sql`ALTER TABLE events RENAME TO unreachable`;
    const restoring = Effect.gen(function* () {
      yield* Effect.sleep("300 millis");
      yield* sql`ALTER TABLE unreachable RENAME TO events`;
    });
    yield* Effect.forkScoped(restoring);
    const message = messageFrom(agent("one"), say("hello"), "hello");
    const appended = yield* alertsAfter({
      store,
      submitted: [{ conversationId: "later", day: 0, message }],
      signatures,
      norms: plainText,
    });
    expect(appended).toMatchObject([{ conversationId: "later" }]);
  }));

it("runs nothing without signature files, and refuses a text that is not a signature, a norm or message type that is not published, and type inference without a decision provider, saying what to fix", () =>
  Effect.gen(function* () {
    const count = { windowHours: 1, threshold: 2 };
    const started = { type: "client-conversations-started", ...count };
    const configOf = (signature: object) =>
      monitoringConfig(booking, new Map([["busy", JSON.stringify(signature)]]));
    expect(yield* monitoringConfig(booking, new Map())).toBeUndefined();
    expect(yield* configOf(started)).toBeDefined();

    const refusals: ReadonlyArray<readonly [object, string]> = [
      [{ ...started, threshold: 0 }, "The signatures are invalid"],
      [
        { type: "client-unfinished-instances", norm: "missing", ...count },
        "busy names missing, which is not published",
      ],
      [
        {
          type: "total-messages-delivered",
          messageType: { norm: "booking", type: "missing" },
          ...count,
        },
        "busy names booking.missing, which is not published",
      ],
    ];
    for (const [signature, said] of refusals) {
      const refused = yield* Effect.flip(configOf(signature));
      expect([signature, refused]).toEqual([
        signature,
        expect.stringContaining(said),
      ]);
    }
    const inferring = ConfigProvider.fromMap(
      new Map([["SHARNESS_INFER_MESSAGE_TYPES", "true"]]),
    );
    const withoutProvider = Effect.withConfigProvider(
      configOf(started),
      inferring,
    );
    expect(yield* Effect.flip(withoutProvider)).toContain(
      "SHARNESS_INFER_MESSAGE_TYPES is on",
    );
  }));

it("asks about a say with the edition of its questions and at most the latest fifty messages of its conversation", () =>
  Effect.gen(function* () {
    const { store } = yield* openStore();
    const asked: string[][] = [];
    const answer = { choice: "no", probabilities: { yes: 0, no: 1 } };
    const provider = makeDecisionProvider({
      timeoutMilliseconds: 1000,
      answer: ({ state, questions }) =>
        Effect.sync(() => {
          const { conversation } = Schema.decodeSync(AskedState)(state);
          asked.push(conversation.map(({ text }) => text));
          return { answers: Records.map(questions, () => answer) };
        }),
    });
    const texts = Array.from({ length: 60 }).map(
      (...[, index]) => `text-${index}`,
    );
    const submitted = texts.map((text) => ({
      conversationId: "long",
      day: 0,
      message: messageFrom(agent("one"), say(text), text),
    }));
    yield* alertsAfter({
      store,
      submitted,
      signatures: {},
      norms: [...plainText, ...booking],
      typeInference: { provider, minimumProbability: 0.8 },
    });
    expect(asked).toEqual(
      texts.map((...[, index]) =>
        texts.slice(Math.max(0, index - 49), index + 1),
      ),
    );
  }));
