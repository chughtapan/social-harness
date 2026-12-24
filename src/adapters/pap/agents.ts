/**
 * @file A personal agent's keys: the key set its client metadata names,
 * fetched from URLs the agent gives. Every fetch follows no redirect,
 * sends no credential and has a time and size limit. It is HTTPS and never
 * connects to a loopback, private or link-local address, except that
 * `allowLoopbackAgents` permits this machine.
 */

import { HttpClient, type HttpClientResponse } from "@effect/platform";
import { NodeHttpClient } from "@effect/platform-node";
import {
  Cache,
  Chunk,
  Clock,
  Data,
  Duration,
  Effect,
  Exit,
  Layer,
  Schema,
  Stream,
} from "effect";
import { createLocalJWKSet, jwtVerify, type JWTVerifyOptions } from "jose";
import { type LookupAddress, lookup as resolve } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * A Session that does not verify, or whose agent's metadata or keys could not
 * be used. `description` says why, for the agent's developer; it carries no secret.
 * @public
 */
export class SessionRefused extends Data.TaggedError("SessionRefused")<{
  readonly description: string;
}> {}

/** A key set has no key that a JWT names. */
class UnknownKey extends Data.TaggedError("UnknownKey") {}

/** The fields of client metadata read here. The rest are the agent's and pass unread. */
const ClientMetadata = Schema.Struct({
  client_id: Schema.String,
  jwks_uri: Schema.String,
});

/** A key set as `jwks_uri` serves it. */
const KeySet = Schema.Struct({
  keys: Schema.Array(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});

/** How long fetched metadata and keys are used before they are fetched again. */
const KEYS_LIFETIME = Duration.minutes(5);

/**
 * The least time between two fetches of one agent's metadata and keys,
 * counting failed ones, so that JWTs naming made-up keys cannot make this
 * server flood the agent's.
 */
const REFETCH_INTERVAL = Duration.seconds(30);

const FETCH_TIMEOUT = Duration.seconds(5);
const FETCH_BYTES = 100 * 1024;

/* eslint-disable sonarjs/no-hardcoded-ip -- These are the address ranges a fetch refuses, written as the standards define them. */
/**
 * The addresses a fetch never connects to: private, shared, link-local,
 * unspecified, reserved, benchmarking, multicast and broadcast ones, and the
 * IPv6 ranges that carry an IPv4 address to another network: NAT64, 6to4
 * and Teredo.
 */
const refusedAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  refusedAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  refusedAddresses.addSubnet(network, prefix, "ipv6");
}

/** The loopback addresses, which only `allowLoopbackAgents` allows. */
const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
loopbackAddresses.addAddress("::1", "ipv6");
/* eslint-enable sonarjs/no-hardcoded-ip -- The ranges end here. */

/**
 * Makes the keyring of personal agents. With `allowLoopbackAgents`, an
 * agent's URLs may be on a loopback address, over HTTP too, for tests and
 * local runs.
 *
 * `verify` checks a JWT against the key set of the agent whose `client_id`
 * is `clientId` and the options jose takes, and returns its payload. If the
 * key set lacks the key the JWT names, it is fetched again once, unless it
 * was fetched within `REFETCH_INTERVAL`.
 */
export const agentKeyring = Effect.fn("agentKeyring")(function* (
  allowLoopbackAgents: boolean,
) {
  const http = yield* HttpClient.HttpClient.pipe(
    Effect.provide(
      NodeHttpClient.layerWithoutAgent.pipe(
        Layer.provide(
          NodeHttpClient.makeAgentLayer({
            lookup: allowedLookup(allowLoopbackAgents),
          }),
        ),
      ),
    ),
  );
  const fetchJson = <A, I>(url: string, schema: Schema.Schema<A, I>) =>
    Effect.flatMap(agentUrl(url, allowLoopbackAgents), (target) =>
      http.get(target).pipe(
        Effect.flatMap((response) => okText(url, response)),
        Effect.flatMap(Schema.decodeUnknown(Schema.parseJson(schema))),
        Effect.scoped,
        Effect.catchTags({
          RequestError: () => unreadable(url),
          ResponseError: () => unreadable(url),
          ParseError: () => unreadable(url),
        }),
        Effect.timeoutFail({
          duration: FETCH_TIMEOUT,
          onTimeout: () =>
            new SessionRefused({
              description: `${url} did not answer in time.`,
            }),
        }),
      ),
    );
  const keySets = yield* Cache.makeWith({
    capacity: 1000,
    lookup: (clientId: string) =>
      Effect.gen(function* () {
        const metadata = yield* fetchJson(clientId, ClientMetadata);
        if (metadata.client_id !== clientId) {
          return yield* new SessionRefused({
            description: "The client metadata names another client_id.",
          });
        }
        const { keys } = yield* fetchJson(metadata.jwks_uri, KeySet);
        return {
          keys: createLocalJWKSet({ keys: keys.map((key) => ({ ...key })) }),
          fetchedAt: yield* Clock.currentTimeMillis,
        };
      }),
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? KEYS_LIFETIME : REFETCH_INTERVAL,
  });
  const verifyRefetched = (
    jwt: string,
    clientId: string,
    options: JWTVerifyOptions,
  ) =>
    keySets.refresh(clientId).pipe(
      Effect.zipRight(keySets.get(clientId)),
      Effect.flatMap(({ keys }) => verifyWith(jwt, keys, options)),
    );
  const verify = (jwt: string, clientId: string, options: JWTVerifyOptions) =>
    Effect.gen(function* () {
      const known = yield* keySets.get(clientId);
      const stale =
        (yield* Clock.currentTimeMillis) - known.fetchedAt >=
        Duration.toMillis(REFETCH_INTERVAL);
      return yield* verifyWith(jwt, known.keys, options).pipe(
        Effect.catchTag("UnknownKey", (unknown) =>
          stale
            ? verifyRefetched(jwt, clientId, options)
            : Effect.fail(unknown),
        ),
        Effect.catchTag(
          "UnknownKey",
          () =>
            new SessionRefused({
              description: "No key in the agent's key set signed the JWT.",
            }),
        ),
      );
    });
  return { verify };
});

/** Verifies a JWT with a key set, telling a missing key apart from any other failure. */
function verifyWith(
  jwt: string,
  keys: ReturnType<typeof createLocalJWKSet>,
  options: JWTVerifyOptions,
) {
  return Effect.tryPromise({
    try: () => jwtVerify(jwt, keys, options),
    catch: (cause) =>
      cause instanceof Error &&
      "code" in cause &&
      cause.code === "ERR_JWKS_NO_MATCHING_KEY"
        ? new UnknownKey()
        : new SessionRefused({ description: "The JWT does not verify." }),
  }).pipe(Effect.map(({ payload }) => payload));
}

function unreadable(url: string) {
  return new SessionRefused({ description: `${url} could not be read.` });
}

/** The body of a 200 response as text. It stops reading, and fails, past `FETCH_BYTES`. */
function okText(url: string, response: HttpClientResponse.HttpClientResponse) {
  if (response.status !== 200) {
    return Effect.fail(
      new SessionRefused({
        description: `${url} answered with HTTP ${response.status}.`,
      }),
    );
  }
  return response.stream.pipe(
    Stream.runFoldWhile(
      { chunks: Chunk.empty<Uint8Array>(), size: 0 },
      ({ size }) => size <= FETCH_BYTES,
      ({ chunks, size }, chunk: Uint8Array) => ({
        chunks: Chunk.append(chunks, chunk),
        size: size + chunk.byteLength,
      }),
    ),
    Effect.flatMap(({ chunks, size }) =>
      size > FETCH_BYTES
        ? Effect.fail(
            new SessionRefused({ description: `${url} is too large.` }),
          )
        : Effect.succeed(
            Buffer.concat(Chunk.toReadonlyArray(chunks)).toString("utf8"),
          ),
    ),
  );
}

/**
 * Parses a URL an agent gave and checks that it may be fetched: HTTPS, or
 * HTTP to a loopback host with `allowLoopback`. An address literal must be an
 * allowed address. A host name's addresses are checked as it resolves.
 */
function agentUrl(url: string, allowLoopback: boolean) {
  const parsed = URL.parse(url);
  const host = parsed?.hostname.replace(/^\[(.*)\]$/u, "$1") ?? "";
  const secure =
    parsed?.protocol === "https:" ||
    (allowLoopback && parsed?.protocol === "http:" && isLoopbackHost(host));
  const reachable = isIP(host) === 0 || isAllowedAddress(host, allowLoopback);
  return parsed !== null && secure && reachable
    ? Effect.succeed(parsed)
    : Effect.fail(
        new SessionRefused({
          description: `${url} is not an HTTPS URL this server may fetch.`,
        }),
      );
}

/**
 * A DNS lookup that resolves every address of a host and refuses the host if
 * any may not be connected to, so a connection can never fall back to one.
 */
function allowedLookup(allowLoopback: boolean): LookupFunction {
  return (hostname, options, callback) => {
    resolve(
      hostname,
      { ...options, all: true },
      (error, addresses: LookupAddress[]) => {
        const first = addresses[0];
        if (error !== null || first === undefined) {
          callback(error, "");
        } else if (
          addresses.some(
            ({ address }) => !isAllowedAddress(address, allowLoopback),
          )
        ) {
          callback(refusedHost(hostname), "");
        } else if (options.all === true) {
          callback(null, addresses);
        } else {
          callback(null, first.address, first.family);
        }
      },
    );
  };
}

/** The error a lookup gives for a host whose addresses may not be connected to. */
function refusedHost(hostname: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `${hostname} resolves to an address this server does not fetch from`,
  );
  error.code = "ENOTFOUND";
  return error;
}

/** Whether `host` names this machine: `localhost` or a loopback address. */
function isLoopbackHost(host: string) {
  return (
    host === "localhost" ||
    (isIP(host) !== 0 && loopbackAddresses.check(host, familyOf(host)))
  );
}

/**
 * Whether a fetch may connect to `address`. A `BlockList` checks an IPv4
 * address written as IPv6, such as `::ffff:10.0.0.1` or `::ffff:a00:1`,
 * against its IPv4 ranges, so those are refused as their IPv4 address is.
 */
function isAllowedAddress(address: string, allowLoopback: boolean) {
  const family = familyOf(address);
  return (
    !refusedAddresses.check(address, family) &&
    (allowLoopback || !loopbackAddresses.check(address, family))
  );
}

function familyOf(address: string) {
  return isIP(address) === 6 ? "ipv6" : "ipv4";
}
