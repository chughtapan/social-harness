/** @file Tests a PAP Server connected to a `sharness` process by the setup skill's proxy and hook. */

import { Command } from "@effect/platform";
import { Effect, Schedule, Schema } from "effect";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { say } from "../support/host.js";
import {
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  papServer as startSharness,
} from "./server-fixture.js";

const SENDER = {
  clientId: "https://agent.example/agent.json",
  userId: "usr_test_000000",
  agentId: "agt_1",
};

/** The booking norm of the norms page, with no field a decision provider checks. */
const BOOKING = `(norm booking
  :description "The client asks for a meeting, the server offers slots, and the client picks one.")

(message request
  :sender client
  (field topic :type string :min-length 1 :max-length 200)
  (effect
    (start-instance)
    (set requested)))

(message offer
  :sender server
  (field slots :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (precondition requested)
  (effect
    (clear requested)
    (set offered ?slots)))

(message pick
  :sender client
  (field slot :type string :format date-time)
  (precondition (member ?slot offered))
  (effect
    (end-instance)))

(message decline
  :sender either
  (effect
    (end-instance)))
`;

const SLOTS = ["2026-11-23T10:00:00Z", "2026-11-23T14:00:00Z"];
const REQUEST = { norm: "booking", type: "request", topic: "Roadmap" };
const OFFER = { norm: "booking", type: "offer", slots: SLOTS, length: "PT30M" };

/** An offer the booking norm does not permit: it holds more than three slots. */
const CROWDED = {
  ...OFFER,
  slots: [...SLOTS, "2026-11-24T10:00:00Z", "2026-11-24T14:00:00Z"],
};

/** A slot no offer holds. */
const OTHER_SLOT = "2026-11-25T10:00:00Z";
const BOOKED = "The meeting is booked.";

/** The pick of `slot` under the booking norm. */
function pick(slot: string) {
  return { norm: "booking", type: "pick", slot };
}

it(
  "copies each message of a PAP Server behind the proxy in shadow mode to sharness, and gives the client the server's answer to a message whatever sharness finds",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* startSharness({ norms: { booking: BOOKING } });
      const picked = pick(OTHER_SLOT);
      const { id, messages } = yield* exchange(sharness, "shadow", [
        { text: "hello" },
        { data: picked },
      ]);
      const answers = ["hello", ""].map((text) => `reply: ${text}`);
      expect(messages).toMatchObject([
        { text: "hello" },
        { text: answers[0] },
        { data: picked },
        { text: answers[1] },
      ]);
      const [greeted, answered] = answers.map(say);
      const checked = yield* checkedBy(sharness, 4);
      expect(checked).toMatchObject([
        { sender: SENDER, fields: say("hello"), result: "allowed" },
        { sender: "server", fields: greeted, result: "allowed" },
        { sender: SENDER, fields: picked, result: "blocked" },
        { sender: "server", fields: answered, result: "allowed" },
      ]);
      const conversations = checked.map((message) => message.conversationId);
      expect(new Set(conversations)).toEqual(new Set([id]));
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "holds both agents of a PAP Server behind the proxy and the hook in full-enforcement mode to the norms: the client discovers them, a structured message reaches the other agent once sharness allows it, and the sender of a blocked message reads its feedback and corrects it",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* startSharness({ norms: { booking: BOOKING } });
      const chosen = pick(SLOTS[0] ?? "");
      const { skills, messages, turns } = yield* exchange(
        sharness,
        "full-enforcement",
        [{ data: REQUEST }, { data: pick(OTHER_SLOT) }, { data: chosen }],
      );
      expect(skills[0]).toBe("skill norms");
      expect(skills[1]).toContain("The client asks for a meeting");

      const checked = yield* checkedBy(sharness, 6);
      expect(checked).toMatchObject([
        { sender: SENDER, fields: REQUEST, result: "allowed" },
        { sender: "server", fields: CROWDED, result: "blocked" },
        { sender: "server", fields: OFFER, result: "allowed" },
        { sender: SENDER, fields: pick(OTHER_SLOT), result: "blocked" },
        { sender: SENDER, fields: chosen, result: "allowed" },
        { sender: "server", fields: say(BOOKED), result: "allowed" },
      ]);
      const conversations = checked.map((message) => message.conversationId);
      expect(new Set(conversations).size).toBe(1);
      const [, crowded, , unoffered] = checked.map(({ feedback }) =>
        (feedback ?? []).join("\n"),
      );
      expect(messages).toMatchObject([
        { role: "user", data: REQUEST },
        { role: "company", data: OFFER },
        { role: "user", data: pick(OTHER_SLOT) },
        { role: "company", text: unoffered },
        { role: "user", data: chosen },
        { role: "company", text: BOOKED },
      ]);
      expect(turns).toMatchObject([
        { data: REQUEST },
        { data: REQUEST },
        { data: chosen },
      ]);
      expect(turns[1]?.text).toContain(crowded);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

const decodeExchange = Schema.decodeUnknown(
  Schema.parseJson(
    Schema.Struct({
      id: Schema.String,
      skills: Schema.Array(Schema.String),
      messages: Schema.Array(Schema.Unknown),
      turns: Schema.Array(
        Schema.Struct({
          data: Schema.Unknown,
          text: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
);

function exchange(
  { endpoint, apiKey }: Sharness,
  mode: string,
  sent: readonly object[],
) {
  const script = fileURLToPath(new URL("./pap_exchange.py", import.meta.url));
  const command = Command.make(
    "uv",
    "run",
    "--locked",
    "python",
    script,
    mode,
  ).pipe(
    Command.env({
      SHARNESS_URL: endpoint.origin,
      SHARNESS_PAP_API_KEY: apiKey,
      EXCHANGE: JSON.stringify({
        sent,
        booked: BOOKED,
        offer: OFFER,
        crowded: CROWDED,
      }),
    }),
    Command.stderr("inherit"),
  );
  return Effect.gen(function* () {
    const output = yield* Command.string(command);
    return yield* decodeExchange(output);
  });
}

/** A running `sharness` process with the `pap` adapter. */
type Sharness = Effect.Effect.Success<ReturnType<typeof startSharness>>;

/** One message `sharness` checked, with its result. */
interface Checked {
  readonly conversationId: string;
  readonly sender: unknown;
  readonly fields: unknown;
  readonly result: string;
  /** The feedback of a blocked message. */
  readonly feedback: readonly string[] | null;
}

/**
 * Each message `sharness` has checked, in the order of the checks, once it
 * has checked `count`.
 */
function checkedBy({ sql }: Sharness, count: number) {
  return sql<Checked>`
    SELECT result.conversation_id AS "conversationId",
      sent.payload -> 'message' -> 'sender' AS "sender",
      sent.payload -> 'message' -> 'fields' AS "fields",
      split_part(result.payload ->> 'type', '.', 2) AS "result",
      result.payload -> 'feedback' AS "feedback"
    FROM events result
    JOIN events sent
      ON sent.conversation_id = result.conversation_id
      AND sent.payload ->> 'type' = 'conversation.message-received'
      AND sent.payload -> 'message' ->> 'id' = result.payload ->> 'msgId'
    WHERE result.payload ->> 'type' IN ('firewall.allowed', 'firewall.blocked')
    ORDER BY result.position`.pipe(
    Effect.filterOrFail((rows) => rows.length >= count),
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.timeout("10 seconds"),
  );
}
