# Show events in the owner's telemetry system

Use the owner's telemetry system. Add the Grafana below only when they have
none, or when theirs cannot query PostgreSQL: the messages and their results
are in the database, not in the traces. Tell the owner which you did.

## Traces

`sharness` exports OpenTelemetry traces and metrics when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and reads the other standard `OTEL_*`
variables. Point it at the owner's collector. `OTEL_SERVICE_NAME` defaults to
`sharness`.

A trace times each `send` and each firewall `check`. It does not carry the
message, its sender or the result: those are in the events.

## Events

`sharness` appends every event to the `events` table of its database. Give
the owner’s tool read-only access to `events`. Include `pap_aliases` only
when the `pap` adapter runs.

| Column | Holds |
| --- | --- |
| `conversation_id` | The conversation the event belongs to. |
| `position` | The order of events, across all conversations. |
| `occurred_at_ms` | When the event occurred, in milliseconds since the epoch. |
| `payload` | The rest of the event as JSON. Its `type` names the kind of event. |

An exchange leaves these events.
[Events](../../../docs/reference/events.mdx) lists every type and its
fields.

| `payload.type` | Says | Holds |
| --- | --- | --- |
| `conversation.message-received` | A message arrived. | `message`: its `id`, its `sender` and, in `fields`, what it says. |
| `firewall.allowed` | The message was allowed. | `msgId`, the message's ID. |
| `firewall.blocked` | The message was blocked. | `msgId`, the `feedback`, and in `rule` what blocked it: `norm`, `text` or the name of a firewall rule's file. |
| `conversation.message-delivered` | The recipient of an allowed message can read it. | The same `message`. |

Count messages by `conversation.message-received`, because an allowed
message is in two events. The result of a message is the next firewall event
of its conversation. For a deployment with a proxy, the PAP Server
handles delivery. In shadow mode it delivers each message whatever
the result. With enforcement it can still refuse a request whose message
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

## Grafana

`deploy/grafana/Dockerfile`, built from the root of the Social Harness
repository, gives a Grafana with a dashboard over these events: messages in
each direction, results, each Client Agent's activity and alerts. Give it
`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` and a new
`GF_SECURITY_ADMIN_PASSWORD`. It is ready when `GET /api/health` reports
`database: ok`. Sign in as `admin` and open the Social Harness dashboard.
The dashboard counts messages and results. To show the owner one exchange,
run the conversation query above in Grafana's Explore view.
