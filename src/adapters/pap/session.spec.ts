/** @file The PAP adapter verifies each request's Session before it reads anything the request asks. */

import { scopedLive as it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import type { Signing } from "../../../tests/support/poppy-agent.js";
import { messagesOf } from "../../../tests/support/host.js";
import {
  COMPANY,
  inProcessPoppy,
  POPPY_URL,
  text,
} from "../../../tests/support/in-process-poppy.js";

/** A request body that starts a conversation. */
const opening = { id: "opening", message: text("Hello") };

/** Each way in which a request's Session can be wrong when everything else about it is right. */
const defects = (origin: string): Readonly<Record<string, Signing>> => ({
  "an empty agent ID": { sessionClaims: { agent_id: "" } },
  "an agent whose metadata names another client": {
    sessionClaims: { iss: `${origin}/impostor.json` },
    delegationClaims: { iss: `${origin}/impostor.json` },
  },
  "a Session JWT of another type": { sessionHeader: { typ: "JWT" } },
  "a Session JWT without a delegation": {
    sessionHeader: { poppy_dlg: undefined },
  },
  "a delegation signed by a key not in the agent's key set": {
    unpublishedKey: true,
  },
  "a delegation of another type": { delegationHeader: { typ: "JWT" } },
  "an expired delegation": { delegationClaims: { exp: secondsFromNow(-60) } },
  "a delegation that lasts more than a day": {
    delegationClaims: {
      iat: secondsFromNow(0),
      exp: secondsFromNow(24 * 3600 + 60),
    },
  },
  "a delegation another agent issued": {
    delegationClaims: { iss: "https://agent.example/agent.json" },
  },
  "a kid that is not the delegated key's thumbprint": {
    sessionHeader: { kid: "not-the-thumbprint" },
  },
  "another company's audience": {
    sessionClaims: { aud: "https://other.test" },
  },
  "an audience of several values": {
    sessionClaims: { aud: [COMPANY, "https://other.test"] },
  },
  "another method": { sessionClaims: { htm: "GET" } },
  "another URL": { sessionClaims: { htu: `${POPPY_URL}/elsewhere` } },
  "a Session JWT signed too long ago": {
    sessionClaims: { iat: secondsFromNow(-120) },
  },
  "a Session JWT signed in the future": {
    sessionClaims: { iat: secondsFromNow(120) },
  },
  "a Session ID with characters Poppy ids do not have": {
    sessionClaims: { sid: "not a sid" },
  },
  "an ath without an access token": { sessionClaims: { ath: "hash" } },
  "an access token that ath does not cover": {
    accessToken: "token",
    sessionClaims: { ath: "other" },
  },
});

/** The seconds since the epoch, `offset` from now. */
const secondsFromNow = (offset: number) =>
  Math.floor(Date.now() / 1000) + offset;

it("refuses a request whose Session has any one defect, is missing or was already used, and sends nothing for it", () =>
  Effect.gen(function* () {
    const { agent, alice, call, send } = yield* inProcessPoppy();
    for (const [defect, signing] of Object.entries(defects(agent.origin))) {
      const refused = yield* call("POST", "/conversations", {
        body: opening,
        signing,
      });
      expect([defect, refused]).toMatchObject([
        defect,
        { status: 400, body: { error: "invalid_session" } },
      ]);
    }
    expect(yield* messagesOf(alice)).toEqual([]);

    const request = yield* agent.request("POST", `${POPPY_URL}/conversations`, {
      userId: "user-one",
      body: opening,
    });
    const copy = request.clone();
    const unsigned = request.clone();
    unsigned.headers.delete("poppy-session");
    expect((yield* send(request)).status).toBe(201);
    for (const refused of [copy, unsigned]) {
      expect((yield* send(refused)).body).toMatchObject({
        error: "invalid_session",
      });
    }
    expect(yield* messagesOf(alice)).toHaveLength(1);
  }));

it("accepts a Session without an agent ID", () =>
  Effect.gen(function* () {
    const { alice, call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: opening,
      signing: { sessionClaims: { agent_id: undefined } },
    });
    expect(started.status).toBe(201);
    expect(yield* messagesOf(alice)).toHaveLength(1);
  }));
