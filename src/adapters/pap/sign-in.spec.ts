/**
 * @file What a personal agent and the server agent observe of signing in at
 * the Poppy endpoint: a conversation belongs to the account it used, the
 * server agent asks for a sign-in and learns of it through PAP, and access
 * tokens the company's issuer did not sign for this endpoint and agent are
 * refused.
 */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc } from "effect";
import { expect } from "vitest";
import { messagesOf, say, send } from "../../../tests/support/host.js";
import {
  conversationIdOf,
  inProcessPoppy,
  POPPY_URL,
  text,
} from "../../../tests/support/in-process-poppy.js";
import {
  type AccessTokenChanges,
  issuerFixture,
} from "../../../tests/support/issuer.js";
import { compileDefinitions } from "../../norms.js";

/** The scopes the company offers personal agents. */
const SCOPES = ["appointments:read", "appointments:write"] as const;

/** Every scope the company offers, as a token's `scope` claim gives them. */
const ALL_SCOPES = SCOPES.join(" ");

/** The endpoint's URL, the audience of its access tokens. */
const RESOURCE = `${POPPY_URL}/conversations`;

/** The URL of the endpoint's protected resource metadata. */
const METADATA =
  "http://127.0.0.1/.well-known/oauth-protected-resource/poppy/conversations";

/**
 * An endpoint whose personal agents sign in at a test issuer, with
 * `tokenFor`, which signs an access token for the account `subject` and
 * `scope` that the issuer would give the endpoint's personal agent.
 */
const signingIn = Effect.gen(function* () {
  const issuer = yield* issuerFixture();
  const poppy = yield* inProcessPoppy({
    signIn: { issuer: issuer.issuer, scopes: [...SCOPES] },
  });
  const tokenFor = (
    subject: string,
    scope = ALL_SCOPES,
    changes: AccessTokenChanges = {},
  ) =>
    issuer.accessToken(
      { clientId: poppy.agent.clientId, subject, audience: RESOURCE, scope },
      changes,
    );
  return { ...poppy, issuer, tokenFor };
});

it("publishes the endpoint's protected resource metadata, naming the company's issuer and the scopes it offers", () =>
  Effect.gen(function* () {
    const { endpoint, issuer } = yield* signingIn;
    const response = yield* Effect.tryPromise(() =>
      endpoint.fetch(new Request(METADATA)),
    );
    expect(response.status).toBe(200);
    expect(yield* Effect.tryPromise(() => response.json())).toEqual({
      resource: RESOURCE,
      authorization_servers: [issuer.issuer],
      scopes_supported: [...SCOPES],
      bearer_methods_supported: ["header"],
    });
  }));

it("keeps a conversation started signed in to its account: the server agent sees the account, a signed-out request is challenged and another account's is not found", () =>
  Effect.gen(function* () {
    const { call, alice, endpoint, tokenFor } = yield* signingIn;
    const token = yield* tokenFor("account-one");
    const opening = {
      id: "opening",
      message: text("Book a haircut"),
    };
    const started = yield* call("POST", "/conversations", {
      body: opening,
      signing: { accessToken: token },
    });
    expect(started.status).toBe(201);
    const conversationId = conversationIdOf(started.body);
    const account = { subject: "account-one", scopes: [...SCOPES] };

    expect(yield* endpoint.account(conversationId)).toEqual(account);
    expect(yield* messagesOf(alice, conversationId)).toMatchObject([
      {
        message: {
          sender: { userId: "user-one" },
          fields: say("Book a haircut"),
        },
      },
    ]);

    const events = `/conversations/${conversationId}/events`;
    const signedOut = yield* call("GET", events);
    expect(signedOut).toEqual({
      status: 401,
      retryAfter: null,
      challenge: `Bearer resource_metadata="${METADATA}", scope="${ALL_SCOPES}"`,
      body: null,
    });
    expect(
      yield* call("POST", "/conversations", { body: opening }),
    ).toMatchObject({ status: 401 });
    expect(
      yield* call("POST", `/conversations/${conversationId}/messages`, {
        body: { id: "follow-up", message: text("Tomorrow at noon") },
      }),
    ).toMatchObject({ status: 401 });
    expect(
      yield* call("GET", events, {
        signing: { accessToken: yield* tokenFor("account-two") },
      }),
    ).toMatchObject({ status: 404, body: { error: "conversation_not_found" } });
    expect(
      yield* call("GET", events, { signing: { accessToken: token } }),
    ).toMatchObject({ status: 200 });
  }));

it("keeps every conversation to the account it was started in, whatever its subject and scopes", () =>
  Effect.gen(function* () {
    const { call, tokenFor } = yield* signingIn;
    let runs = 0;
    const holds = fc.asyncProperty(
      fc.stringMatching(/^[\w.@|-]{1,40}$/u),
      fc.subarray([...SCOPES], { minLength: 1 }),
      (subject, scopes) =>
        Effect.gen(function* () {
          runs += 1;
          const scope = scopes.join(" ");
          const started = yield* call("POST", "/conversations", {
            body: { id: `opening-${String(runs)}`, message: text("Hello") },
            signing: { accessToken: yield* tokenFor(subject, scope) },
          });
          const events = `/conversations/${conversationIdOf(started.body)}/events`;
          expect(yield* call("GET", events)).toMatchObject({
            status: 401,
            challenge: `Bearer resource_metadata="${METADATA}", scope="${scope}"`,
          });
          expect(
            yield* call("GET", events, {
              signing: { accessToken: yield* tokenFor(`${subject}-other`) },
            }),
          ).toMatchObject({ status: 404 });
          expect(
            yield* call("GET", events, {
              signing: { accessToken: yield* tokenFor(subject, scope) },
            }),
          ).toMatchObject({ status: 200 });
        }).pipe(Effect.runPromise),
    );
    yield* Effect.tryPromise(() => fc.assert(holds, { numRuns: 20 }));
  }));

it("asks a signed-out conversation's agent to sign in, after the newest message, and tells the server agent of the account it signs in to and its later scopes", () =>
  Effect.gen(function* () {
    const { call, endpoint, store, tokenFor } = yield* signingIn;
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Move my appointment") },
    });
    const conversationId = conversationIdOf(started.body);
    const ask = endpoint.requestSignIn(conversationId, ["appointments:write"]);
    expect(yield* ask).toEqual({ conversationId });
    expect(yield* Effect.flip(ask)).toMatchObject({
      code: "sign_in_requested",
    });

    const events = `/conversations/${conversationId}/events`;
    const asked = yield* call("GET", events);
    expect(asked.body).toMatchObject({
      working: false,
      events: [
        { type: "message" },
        {
          type: "authorization",
          error: "insufficient_scope",
          scope: "appointments:write",
        },
      ],
    });
    const cursor = String(asked.body?.cursor);
    expect(cursor).toMatch(/^\d+$/u);
    expect(
      (yield* call("GET", `${events}?cursor=${cursor}`)).body,
    ).toMatchObject({ events: [], cursor });

    const readOnly = yield* tokenFor("account-one", "appointments:read");
    expect(
      (yield* call("GET", events, { signing: { accessToken: readOnly } })).body,
    ).toMatchObject({ working: false });
    yield* call("GET", events, { signing: { accessToken: readOnly } });
    const everything = yield* tokenFor("account-one");
    expect(
      (yield* call("GET", events, { signing: { accessToken: everything } }))
        .body,
    ).toMatchObject({ working: true });
    const reordered = yield* tokenFor(
      "account-one",
      "appointments:write appointments:read appointments:write",
    );
    yield* call("GET", events, { signing: { accessToken: reordered } });
    const changes = yield* store.matching(conversationId, "pap.account", "0");
    expect(changes.map((event) => event.payload)).toMatchObject([
      { account: { subject: "account-one", scopes: ["appointments:read"] } },
      { account: { subject: "account-one", scopes: [...SCOPES] } },
    ]);
  }));

it.each([
  {
    what: "another audience",
    changes: { claims: { aud: "https://elsewhere.test/conversations" } },
  },
  {
    what: "another personal agent",
    changes: { claims: { client_id: "https://other-agent.test/agent.json" } },
  },
  {
    what: "another issuer",
    changes: { claims: { iss: "https://other-issuer.test" } },
  },
  { what: "a type other than at+jwt", changes: { header: { typ: "JWT" } } },
  {
    what: "an expiry in the past",
    changes: { claims: { exp: Math.floor(Date.now() / 1000) - 60 } },
  },
  { what: "no jti", changes: { claims: { jti: undefined } } },
  {
    what: "a key it is bound to, as DPoP binds one",
    changes: { claims: { cnf: { jkt: "a-key-thumbprint" } } },
  },
  { what: "no subject", changes: { claims: { sub: undefined } } },
] satisfies ReadonlyArray<{
  readonly what: string;
  readonly changes: AccessTokenChanges;
}>)(
  "refuses an access token with $what, with invalid_token and the endpoint's metadata",
  ({ changes }) =>
    Effect.gen(function* () {
      const { call, tokenFor } = yield* signingIn;
      const answered = yield* call("POST", "/conversations", {
        body: { id: "opening", message: text("Hello") },
        signing: {
          accessToken: yield* tokenFor("account-one", undefined, changes),
        },
      });
      expect(answered).toEqual({
        status: 401,
        retryAfter: null,
        challenge: `Bearer error="invalid_token", resource_metadata="${METADATA}"`,
        body: { error: "invalid_token" },
      });
    }),
);

it("reads no access token where personal agents cannot sign in, and continues the request signed out", () =>
  Effect.gen(function* () {
    const { call, endpoint } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
      signing: { accessToken: "the-company-default-token" },
    });
    expect(started.status).toBe(201);
    expect(
      yield* endpoint.account(conversationIdOf(started.body)),
    ).toBeUndefined();
  }));

it("does not ask a client that reaches the server over MCP to sign in", () =>
  Effect.gen(function* () {
    const { endpoint, signInAs } = yield* signingIn;
    const bob = yield* signInAs("bob");
    const { conversationId } = yield* send(bob, { message: say("Hello") });
    expect(
      yield* Effect.flip(
        endpoint.requestSignIn(conversationId, ["appointments:read"]),
      ),
    ).toMatchObject({ code: "sign_in_unavailable" });
  }));

it("lets only one of two accounts that sign in to a conversation at once keep it", () =>
  Effect.gen(function* () {
    const { call, tokenFor } = yield* signingIn;
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const events = `/conversations/${conversationIdOf(started.body)}/events`;
    const [one, two] = [
      yield* tokenFor("account-one"),
      yield* tokenFor("account-two"),
    ];
    const answers = yield* Effect.all(
      [one, two].map((accessToken) =>
        call("GET", events, { signing: { accessToken } }),
      ),
      { concurrency: 2 },
    );
    expect(
      answers.map(({ status }) => status).sort((one, other) => one - other),
    ).toEqual([200, 404]);
  }));

it("tells personal agents in the norms skill how to answer a request to sign in", () =>
  Effect.gen(function* () {
    const issuer = yield* issuerFixture();
    const { endpoint } = yield* inProcessPoppy({
      norms: Either.getOrThrow(
        compileDefinitions([
          "(norm exchange)\n(message open :sender client (effect (start-instance) (end-instance)))",
        ]),
      ),
      signIn: { issuer: issuer.issuer, scopes: [...SCOPES] },
    });
    const skill = yield* Effect.tryPromise(() =>
      endpoint.fetch(new Request(`${POPPY_URL}/skills/norms/SKILL.md`)),
    );
    expect(yield* Effect.tryPromise(() => skill.text())).toContain(
      "## Signing in",
    );
  }));
