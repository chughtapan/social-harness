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

/** The documentation leaves the wording to the signature. */
const reason: unknown = expect.any(String);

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
  const expected = alerts.map((alert) => ({ type: "alert", reason, ...alert }));
  expect(appended).toEqual(expected);
});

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
  ([submissions, stored, conversations, requests, clients, windows]) =>
    Effect.gen(function* () {
      const signatures = {
        "client-conversations": {
          type: "threshold",
          feature: "client-conversation-load",
          windowHours: windows.client * 24,
          threshold: conversations,
        },
        "client-requests": {
          type: "threshold",
          feature: "client-message-type-load",
          windowHours: windows.client * 24,
          messageType: request,
          threshold: requests,
        },
        requests: {
          type: "threshold",
          feature: "message-type-load",
          windowHours: windows.server * 24,
          messageType: request,
          threshold: requests,
        },
        "requesting-clients": {
          type: "threshold",
          feature: "message-type-clients",
          windowHours: windows.server * 24,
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
        for (const [signature, threshold, about] of thresholds) {
          const reached =
            before[signature] < threshold && after[signature] >= threshold;
          if (index >= stored && reached) {
            alerts.push({
              ...about,
              conversationId: id,
              msgId: message.id,
              signature,
            });
          }
        }
      }

      yield* expectAlerts({ batches, stored, signatures, norms: [], alerts });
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
    fc.constantFrom(["message-type-load", "requests"] as const, [
      "message-type-clients",
      "requesting-clients",
    ] as const),
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 5 }),
    fc.integer({ min: 1, max: 3 }),
  ],
  ([steps, [feature, value], stored, threshold, baseThreshold]) =>
    Effect.gen(function* () {
      const counted: Counted[] = [];
      const rises: Rise[] = [];
      const alerts: object[] = [];
      const batches = [];
      let day = 1;
      let sum = 0;
      for (const [index, each] of steps.entries()) {
        sum = Math.max(
          0,
          sum - drained(rises, day * 24, (day + each.days) * 24),
        );
        day += each.days;
        const id = `${each.client}-${index}`;
        const message = messageFrom(
          agent(each.client),
          request,
          `message-${index}`,
        );
        batches.push(checked(id, day, message));
        const before = valuesAt(counted, each.client, day)[value];
        counted.push({
          agentId: each.client,
          day,
          starts: true,
          requests: true,
        });
        const after = valuesAt(counted, each.client, day)[value];
        const wasReached = sum >= threshold && before >= baseThreshold;
        sum += after - before;
        rises.push([day * 24, after - before]);
        const isReached = sum >= threshold && after >= baseThreshold;
        if (index >= stored && isReached && !wasReached) {
          alerts.push({
            conversationId: id,
            msgId: message.id,
            signature: "surge",
            messageType: request,
          });
        }
      }
      const signatures = {
        surge: {
          type: "cusum",
          feature,
          messageType: request,
          windowHours: 1,
          threshold,
          baseThreshold,
        },
      };
      yield* expectAlerts({ batches, stored, signatures, norms: [], alerts });
    }),
  { fastCheck: { numRuns: 12 } },
);

/** Generates the levels of a threshold. The second starts at one of these values. */
const levelsFrom = (...values: readonly number[]) =>
  fc
    .record({
      first: fc.integer({ min: 1, max: 5 }),
      from: fc.constantFrom(...values),
      second: fc.integer({ min: 1, max: 5 }),
    })
    .map(
      ({ first, from, second }) =>
        [
          { from: 0, threshold: first },
          { from, threshold: second },
        ] as const,
    );

/** Follows one count against a threshold that moves. Returns whether the count newly reaches it. */
function movingThreshold([first, second]: readonly [
  { readonly threshold: number },
  { readonly from: number; readonly threshold: number },
]) {
  let wasReached = false;
  return (at: number, before: number, after: number) => {
    const { threshold } = at >= second.from ? second : first;
    const stays = wasReached && before >= threshold;
    wasReached = after >= threshold;
    return wasReached && !stays;
  };
}

it.prop(
  "appends one alert each time a type's messages or clients in an hour reach the threshold for the usual number of conversations started in an hour",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        days: fc.constantFrom(0, 0, 1 / 64, 1 / 64, 1 / 8, 0.5),
        /** Whether the firewall allows the message. A blocked one still starts its conversation. */
        allowed: fc.constantFrom(true, true, true, false),
      }),
      { minLength: 20, maxLength: 80 },
    ),
    fc.constantFrom(["message-type-load", "requests"] as const, [
      "message-type-clients",
      "requesting-clients",
    ] as const),
    fc.integer({ min: 0, max: 10 }),
    levelsFrom(0.1, 0.3, 0.6),
  ],
  ([steps, [feature, value], stored, levels]) =>
    Effect.gen(function* () {
      const counted: Counted[] = [];
      const starts: Rise[] = [];
      const newlyReached = movingThreshold(levels);
      const alerts: object[] = [];
      const batches = [];
      let day = 1;
      for (const [index, { client, days, allowed }] of steps.entries()) {
        day += days;
        const id = `${client}-${index}`;
        const message = messageFrom(agent(client), request, `message-${index}`);
        batches.push(checked(id, day, message, allowed));
        const load = usualRise(starts, day * 24);
        starts.push([day * 24, 1]);
        if (!allowed) {
          continue;
        }
        const before = valuesAt(counted, client, day)[value];
        counted.push({ agentId: client, day, starts: true, requests: true });
        const after = valuesAt(counted, client, day)[value];
        if (newlyReached(load, before, after) && index >= stored) {
          alerts.push({
            conversationId: id,
            msgId: message.id,
            signature: "busy",
            messageType: request,
          });
        }
      }
      const signatures = {
        busy: {
          type: "threshold",
          feature,
          messageType: request,
          windowHours: 1,
          threshold: { feature: "conversation-load", levels },
        },
      };
      yield* expectAlerts({ batches, stored, signatures, norms: [], alerts });
    }),
  { fastCheck: { numRuns: 12 } },
);

/** Follows the instances that started in 7 days less those that ended. Returns whether they newly reach the threshold. */
function startedLessEnded(threshold: number) {
  const changes: Rise[] = [];
  const newlyReached = movingThreshold([
    { threshold },
    { from: Infinity, threshold },
  ]);
  return (day: number, by: number) => {
    const inWindow = changes.filter(([other]) => other > day - 7);
    const before = Num.sumAll(inWindow.map(([, each]) => each));
    changes.push([day, by]);
    return newlyReached(0, before, before + by);
  };
}

const booking = Either.getOrThrow(
  compileNorms([
    `(norm booking :description "The client requests and the server holds, then confirms.")
(message request :sender client (effect (start-instance)))
(message hold :sender server)
(message confirm :sender server (effect (end-instance)))`,
  ]),
).published;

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
        if (type === "hold") {
          continue;
        }
        const starts = type === "request";
        if (starts) {
          active.add(id);
        } else {
          active.delete(id);
        }
        if (balances.get(each.client)?.(day, starts ? 1 : -1) === true) {
          alerts.push({
            conversationId: id,
            msgId: message.id,
            signature: "client-unfinished",
            client,
          });
        }
      }
      const signatures = {
        "client-unfinished": {
          type: "unfinished-instances",
          norm: "booking",
          windowHours: 7 * 24,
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

/** What one client has done with the instances it started. */
interface Standing {
  score: number;
  /** The minutes at which it sent its requests. */
  readonly requests: number[];
  /** The last allowed message of each open instance, by conversation. */
  readonly open: Map<
    string,
    { readonly minute: number; readonly held: boolean }
  >;
  readonly newlyReached: ReturnType<typeof movingThreshold>;
}

/** Counts the instances an allowed message shows are abandoned or ended. A request starts its conversation. */
function updateScore(
  standing: Standing,
  message: {
    readonly id: string;
    readonly minute: number;
    readonly type: "request" | "hold" | "confirm";
    readonly usualAbandonment: number;
  },
) {
  const { id, minute, type, usualAbandonment } = message;
  for (const [other, last] of standing.open) {
    const isLate = minute - last.minute > 30;
    if (last.held && (type === "request" || isLate)) {
      standing.open.delete(other);
      const abandoned = Math.log(0.8 / usualAbandonment);
      const highest = Math.log(0.99 / 0.05);
      standing.score = Math.min(highest, standing.score + abandoned);
    }
  }
  if (type === "confirm" && standing.open.delete(id)) {
    const ended = Math.log(0.2 / (1 - usualAbandonment));
    standing.score = Math.max(0, standing.score + ended);
  }
  if (type === "request" || (type === "hold" && standing.open.has(id))) {
    standing.open.set(id, { minute, held: type === "hold" });
  }
}

it.prop(
  "holds a client to the threshold for its reputation, which falls with each instance the client abandons and recovers with each that ends",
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
    /** The score from which every request reaches the threshold. */
    fc.constantFrom(0.5, 1, 2, 2.9),
    fc.constantFrom(0.1, 0.3),
  ],
  ([steps, stored, from, usualAbandonment]) =>
    Effect.gen(function* () {
      const levels = [
        { from: 0, threshold: 1000 },
        { from, threshold: 1 },
      ] as const;
      const standings = new Map<string, Standing>(
        agentIds.map((agentId) => [
          agentId,
          {
            score: 0,
            requests: [],
            open: new Map(),
            newlyReached: movingThreshold(levels),
          },
        ]),
      );
      const requested: string[] = [];
      const alerts: object[] = [];
      const batches = [];
      let minute = 0;
      for (const [index, each] of steps.entries()) {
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
        batches.push(checked(id, minute / (24 * 60), message, allowed));
        const standing = standings.get(each.client);
        if (standing === undefined || !allowed) {
          continue;
        }

        updateScore(standing, { id, minute, type, usualAbandonment });
        if (!starts) {
          continue;
        }
        const now = minute;
        const count = () =>
          standing.requests.filter((other) => other > now - 7 * 24 * 60).length;
        const before = count();
        standing.requests.push(minute);
        const isNew = standing.newlyReached(standing.score, before, count());
        if (isNew && index >= stored) {
          alerts.push({
            conversationId: id,
            msgId: message.id,
            signature: "client-requests",
            client,
            messageType: request,
          });
        }
      }
      const signatures = {
        "client-requests": {
          type: "threshold",
          feature: "client-message-type-load",
          messageType: request,
          windowHours: 7 * 24,
          threshold: { feature: "client-reputation", usualAbandonment, levels },
        },
      };
      yield* expectAlerts({
        batches,
        stored,
        signatures,
        norms: booking,
        alerts,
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
          ...(signature === "client-requests" ? { messageType: request } : {}),
          reason,
        }));
        const asked = asks ? [transcript] : [];
        const inferred = asks && found ? 1 : 0;
        expected.push({ asked, inferred, alerts });
      }

      const { asked, provider } = textReader();
      const settings = {
        signatures: {
          "client-requests": {
            type: "threshold",
            feature: "client-message-type-load",
            messageType: request,
            windowHours: 7 * 24,
            threshold: requests,
          },
          "client-unfinished": {
            type: "unfinished-instances",
            norm: "booking",
            windowHours: 7 * 24,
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
        windowHours: 1,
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
        windowHours: 1,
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
