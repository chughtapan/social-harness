/**
 * @file A PAP Server connected to a `sharness` process by the reference code
 * of the setup skill: the proxy in shadow mode, and the proxy with the hook
 * in full-enforcement mode. A signed PAP client reaches the PAP Server
 * through the proxy, and each trace reads what `sharness` stored.
 */

import { Effect, Schedule } from "effect";
import { expect, it } from "vitest";
import { enforcement } from "../../skills/setup/references/hook.js";
import {
  papServer,
  type PapServerOptions,
  respond,
} from "../../skills/setup/references/pap-server.js";
import { sessionVerifier } from "../../skills/setup/references/proxy.js";
import { say } from "../support/host.js";
import {
  CLIENT_ID,
  CLIENT_USER,
  clientAgent,
  eventsOf,
  texts,
} from "../support/pap-client.js";
import {
  CONVERSATIONS,
  DOMAIN,
  freePort,
  nodeProcess,
  proxyTo,
  referenceFile,
  sendToPort,
  served,
} from "../support/pap-server.js";
import {
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  papServer as startSharness,
} from "./server-fixture.js";

const AGENT_ID = "agt_1";

/** The Client Agent as `sharness` records the sender of its messages. */
const SENDER = { clientId: CLIENT_ID, userId: CLIENT_USER, agentId: AGENT_ID };

/** What the PAP Server publishes about its owner. */
const OWNER = {
  domain: DOMAIN,
  name: "Owner",
  description: "Books meetings with the owner",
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
      const proxyPort = yield* freePort;
      const client = clientAgent(sendToPort(proxyPort, DOMAIN));
      const server = papServer({
        ...OWNER,
        agent: { respond },
        fetch: client.network,
      });
      const serverPort = yield* served(server);
      const settings = {
        PROXY_UPSTREAM: `http://127.0.0.1:${serverPort}`,
        PROXY_PORT: String(proxyPort),
        PROXY_PATH: CONVERSATIONS,
        SHARNESS_URL: sharness.endpoint.origin,
        SHARNESS_PAP_API_KEY: sharness.apiKey,
      };
      yield* nodeProcess(referenceFile("proxy.ts"), settings, "listening");
      const { chat } = yield* client.connect(DOMAIN, { agentId: AGENT_ID });
      const started = yield* chat.start({ text: "hello" }, { wait: 0 });
      const id = started.conversation_id;
      // No offer came first, so the booking norm does not permit this pick.
      const picked = pick(OTHER_SLOT);
      const page = yield* chat.send(id, { data: picked }, { wait: 0 });

      const answers = ["hello", ""].map(
        (text) => `The placeholder agent received: ${text}`,
      );
      expect(texts(eventsOf(page))).toEqual(["hello", ...answers]);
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
      const reached = {
        sharnessUrl: sharness.endpoint.origin,
        apiKey: sharness.apiKey,
        log: console.error,
      };
      const hook = enforcement({ ...reached, send: fetch });
      const turns: Turn[] = [];
      // The Server Agent follows the booking norm once its first offer, of too many slots, is blocked.
      const agent: ServerAgent = {
        respond: (turn) => {
          turns.push(turn);
          if (turn.data?.type === "pick") {
            return Promise.resolve([{ text: BOOKED }]);
          }
          const offer = turn.text === undefined ? CROWDED : OFFER;
          return Promise.resolve([{ data: offer }]);
        },
      };
      const client = clientAgent((request) => front(request));
      const server = papServer({
        ...OWNER,
        agent: hook.agent(agent),
        fetch: client.network,
      });
      const serverPort = yield* served(hook.service(server));
      const verifySession = yield* Effect.tryPromise(() =>
        sessionVerifier(client.network),
      );
      const front = proxyTo(
        sendToPort(serverPort, DOMAIN),
        fetch,
        { mode: "full-enforcement", verifySession },
        reached,
      );
      const { chat, skills } = yield* client.connect(DOMAIN, {
        agentId: AGENT_ID,
      });

      const [norms] = yield* skills;
      expect(norms?.name).toBe("norms");
      expect(norms?.text).toContain("## booking");

      const started = yield* chat.start({ data: REQUEST }, { wait: 0 });
      const id = started.conversation_id;
      yield* chat.send(id, { data: pick(OTHER_SLOT) }, { wait: 0 });
      const chosen = pick(SLOTS[0] ?? "");
      const page = yield* chat.send(id, { data: chosen }, { wait: 0 });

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
      expect(eventsOf(page).map(({ message }) => message)).toMatchObject([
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

/** The agent a PAP Server of the setup skill answers with. */
type ServerAgent = PapServerOptions["agent"];

/** What a Server Agent receives for one message. */
type Turn = Parameters<ServerAgent["respond"]>[0];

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
