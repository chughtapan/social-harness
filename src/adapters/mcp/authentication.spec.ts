/** @file What skills/setup/references/settings.md says of local bearer tokens. */
import { scopedLive as it } from "@effect/vitest";
import { verifyBearerToken } from "@modelcontextprotocol/server";
import { ConfigProvider, Effect, FastCheck as fc } from "effect";
import { afterEach, expect, vi } from "vitest";
import { mcpAuthentication } from "./authentication.js";

afterEach(() => vi.restoreAllMocks());

/** Starts local authentication with the token of each of its two subjects. */
const start = (
  [server, client]: readonly [string, string],
  host = "127.0.0.1",
  serverSubject = "server",
) =>
  mcpAuthentication(
    {
      mode: "local",
      tokenEnvBySubject: { server: "SERVER", client: "CLIENT" },
    },
    host,
    4319,
    serverSubject,
  ).pipe(
    Effect.withConfigProvider(
      ConfigProvider.fromMap(
        new Map([
          ["SERVER", server],
          ["CLIENT", client],
        ]),
      ),
    ),
  );

const token = fc.stringMatching(/^[A-Za-z0-9._~-]{1,20}$/u);

it.prop(
  "accepts each subject's token as that subject until one hour after startup, and no other token",
  [
    fc.uniqueArray(token, { minLength: 3, maxLength: 3 }),
    fc.oneof(fc.integer({ min: 0, max: 7200 }), fc.constantFrom(3599, 3600)),
  ],
  ([[server = "", client = "", other = ""], seconds]) =>
    Effect.gen(function* () {
      const startup = 1_800_000_000_500;
      const now = vi.spyOn(Date, "now").mockReturnValue(startup);
      const { bearerAuth } = yield* start([server, client]);
      now.mockReturnValue(startup + seconds * 1000);
      const subjectOf = (bearer: string) =>
        Effect.tryPromise(() =>
          verifyBearerToken(`Bearer ${bearer}`, bearerAuth),
        ).pipe(
          Effect.map(({ extra }) => extra?.subject),
          Effect.orElseSucceed(() => "refused"),
        );
      const valid = seconds < 3600;
      expect(yield* subjectOf(server)).toBe(valid ? "server" : "refused");
      expect(yield* subjectOf(client)).toBe(valid ? "client" : "refused");
      expect(yield* subjectOf(other)).toBe("refused");
    }),
);

it.prop(
  "starts only on a loopback address, with nonempty and distinct tokens, one of them the Server Agent's",
  [
    fc.constantFrom("127.0.0.1", "::1", "0.0.0.0", "localhost"),
    fc.tuple(
      fc.constantFrom("", "first", "second"),
      fc.constantFrom("", "first", "second"),
    ),
    fc.constantFrom("server", "client", "unknown"),
  ],
  ([host, tokens, serverSubject]) =>
    Effect.gen(function* () {
      const distinct = new Set(tokens.filter((each) => each !== ""));
      expect(yield* Effect.isSuccess(start(tokens, host, serverSubject))).toBe(
        ["127.0.0.1", "::1"].includes(host) &&
          distinct.size === tokens.length &&
          serverSubject !== "unknown",
      );
    }),
);
