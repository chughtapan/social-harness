/**
 * @file Sends a fixed set of `say` messages through the server in this
 * process, with monitoring on, and prints how long the sends took and what the
 * server's metrics recorded.
 */

import { scopedLive as it } from "@effect/vitest";
import {
  Array as Arr,
  Console,
  Duration,
  Effect,
  Metric,
  MetricState,
  Schedule,
  Schema,
} from "effect";
import { expect } from "vitest";
import {
  signatureConfig,
  startMonitoring,
} from "../../src/monitoring/index.js";
import { MESSAGE_NORM } from "../../src/norms/index.js";
import { say, send, type SignedIn } from "../support/host.js";
import { inProcessServer } from "../support/in-process-server.js";

const CLIENT_AGENTS = 20;
const CONVERSATIONS_PER_AGENT = 2;
const MESSAGES_PER_CONVERSATION = 25;
const CONVERSATIONS = CLIENT_AGENTS * CONVERSATIONS_PER_AGENT;
const MESSAGES = CONVERSATIONS * MESSAGES_PER_CONVERSATION;

/** Each message is stored as a message event and a firewall event. */
const EVENTS = MESSAGES * 2;

/** A signature whose threshold the messages do not reach, so that monitoring appends no alerts. */
const signatures = Schema.decodeUnknownSync(signatureConfig)({
  "many-messages": {
    type: "total-messages-delivered",
    messageType: { norm: "message", type: "say" },
    windowHours: 1,
    threshold: MESSAGES + 1,
  },
});

it("measures a fixed set of messages", () =>
  Effect.gen(function* () {
    const server = yield* inProcessServer();
    yield* startMonitoring(server.store, [MESSAGE_NORM], { signatures });
    const agentIds = Arr.makeBy(CLIENT_AGENTS, (index) => `client-${index}`);
    const clients = yield* Effect.forEach(agentIds, server.signInAs, {
      concurrency: 1,
    });

    const conversations = clients.flatMap((client) =>
      Arr.makeBy(CONVERSATIONS_PER_AGENT, () => converse(client)),
    );
    const sending = Effect.all(conversations, { concurrency: CONVERSATIONS });
    const [elapsed, sendTimes] = yield* Effect.timed(sending);
    yield* countOf("sharness.monitoring.delay").pipe(
      Effect.repeat({
        until: (observed) => observed >= EVENTS,
        schedule: Schedule.spaced("100 millis"),
      }),
      Effect.timeout("2 minutes"),
    );

    const rate = Math.round(MESSAGES / Duration.toSeconds(elapsed));
    const sorted = sendTimes.flat().sort((a, b) => a - b);
    const median = percentile(sorted, 0.5).toFixed(1);
    const p99 = percentile(sorted, 0.99).toFixed(1);
    yield* Console.log(
      `${MESSAGES} messages from ${CLIENT_AGENTS} Client Agents in ${CONVERSATIONS} conversations at once: ${rate} messages per second.`,
    );
    yield* Console.log(`A send: median ${median} ms, p99 ${p99} ms.`);
    yield* Console.log("The server's metrics, with durations in milliseconds:");
    const lines = yield* recorded();
    yield* Console.log(lines.join("\n"));

    const sent = yield* countOf("sharness.send.duration");
    expect(sent).toBe(MESSAGES);
  }));

/** Starts a conversation, sends its messages one after another, and returns how many milliseconds each send took. */
function converse(client: SignedIn) {
  return Effect.gen(function* () {
    const [first, { conversationId }] = yield* Effect.timed(
      send(client, { message: say("message 1") }),
    );
    const times = [Duration.toMillis(first)];
    for (let sent = 1; sent < MESSAGES_PER_CONVERSATION; sent += 1) {
      const message = say(`message ${sent + 1}`);
      const [taken] = yield* Effect.timed(
        send(client, { conversationId, message }),
      );
      times.push(Duration.toMillis(taken));
    }
    return times;
  });
}

/** The value that `share` of the sorted values do not exceed. */
function percentile(sorted: readonly number[], share: number) {
  return Arr.unsafeGet(sorted, Math.ceil(share * sorted.length) - 1);
}

/** How many times the server has recorded the duration with this name. */
function countOf(name: string) {
  return Effect.map(Metric.snapshot, (pairs) => {
    const pair = pairs.find(({ metricKey }) => metricKey.name === name);
    return pair !== undefined && MetricState.isHistogramState(pair.metricState)
      ? pair.metricState.count
      : 0;
  });
}

/** A line for each metric the server recorded. */
function recorded() {
  return Effect.map(Metric.snapshot, (pairs) =>
    pairs
      .filter(({ metricKey }) => metricKey.name.startsWith("sharness."))
      .map(({ metricKey, metricState }) => {
        if (MetricState.isHistogramState(metricState)) {
          const { count, sum, max } = metricState;
          const mean = (sum / count).toFixed(2);
          return `${metricKey.name}: count ${count}, mean ${mean}, max ${max.toFixed(1)}`;
        }
        const value = MetricState.isGaugeState(metricState)
          ? metricState.value
          : "not a duration or a gauge";
        return `${metricKey.name}: ${value}`;
      }),
  );
}
