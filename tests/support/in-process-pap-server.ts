/** @file The endpoint for a server that already speaks PAP, on a server in a test's own process. */

import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, Redacted, Schema } from "effect";
import { serverEndpoint } from "../../src/adapters/pap/index.js";
import { inProcessServer } from "./in-process-server.js";

const API_KEY = "key";

/** A server whose endpoint listens on a free port. `post` sends the endpoint one message. */
export const inProcessPapServer = Effect.fn("inProcessPapServer")(function* () {
  const opened = yield* inProcessServer();
  const { conversations, store } = opened;
  const app = serverEndpoint(conversations, store, Redacted.make(API_KEY));
  const listener = app.listen(0, "127.0.0.1");
  yield* Effect.addFinalizer(() => Effect.sync(() => listener.close()));
  yield* Effect.async((resume) => {
    listener.once("listening", () => {
      resume(Effect.void);
    });
  });
  const { port } = yield* Schema.decodeUnknown(
    Schema.Struct({ port: Schema.Number }),
  )(listener.address());
  const post = (body: object) =>
    HttpClientRequest.post(`http://127.0.0.1:${port}/pap/messages`).pipe(
      HttpClientRequest.bearerToken(API_KEY),
      HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
      HttpClient.execute,
      Effect.flatMap((response) =>
        Effect.map(response.json, (answer) => ({
          status: response.status,
          answer,
        })),
      ),
      Effect.provide(FetchHttpClient.layer),
    );
  return { ...opened, post };
});
