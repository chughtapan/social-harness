/**
 * @file What stands around the reference code of the setup skill in a test's
 * own process: a PAP Server built with the SDK, the proxy in front of it, a
 * stand-in for Social Harness, loopback sockets and Node processes.
 */

import {
  buildCompany,
  type CompanyAgent,
  CompanyAgents,
  CompanyConfig,
  companyRequestListener,
  type CompanyService,
} from "@datalayer/personal-agent-protocol/server";
import { Command } from "@effect/platform";
import { Effect, Stream } from "effect";
// eslint-disable-next-line agent-code-guard/prefer-effect-platform -- The PAP SDK serves a company as a node:http request listener.
import { createServer, type RequestListener } from "node:http";
import { fileURLToPath } from "node:url";
import {
  type ProxyConnections,
  type ProxyMode,
  reverseProxy,
  type Send,
  sendOverHttp,
} from "../../skills/setup/references/proxy.js";

/** The domain of the PAP Server that `company` builds. */
export const DOMAIN = "shop.example";

/** The conversations path the SDK serves. */
export const CONVERSATIONS = "/poppy/conversations";

/** The key Social Harness expects from a PAP Server. */
export const API_KEY = "shared-server-key";

/** A skill as the SDK takes it: its name, its description and its text. */
export type Skill = readonly [name: string, description: string, text: string];

/** A skill a PAP Server lists itself. */
export const RETURNS: Skill = [
  "returns",
  "How to return an order.",
  "# Returns\n",
];

/** What a PAP Server lists at its tasks endpoint. With nothing to list it has no tasks endpoint. */
export interface Listed {
  readonly skills?: readonly Skill[];
  readonly excludedTasks?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** The path of a file of reference code in the setup skill. */
export function referenceFile(name: string) {
  const file = new URL(
    `../../skills/setup/references/${name}`,
    import.meta.url,
  );
  return fileURLToPath(file);
}

/** A PAP Server at `DOMAIN`, built with the SDK, that answers with `agent`, lists `listed` and fetches through `network`. */
export function company(
  network: typeof fetch,
  agent: CompanyAgent,
  listed: Listed = {},
): CompanyService {
  const config = new CompanyConfig({
    ...listed,
    name: "Shop",
    domain: DOMAIN,
    scopes: [],
    scopeDescriptions: {},
    agentDescription: "Answers each message",
    oauth: false,
    operations: false,
    device: false,
    direct: false,
    feedback: false,
  });
  const contributed = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so a contribution point is untyped.
    point: CompanyAgents,
    value: agent,
    options: { id: "agent" },
  };
  const plugins = [{ name: "agent", version: "1", contributes: [contributed] }];
  return buildCompany(config, {
    fetch: network,
    assertSafeUrl: () => {},
    plugins,
  });
}

/** A PAP Server as a send, with its event stream as the response body. */
export function serverSend(service: CompanyService): Send {
  return (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const url = new URL(request.url);
        const body = yield* Effect.tryPromise(() => request.arrayBuffer());
        const { status, headers, ...answer } = yield* Effect.tryPromise(() =>
          service.handle({
            method: request.method,
            url: `${service.config.base}${url.pathname}${url.search}`,
            headers: Object.fromEntries(request.headers),
            body: new Uint8Array(body),
          }),
        );
        if (answer.stream !== undefined) {
          const stream = ReadableStream.from(answer.stream);
          return new Response(stream, { status, headers });
        }
        // A skill's text is a string, served as it is.
        return typeof answer.body === "string"
          ? new Response(answer.body, { status, headers })
          : Response.json(answer.body, { status, headers });
      }).pipe(Effect.withSpan("serverSend")),
    );
}

/** Social Harness as a send that keeps each body it receives in `copies` and allows the message. */
export function recorder(copies: unknown[]): Send {
  return (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const copy: unknown = yield* Effect.tryPromise(() => request.json());
        copies.push(copy);
        return Response.json({ type: "allowed" });
      }).pipe(Effect.withSpan("recorder")),
    );
}

/** The proxy in front of `server`, with `sharness` as Social Harness, in `mode`, or in shadow mode without one, set up as `given` says where it says. */
export function proxyTo(
  server: Send,
  sharness: Send,
  mode: ProxyMode = { mode: "shadow" },
  given: Partial<ProxyConnections> = {},
): Send {
  return reverseProxy({
    upstream: "https://shop.internal:8443",
    conversationsPath: CONVERSATIONS,
    sharnessUrl: "https://sharness.example",
    apiKey: API_KEY,
    sendUpstream: server,
    sendSharness: sharness,
    log: () => {},
    ...given,
    ...mode,
  });
}

/** An HTTP listener on a free loopback port, closed with the scope. The port is the result. */
export const listening = Effect.fn("listening")(function* (
  listener: RequestListener,
) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => createServer(listener)),
    (opened) =>
      Effect.sync(() => {
        opened.closeAllConnections();
        opened.close();
      }),
  );
  yield* Effect.async<boolean>((resume) => {
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed(true));
    });
  });
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
});

/** A loopback port no listener holds. */
export const freePort = Effect.scoped(listening(() => {}));

/** A PAP Server on a free loopback port, served over HTTP as the SDK serves it until the scope closes. The port is the result. */
export function served(service: CompanyService) {
  return listening(companyRequestListener(service));
}

/** A send that reaches the loopback `port` whatever host the request names, with `host` as its `Host` when given. */
export function sendToPort(port: number, host?: string): Send {
  return (request) => {
    const { pathname, search } = new URL(request.url);
    const address = `http://127.0.0.1:${port}${pathname}${search}`;
    const sent = new Request(address, request);
    if (host !== undefined) {
      sent.headers.set("host", host);
    }
    return sendOverHttp(sent);
  };
}

/** Starts `node file` with `settings` as its environment and waits until it writes `ready` to standard error. */
export const nodeProcess = Effect.fn("nodeProcess")(function* (
  file: string,
  settings: Readonly<Record<string, string>>,
  ready: string,
) {
  const command = Command.make(process.execPath, file).pipe(
    Command.env(settings),
  );
  const started = yield* Command.start(command);
  yield* started.stderr.pipe(
    Stream.decodeText(),
    Stream.takeUntil((line) => line.includes(ready)),
    Stream.runDrain,
  );
});

/** What `stoppedWith` gives for each of `settings` left empty in turn. */
export const stoppedWithoutEach = Effect.fn("stoppedWithoutEach")(function* (
  file: string,
  settings: Readonly<Record<string, string>>,
) {
  const stopped = [];
  for (const name of Object.keys(settings)) {
    stopped.push(yield* stoppedWith(file, { ...settings, [name]: "" }));
  }
  return stopped;
});

/** What `node file` writes to standard error and the code it exits with, with `settings` as its environment. */
export const stoppedWith = Effect.fn("stoppedWith")(function* (
  file: string,
  settings: Readonly<Record<string, string>>,
) {
  const command = Command.make(process.execPath, file).pipe(
    Command.env(settings),
  );
  const started = yield* Command.start(command);
  const errors = yield* started.stderr.pipe(
    Stream.decodeText(),
    Stream.mkString,
  );
  return { errors, exitCode: yield* started.exitCode };
});
