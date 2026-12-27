/**
 * @file What the test client of the setup skill does at a PAP Server, as the
 * Server Agent and whoever reads its output observe it.
 */

import type {
  CompanyAgent,
  Turn,
} from "@datalayer/personal-agent-protocol/server";
import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { expect } from "vitest";
import type { FirewallRule } from "../../firewall.js";
import {
  type Send,
  sessionVerifier,
} from "../../../skills/setup/references/proxy.js";
import { run } from "../../../skills/setup/references/test-client.js";
import {
  API_KEY,
  company,
  DOMAIN,
  type Listed,
  proxyTo,
  RETURNS,
  serverSend,
} from "../../../tests/support/pap-server.js";
import { papSharness } from "../../../tests/support/pap-sharness.js";

/** Where the test agent publishes its documents, as the PAP validator's `keygen` is told. */
const BASE_URL = "https://agent.example/poppy-test";
const CLIENT_ID = `${BASE_URL}/agent.json`;

/** The User ID the PAP validator keeps for the test agent at the PAP Server. */
const USER_IDS = { [`https://${DOMAIN}`]: "usr_validator_000000" };

/** The text of a message that `firewall` blocks. */
const BLOCKED = "bad";

/** Blocks a message whose text is `BLOCKED`. */
const firewall: FirewallRule = {
  check: ({ content }) =>
    Effect.succeed(
      content.text === BLOCKED
        ? { type: "blocked", feedback: ["Name a day."] }
        : { type: "allowed" },
    ),
};

const words = fc.string({ minLength: 1, maxLength: 20 });
const content = fc.oneof(
  fc.record({ text: words }),
  fc.record({ data: fc.record({ norm: fc.constant("booking"), day: words }) }),
);

it.prop(
  "sends each message as the validator's test agent, the first to start a conversation and each later one in it, and prints the conversation every time: each message sent so far, followed by its reply",
  [fc.array(content, { minLength: 1, maxLength: 4 })],
  ([contents]) =>
    Effect.gen(function* () {
      const { ran, turns } = yield* world();
      const conversation: string[] = [];
      const held: unknown[] = [];
      for (const sent of contents) {
        const output = yield* ran(
          DOMAIN,
          "send",
          JSON.stringify(sent),
          ...conversation,
        );
        const [opened = "", ...messages] = output.lines;
        if (conversation.length === 0) {
          conversation.push(opened.replace("conversation ", ""));
        }
        const reply = "text" in sent ? { text: `re: ${sent.text}` } : sent;
        held.push({ role: "user", ...sent }, { role: "company", ...reply });

        expect(output.status).toBe(0);
        expect(opened).toBe(`conversation ${conversation.join()}`);
        expect(messages.map(json)).toEqual(held);
      }
      expect(turns).toMatchObject(
        contents.map((sent) => ({ clientId: CLIENT_ID, ...sent })),
      );
    }).pipe(Effect.provide(NodeContext.layer)),
  { fastCheck: { numRuns: 10 } },
);

it("prints a conversation again as the send that started it printed it, and sends nothing", () =>
  Effect.gen(function* () {
    const { ran, turns } = yield* world();
    const sent = yield* ran(DOMAIN, "send", '{"text": "one"}');
    const [opened = ""] = sent.lines;
    const read = yield* ran(
      DOMAIN,
      "read",
      opened.replace("conversation ", ""),
    );

    expect(read).toEqual(sent);
    expect(turns).toHaveLength(1);
  }).pipe(Effect.provide(NodeContext.layer)));

it("prints the name and the text of each skill the PAP Server lists", () =>
  Effect.gen(function* () {
    const { ran } = yield* world({ listed: { skills: [RETURNS] } });
    const listed = yield* ran(DOMAIN, "skills");

    const [name, , text] = RETURNS;
    expect(listed).toEqual({ status: 0, lines: [`skill ${name}`, text] });
  }).pipe(Effect.provide(NodeContext.layer)));

it("prints the HTTP status and the error code of a request that is refused, as the proxy refuses a blocked message in client-enforcement mode, and exits with status 1", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY, { firewall });
    const { ran, turns } = yield* world({ enforcedBy: sharness.send });
    const refused = yield* ran(
      DOMAIN,
      "send",
      JSON.stringify({ text: BLOCKED }),
    );

    expect(refused).toEqual({
      status: 1,
      lines: ["HTTP 422 message_blocked"],
    });
    expect(turns).toEqual([]);
  }).pipe(Effect.provide(NodeContext.layer)));

it("prints one line that says what to do first, and sends nothing, when the message is not text or data, when no test agent is kept in the folder and when the validator has given it no User ID at the PAP Server", () =>
  Effect.gen(function* () {
    const { ran, turns } = yield* world();
    const unchecked = yield* world({ userIds: {} });
    const fs = yield* FileSystem.FileSystem;
    const empty = yield* fs.makeTempDirectoryScoped();
    const outputs = [
      yield* ran(DOMAIN, "send", '{"text": "one", "data": {}}'),
      yield* Effect.tryPromise(() =>
        run([DOMAIN, "send", '{"text": "one"}'], { folder: empty }),
      ),
      yield* unchecked.ran(DOMAIN, "send", '{"text": "one"}'),
    ];

    expect(outputs.map(({ status }) => status)).toEqual([1, 1, 1]);
    const [message, agent, userId] = outputs.map(({ lines }) => lines.join());
    expect(message).toContain("text or with data");
    expect(agent).toContain("keygen");
    expect(userId).toContain("check");
    expect([...turns, ...unchecked.turns]).toEqual([]);
  }).pipe(Effect.provide(NodeContext.layer)));

/** How one world's PAP Server and test agent are set up. */
interface Setup {
  /** What the PAP Server lists at its tasks endpoint. Without it, nothing. */
  readonly listed?: Listed;
  /** Social Harness behind a proxy in client-enforcement mode. Without it, no proxy. */
  readonly enforcedBy?: Send;
  /** The User IDs the validator keeps for the test agent. Without it, one at the PAP Server. */
  readonly userIds?: Readonly<Record<string, string>>;
}

/**
 * A PAP Server at `DOMAIN` whose agent answers each message with its data
 * or with its text, and the test agent the PAP validator keeps for it. `ran` runs the client with the arguments it is given, and `turns`
 * holds each turn the Server Agent received.
 */
const world = Effect.fn("world")(function* (setup: Setup = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped();
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const use = { kid: "key-1", alg: "ES256", use: "sig" };
  const privateJwk = { ...keys.privateKey.export({ format: "jwk" }), ...use };
  const publicJwk = { ...keys.publicKey.export({ format: "jwk" }), ...use };
  const config = {
    client_id: CLIENT_ID,
    base_url: BASE_URL,
    user_ids: setup.userIds ?? USER_IDS,
  };
  yield* fs.writeFileString(
    path.join(folder, "private-key.jwk"),
    JSON.stringify(privateJwk),
  );
  yield* fs.writeFileString(
    path.join(folder, "config.json"),
    JSON.stringify(config),
  );
  const published = new Map<string, unknown>([
    [`${BASE_URL}/jwks.json`, { keys: [publicJwk] }],
    [
      CLIENT_ID,
      {
        client_id: CLIENT_ID,
        client_name: "Poppy validator (test)",
        jwks_uri: `${BASE_URL}/jwks.json`,
        redirect_uris: [`${BASE_URL}/callback`],
        token_endpoint_auth_method: "private_key_jwt",
      },
    ],
  ]);
  const network: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const document = published.get(request.url);
    return document === undefined
      ? front(request)
      : Promise.resolve(Response.json(document));
  };
  const turns: Turn[] = [];
  const agent: CompanyAgent = {
    respond: (turn) => {
      turns.push(turn);
      const { text, data } = turn;
      const reply = text === undefined ? { data } : { text: `re: ${text}` };
      return Promise.resolve([reply]);
    },
  };
  const server = serverSend(company(network, agent, setup.listed));
  const front =
    setup.enforcedBy === undefined
      ? server
      : proxyTo(server, setup.enforcedBy, {
          mode: "client-enforcement",
          verifySession: yield* Effect.tryPromise(() =>
            sessionVerifier(network),
          ),
        });
  const ran = (...args: readonly string[]) =>
    Effect.tryPromise(() => run(args, { folder, fetch: network }));
  return { ran, turns };
});

/** The JSON value a printed line holds. */
function json(line: string): unknown {
  return JSON.parse(line);
}
