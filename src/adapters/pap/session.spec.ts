/** @file The PAP adapter verifies each request's Session before it reads anything the request asks. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import { messagesOf } from "../../../tests/support/host.js";
import {
  COMPANY,
  inProcessPoppy,
  POPPY_URL,
  text,
} from "../../../tests/support/in-process-poppy.js";
import {
  poppyAgent,
  type Signing,
} from "../../../tests/support/poppy-agent.js";
import { sessionVerifier } from "./session.js";

/** A request body that starts a conversation. */
const opening = { id: "opening", message: text("Hello") };

/** The seconds since the epoch, `offset` from now. */
const secondsFromNow = (offset: number) =>
  Math.floor(Date.now() / 1000) + offset;

/** Each way in which a request's Session can be wrong when everything else about it is right. */
const defects = (origin: string): Readonly<Record<string, Signing>> => ({
  "no agent ID": { sessionClaims: { agent_id: undefined } },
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
  "a delegation issued in the future, so that it would last longer than a day":
    {
      delegationClaims: {
        iat: secondsFromNow(3600),
        exp: secondsFromNow(3600 + 3600),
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

/** The IPv4 networks the endpoint never fetches from, without `allowLoopbackAgents`. */
/* eslint-disable sonarjs/no-hardcoded-ip -- The networks the test writes addresses in are the ones the endpoint refuses. */
const REFUSED_IPV4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const;
/* eslint-enable sonarjs/no-hardcoded-ip -- The networks end here. */

/** An IPv4 address, as a number, in one of the forms a URL can write it. */
const written = (address: number, form: "ipv4" | "mapped" | "hex") => {
  const octets = [24, 16, 8, 0].map((shift) => (address >>> shift) & 255);
  const words = [address >>> 16, address & 0xffff].map((word) =>
    word.toString(16),
  );
  return {
    ipv4: octets.join("."),
    mapped: `[::ffff:${octets.join(".")}]`,
    hex: `[::ffff:${words.join(":")}]`,
  }[form];
};

it("never fetches an agent's documents from a private, loopback or reserved address, however the URL writes it", () =>
  Effect.gen(function* () {
    const verify = yield* sessionVerifier({
      identifier: COMPANY,
      allowLoopbackAgents: false,
    });
    const agent = yield* poppyAgent({ audience: COMPANY });
    const holds = fc.asyncProperty(
      fc
        .constantFrom(...REFUSED_IPV4)
        .chain(([network, prefix]) =>
          fc
            .integer({ min: 0, max: 2 ** (32 - prefix) - 1 })
            .map(
              (host) =>
                (network
                  .split(".")
                  .reduce((sum, octet) => sum * 256 + Number(octet), 0) +
                  host) >>>
                0,
            ),
        ),
      fc.constantFrom(...(["ipv4", "mapped", "hex"] as const)),
      (address, form) =>
        Effect.gen(function* () {
          const url = `https://${written(address, form)}/agent.json`;
          const request = yield* agent.request(
            "POST",
            `${POPPY_URL}/conversations`,
            {
              userId: "user-one",
              body: opening,
              signing: {
                sessionClaims: { iss: url },
                delegationClaims: { iss: url },
              },
            },
          );
          const refused = yield* Effect.flip(
            verify(request, new URL(`${POPPY_URL}/conversations`)),
          );
          expect(refused).toMatchObject({
            _tag: "SessionRefused",
            description: `${url} is not an HTTPS URL this server may fetch.`,
          });
        }).pipe(Effect.runPromise),
    );
    yield* Effect.tryPromise(() => fc.assert(holds, { numRuns: 100 }));
  }));
