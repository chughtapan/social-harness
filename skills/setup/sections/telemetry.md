# Show events in the owner's telemetry system

Use the owner's telemetry system. Add the Grafana below only when they have none, or
when theirs can neither receive traces nor query PostgreSQL. Tell the owner
which you did.

## Traces

`sharness` exports OpenTelemetry traces when `OTEL_EXPORTER_OTLP_ENDPOINT` is
set, and reads the other standard `OTEL_*` variables. Point it at the owner's
collector. `OTEL_SERVICE_NAME` defaults to `sharness`.

A trace times each `send` and each firewall `check`. It does not carry the
message, its sender or the result: those are in the events.

## Events

`sharness` appends every event to the `events` table of its database. Give
the owner's tool a read-only database user.

| Column | Holds |
| --- | --- |
| `conversation_id` | The conversation the event belongs to. |
| `position` | The order of events. |
| `occurred_at_ms` | When the event was appended, in milliseconds since the epoch. |
| `payload` | The event as JSON. Its `type` is `message`, `allowed`, `blocked` or `alert`. |

A message event holds the message in `payload.message`. Its `sender` is the
string `server` for a reply, and for a client message an object with
`clientId` (the Session's `iss`), `userId` (its `sub`) and `agentId`. The
firewall event for a message is the next event of its conversation. A
`blocked` event holds the feedback in `payload.feedback`.

With enforcement, a conversation's `conversation_id` is not the PAP Server's
ID for it. The `pap_aliases` table gives the `conversation_id` for the PAP
Server's ID, its `alias`.

Messages in each direction:

```sql
SELECT count(*) FILTER (WHERE payload #>> '{message,sender}' <> 'server') AS incoming,
       count(*) FILTER (WHERE payload #>> '{message,sender}' = 'server') AS outgoing
FROM events
WHERE payload->>'type' = 'message';
```

Results:

```sql
SELECT payload->>'type' AS result, count(*)
FROM events
WHERE payload->>'type' IN ('allowed', 'blocked')
GROUP BY 1;
```

One conversation, in order, by the PAP Server's ID for it:

```sql
SELECT position, payload->>'type' AS type, payload #> '{message,sender}' AS sender
FROM events
WHERE conversation_id IN (
  SELECT '<conversation id>'
  UNION
  SELECT conversation_id FROM pap_aliases WHERE alias = '<conversation id>'
)
ORDER BY position;
```

## Grafana

`deploy/grafana/Dockerfile` in the Social Harness repository builds a Grafana
with a dashboard of these queries. Give it `PGHOST`, `PGPORT`, `PGUSER`,
`PGPASSWORD`, `PGDATABASE` and a new `GF_SECURITY_ADMIN_PASSWORD`. It is
ready when `GET /api/health` reports `database: ok`. Sign in as `admin` and
open the Social Harness dashboard.
