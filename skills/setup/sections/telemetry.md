# Connect the operator dashboard

Offer the operator dashboard by default alongside existing telemetry.
Confirm where to run it, who may read messages and how to protect access.
Use the approved dashboard distribution. If unavailable, report it and ask
before connecting another supported visual destination such as [Grafana](#grafana).
Keep the missing capability visible. Use terminal inspection only when
no visual interface is possible.

## Operator dashboard

In an approved distribution containing `deploy/operator`, run
`uv run --locked uvicorn dashboard:app --host 127.0.0.1 --port 7438`
from that directory with the settings below. This serves the dashboard
and its OTLP receiver. Restrict access to the authorized network.
Use TLS outside loopback. Set `OPERATOR_DATABASE_URL` to a dedicated
read-only role with SELECT on this deployment's `events` and, when present,
`sharness_revisions`. Set `OPERATOR_HOSTS` to the allowed host names.
Set distinct `OPERATOR_PASSWORD` for the operator account and
`OPERATOR_OTLP_KEY` for the collector through the secret store. Match
`OTEL_SERVICE_NAME` to the harness. For live status, set `OPERATOR_STATUS_PORT` to the local
management port and `OPERATOR_STATUS_KEY` to its status-only secret in the
same network namespace. Never pass management write credentials
to a browser.

Configure an OTLP/HTTP protobuf exporter with the dashboard base URL and
an Authorization bearer header using the collector key. With existing
destinations add this exporter to the collector's traces and metrics
pipelines alongside the existing exporters. Preserve their routing and
credentials. If none exist, point the harness directly at the receiver
with the OTLP endpoint and authorization header. Verify fresh spans and
metrics in each destination. Keep conversation content in the restricted
event store.

Open the saved view as the operator. Link counts to conversations, messages,
recorded deliveries, firewall decisions, feedback, inferred types and alerts.
Show configured norms, signatures, thresholds and revision history when
available. Distinguish publication from serving status. Use recorded values
and timestamps only. Do not assign business meaning to alerts.

For `monitoring.type-inference-run`, match `messageCursor` to the delivered
event's position. An empty `messageTypes` means no match. No event means
no recorded result. Show declared message types separately.

## Traces

`sharness` exports OpenTelemetry traces and metrics when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and reads the other standard `OTEL_*`
variables. Point it at the operator's collector. `OTEL_SERVICE_NAME` defaults to
`sharness`.

A trace times each `send` and each firewall `check`. It does not carry the
message, its sender or the result: those are in the events.

## Events

`sharness` appends every event to the `events` table of its database. Give
the operator’s tool read-only access to `events`. Include `pap_aliases` only
when the `pap` adapter runs.

| Column | Holds |
| --- | --- |
| `conversation_id` | The conversation the event belongs to. |
| `position` | The order of events, across all conversations. |
| `occurred_at_ms` | When the event occurred, in milliseconds since the epoch. |
| `payload` | The rest of the event as JSON. Its `type` names the kind of event. |

Count `conversation.message-received` events. An allowed message also
appears in `conversation.message-delivered`. In each conversation, look for
`firewall.allowed` or `firewall.blocked` after the receipt and before
the next receipt. If the check cannot finish, `sharness` records no firewall result.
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

## Grafana

`deploy/grafana/Dockerfile`, built from the root of the Social Harness
repository, gives a Grafana with a dashboard over these events: messages in
each direction, results, each Client Agent's activity and alerts. Give it
`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` and a new
`GF_SECURITY_ADMIN_PASSWORD`. It is ready when `GET /api/health` reports
`database: ok`. Sign in as `admin` and open the Social Harness dashboard.
The dashboard counts messages and results. Save a conversation view with an ID
variable, inference and delivery events and links from alerts and counts.
Open the saved exchange as the operator.
