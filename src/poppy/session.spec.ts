/**
 * @file The Poppy endpoint verifies each request's Session header as Poppy
 * 5.2 and 5.3 require, and its Poppy-Version, before it reads anything a
 * request asks.
 */

import { scopedLive as it, scoped } from "@effect/vitest";
import { Effect, TestClock } from "effect";
import { describe, expect } from "vitest";
import {
  COMPANY,
  inProcessPoppy,
  POPPY_URL,
} from "../../tests/support/in-process-poppy.js";
import { poppyAgent, type Signing } from "../../tests/support/poppy-agent.js";

/** A request body that starts a conversation with one text message. */
const opening = (id: string) => ({
  id,
  message: { author: { type: "agent" }, text: "Hello" },
});

/** The seconds since the epoch, `offset` from now. */
const secondsFromNow = (offset: number) =>
  Math.floor(Date.now() / 1000) + offset;

it("starts a conversation for a request whose Session header verifies", () =>
  Effect.gen(function* () {
    const { call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: opening("a"),
    });
    expect(started.status).toBe(201);
    expect(started.body).toHaveProperty("conversation_id");
  }));

describe("refuses with invalid_session", () => {
  const refusals: ReadonlyArray<readonly [string, Signing]> = [
    ["a Session JWT of another type", { sessionHeader: { typ: "JWT" } }],
    [
      "a Session JWT without a delegation",
      { sessionHeader: { poppy_dlg: undefined } },
    ],
    [
      "a delegation signed by a key not in the agent's key set",
      { unpublishedKey: true },
    ],
    ["a delegation of another type", { delegationHeader: { typ: "JWT" } }],
    [
      "an expired delegation",
      { delegationClaims: { exp: secondsFromNow(-60) } },
    ],
    [
      "a delegation that lasts more than a day",
      {
        delegationClaims: {
          iat: secondsFromNow(0),
          exp: secondsFromNow(24 * 3600 + 60),
        },
      },
    ],
    [
      "a delegation issued in the future, so that it would last longer than a day",
      {
        delegationClaims: {
          iat: secondsFromNow(3600),
          exp: secondsFromNow(3600 + 3600),
        },
      },
    ],
    [
      "a delegation another agent issued",
      { delegationClaims: { iss: "https://agent.example/agent.json" } },
    ],
    [
      "a kid that is not the delegated key's thumbprint",
      { sessionHeader: { kid: "not-the-thumbprint" } },
    ],
    [
      "another company's audience",
      { sessionClaims: { aud: "https://other.test" } },
    ],
    [
      "an audience of several values",
      { sessionClaims: { aud: [COMPANY, "https://other.test"] } },
    ],
    ["another method", { sessionClaims: { htm: "GET" } }],
    ["another URL", { sessionClaims: { htu: `${POPPY_URL}/elsewhere` } }],
    [
      "a Session JWT signed too long ago",
      { sessionClaims: { iat: secondsFromNow(-120) } },
    ],
    [
      "a Session JWT signed in the future",
      { sessionClaims: { iat: secondsFromNow(120) } },
    ],
    [
      "a Session ID with characters Poppy ids do not have",
      { sessionClaims: { sid: "not a sid" } },
    ],
    ["an ath without an access token", { sessionClaims: { ath: "hash" } }],
    [
      "an access token that ath does not cover",
      { accessToken: "token", sessionClaims: { ath: "other" } },
    ],
  ];
  for (const [what, signing] of refusals) {
    it(what, () =>
      Effect.gen(function* () {
        const { call } = yield* inProcessPoppy();
        const refused = yield* call("POST", "/conversations", {
          body: opening("a"),
          signing,
        });
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ error: "invalid_session" });
      }),
    );
  }

  it("a request without a Session header, or with one that is not a JWT", () =>
    Effect.gen(function* () {
      const { send } = yield* inProcessPoppy();
      for (const session of [
        undefined,
        "not a jwt",
        "eyJhbGciOiJub25lIn0.e30.",
      ]) {
        const refused = yield* send(
          new Request(`${POPPY_URL}/conversations`, {
            method: "POST",
            headers: {
              "poppy-version": "1.0",
              ...(session === undefined ? {} : { "poppy-session": session }),
            },
            body: JSON.stringify(opening("a")),
          }),
        );
        expect(refused.body).toMatchObject({ error: "invalid_session" });
      }
    }));

  it("an agent whose client metadata names another client_id", () =>
    Effect.gen(function* () {
      const { send } = yield* inProcessPoppy();
      const impostor = yield* poppyAgent({
        audience: COMPANY,
        clientIdMismatch: true,
      });
      const refused = yield* send(
        yield* impostor.request("POST", `${POPPY_URL}/conversations`, {
          userId: "user-one",
          body: opening("a"),
        }),
      );
      expect(refused.body).toMatchObject({ error: "invalid_session" });
    }));
});

it("accepts a Session JWT once, so a copy of it is refused", () =>
  Effect.gen(function* () {
    const { agent, send } = yield* inProcessPoppy();
    const request = yield* agent.request("POST", `${POPPY_URL}/conversations`, {
      userId: "user-one",
      body: opening("once"),
    });
    const copy = request.clone();
    expect((yield* send(request)).status).toBe(201);
    expect((yield* send(copy)).body).toMatchObject({
      error: "invalid_session",
    });
  }));

it("accepts any 1.x Poppy-Version, and refuses other versions and a missing one with version_unsupported", () =>
  Effect.gen(function* () {
    const { agent, send } = yield* inProcessPoppy();
    for (const [version, status] of [
      ["1.0", 201],
      ["1.7", 201],
      ["2.0", 400],
      ["0.4", 400],
      [null, 400],
    ] as const) {
      const request = yield* agent.request(
        "POST",
        `${POPPY_URL}/conversations`,
        {
          userId: "user-one",
          body: opening(`version-${String(version).replace(".", "-")}`),
        },
      );
      const headers = new Headers(request.headers);
      if (version === null) {
        headers.delete("poppy-version");
      } else {
        headers.set("poppy-version", version);
      }
      const answered = yield* send(new Request(request, { headers }));
      expect(answered.status).toBe(status);
      if (status === 400) {
        expect(answered.body).toEqual({ error: "version_unsupported" });
      }
    }
  }));

scoped(
  "fetches an agent's key set again for a key it lacks only after thirty seconds",
  () =>
    Effect.gen(function* () {
      const { agent, call } = yield* inProcessPoppy();
      yield* call("POST", "/conversations", { body: opening("first") });
      yield* agent.publishKey;
      const early = yield* call("POST", "/conversations", {
        body: opening("early"),
      });
      expect(early.body).toMatchObject({ error: "invalid_session" });
      expect(yield* agent.keySetFetches).toBe(1);
      yield* TestClock.adjust("31 seconds");
      const later = yield* call("POST", "/conversations", {
        body: opening("later"),
      });
      expect(later.status).toBe(201);
      expect(yield* agent.keySetFetches).toBe(2);
    }),
);
