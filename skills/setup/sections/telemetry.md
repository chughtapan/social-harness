# Connect the operator portal

Keep existing dashboards and telemetry destinations. Send traces and
metrics to the portal and any additional destinations the operator chose.

## Traces

`sharness` exports OpenTelemetry traces and metrics when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and reads the other standard `OTEL_*`
variables. `OTEL_SERVICE_NAME` defaults to `sharness`.

A trace times each `send` and each firewall `check`. It does not carry the
message, its sender or the result: those are in the events.

## Operator portal

Run one portal per deployment. Use `OPERATOR_NAME` to distinguish deployments.
Set `OPERATOR_MODE` to the verified mode (`shadow` or `full-enforcement`).
Set `OPERATOR_DATABASE_URL` to a connection URL for a reader with only
`SELECT` on `events` and, if present, `sharness_revisions` (deployment files
and history). Use a separate reader for each deployment. The
[reader script](../../../deploy/operator/reader.sql) is for the dedicated
PostgreSQL instances in Compose and Railway. It reads `OPERATOR_READER_PASSWORD`
from the environment and leaves an existing role’s password unchanged.

Set `OPERATOR_USERNAME` (default `operator`, no colon). Have the operator set
`OPERATOR_PASSWORD` in their secret store or generate it there. Generate a
separate `OPERATOR_OTLP_KEY`. Use localhost, a private tunnel or HTTPS for
sign-in.

For local access, run this from [deploy/operator](../../../deploy/operator).

```sh
uv run --locked --no-dev uvicorn dashboard:app --host 127.0.0.1 --port 7438 --no-access-log
```

For containers, build the [image](../../../deploy/operator/Dockerfile)
from the repository root. Keep port 7438 private. List the portal’s hostnames
in `OPERATOR_HOSTS` with commas and no spaces.

If `sharness` overrides `OTEL_SERVICE_NAME`, match it on the portal.
Send this deployment’s [traces and metrics](#traces) over uncompressed
OTLP/HTTP protobuf.

- **Collector.** Forward a copy with `Authorization: Bearer <OPERATOR_OTLP_KEY>`.
  If `sharness` already exports directly to another destination, agree on a
  collector that forwards to both before changing the route.
- **Direct.** Only if there is no existing destination, set
  `OTEL_EXPORTER_OTLP_ENDPOINT` on `sharness` to the portal’s base URL and
  `OTEL_EXPORTER_OTLP_HEADERS` to `Authorization=Bearer%20<OPERATOR_OTLP_KEY>`.

For [serving status](../../../docs/reference/management.mdx#revisionstatus),
set `OPERATOR_STATUS_PORT` and `OPERATOR_STATUS_KEY` to the management port
and key only if the portal can reach `sharness` over loopback and may
hold the key. Anyone with that key can publish revisions.

Sign in with the configured username and password. In **Investigate → Conversations**,
open the conversation with both turns. Use **Copy link** for the
[report](../SKILL.md#6-report). Verify the [checklist](post-install-checklist.md)
in **Investigate → Message types** and **Alerts**. Check published revisions in
**System → Configuration** when available.
In **System → Telemetry**, use **Refresh** to check for both new spans
and metric points. These counts restart with the portal.

## Events

`sharness` appends every event to the `events` table of its database. For an additional tool that queries events, grant read-only access
to `events`. Include `pap_aliases` only when the `pap` adapter runs.

| Column | Holds |
| --- | --- |
| `conversation_id` | The conversation the event belongs to. |
| `position` | The order of events, across all conversations. |
| `occurred_at_ms` | When the event occurred, in milliseconds since the epoch. |
| `payload` | The rest of the event as JSON. Its `type` names the kind of event. |

Count `conversation.message-received` events. An allowed message also
appears in `conversation.message-delivered`. In each conversation, look for
`firewall.allowed` or `firewall.blocked` after the message event
and before the next message event. If the check cannot finish, `sharness` records no firewall result.
See [Events](../../../docs/reference/events.mdx) for the fields.

With a proxy, the PAP Server handles delivery. In shadow mode it delivers
each message regardless of the result. With enforcement it can still refuse a request whose message
`sharness` allowed, such as one whose Session it does not accept.

A reply has `sender` set to `server`. A client message identifies its sender
by `clientId`, `userId` and, when present, `agentId`. With PAP, `clientId`
and `userId` come from the Session’s `iss` and `sub`. Each of these events
identifies the conversation’s Client Agent in `payload.client`. For plain
text, `fields` contains `norm` set to `message`, `type` set to `say` and
the `text`.

A signature that raises an alert appends a `monitoring.alert` event, with
the `signature` and the `reason`.

In full enforcement, the proxy assigns a conversation ID before the PAP
Server does. The `pap_aliases` table maps the PAP Server’s ID (`alias`)
to the ID that `sharness` uses (`conversation_id`).

Messages in each direction:

```sql
SELECT count(*) FILTER (WHERE payload #>> '{message,sender}' <> 'server') AS incoming,
       count(*) FILTER (WHERE payload #>> '{message,sender}' = 'server') AS outgoing
FROM events
WHERE payload->>'type' = 'conversation.message-received';
```

Results:

```sql
SELECT payload->>'type' AS result, count(*)
FROM events
WHERE payload->>'type' IN ('firewall.allowed', 'firewall.blocked')
GROUP BY 1;
```

For MCP, filter `events` by `conversation_id` and order by `position`.
For the `pap` adapter, look up the PAP Server’s conversation ID as well.

```sql
SELECT position,
       payload->>'type' AS type,
       payload #> '{message,sender}' AS sender,
       payload #> '{message,fields}' AS message,
       payload->'feedback' AS feedback
FROM events
WHERE conversation_id IN (
  SELECT '<conversation id>'
  UNION
  SELECT conversation_id FROM pap_aliases WHERE alias = '<conversation id>'
)
  AND payload->>'type' IN ('conversation.message-received', 'firewall.allowed', 'firewall.blocked')
ORDER BY position;
```

Blocked messages, newest first, each with its feedback:

```sql
SELECT to_timestamp(occurred_at_ms / 1000.0) AS sent_at,
       conversation_id,
       sender,
       message,
       result->'feedback' AS feedback
FROM (
  SELECT position,
         occurred_at_ms,
         conversation_id,
         payload #> '{message,sender}' AS sender,
         payload #> '{message,fields}' AS message,
         lead(payload) OVER (PARTITION BY conversation_id ORDER BY position) AS result
  FROM events
  WHERE payload->>'type' IN ('conversation.message-received', 'firewall.allowed', 'firewall.blocked')
) AS checked
WHERE result->>'type' = 'firewall.blocked'
ORDER BY position DESC
LIMIT 20;
```
