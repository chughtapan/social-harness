/** @file A PostgreSQL schema of its own for each test, on the server `SHARNESS_PG_TEST_URL` names. */

import { SqlClient } from "@effect/sql";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Config, Context, Effect, Layer, Redacted } from "effect";
import { randomBytes } from "node:crypto";
import type { EventRegistry } from "../../src/events.js";
import { conversationEventSchemas } from "../../src/conversations.js";
import { firewallEventSchemas } from "../../src/firewall.js";
import { monitoringEventSchemas } from "../../src/monitoring/index.js";
import { EventStore, eventStoreLayer } from "../../src/storage.js";

const EVENT_REGISTRY: EventRegistry = {
  ...conversationEventSchemas,
  ...firewallEventSchemas,
  ...monitoringEventSchemas,
};

const serverUrl = Config.redacted("SHARNESS_PG_TEST_URL").pipe(
  Effect.catchTag("ConfigError", () =>
    Effect.dieMessage(
      "Tests that use a database need a PostgreSQL server: start one, for example with `docker run --detach --publish 127.0.0.1:5432:5432 --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17`, and set SHARNESS_PG_TEST_URL to a login on it that can create schemas, for example postgres://postgres@127.0.0.1:5432/postgres.",
    ),
  ),
);

/**
 * Creates an empty schema that only the caller's scope uses and connects to
 * it as the login of `SHARNESS_PG_TEST_URL`; closing the scope drops the
 * schema. `url` reaches the same schema from another connection or process.
 */
export const openTestDatabase = Effect.fn("openTestDatabase")(function* () {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const serverLogin = yield* serverUrl;
  const located = new URL(Redacted.value(serverLogin));
  located.searchParams.set(
    "options",
    `-c search_path=${schema} -c synchronous_commit=off`,
  );
  const url = Redacted.make(located.href);
  const connection = yield* Layer.build(PgClient.layer({ url }));
  const sql = Context.get(connection, SqlClient.SqlClient);
  yield* sql`CREATE SCHEMA ${sql(schema)}`;
  yield* Effect.addFinalizer(() =>
    sql`DROP SCHEMA ${sql(schema)} CASCADE`.pipe(Effect.orDie),
  );
  return { url, sql };
}, Effect.orDie);

/** The event store on the connection, with the schema of every event type. */
export function openTestStore(sql: SqlClient.SqlClient) {
  const connection = Layer.succeed(SqlClient.SqlClient, sql);
  const store = Layer.provide(eventStoreLayer(EVENT_REGISTRY), connection);
  return Effect.map(Effect.orDie(Layer.build(store)), Context.get(EventStore));
}
