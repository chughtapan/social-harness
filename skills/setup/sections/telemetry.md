# Show events in the operator's telemetry system

Keep existing dashboards and telemetry destinations. If the operator
accepted the [operator portal](#operator-portal), connect it. If they
declined, add [Grafana](#grafana) only if they have no system or theirs
cannot query PostgreSQL. Tell the operator which dashboard you connected.

## Traces

`sharness` exports OpenTelemetry traces and metrics when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and reads the other standard `OTEL_*`
variables. Point it at the operator's collector. `OTEL_SERVICE_NAME` defaults to
`sharness`.

A trace times each `send` and each firewall `check`. It does not carry the
message, its sender or the result: those are in the events.

## Operator portal

Run one portal per deployment. Use `OPERATOR_NAME` to distinguish deployments.
Set `OPERATOR_MODE` to the verified mode (`shadow` or `full-enforcement`).
Set `OPERATOR_DATABASE_URL` to a connection URL for a reader with only
`SELECT` on `events` and, if present, `sharness_revisions` (deployment files
and history). Generate separate secrets for `OPERATOR_PASSWORD` and
`OPERATOR_OTLP_KEY`.

For local access, run this from [deploy/operator](../../../deploy/operator).

```sh
uv run --locked --no-dev uvicorn dashboard:app --host 127.0.0.1 --port 7438 --no-access-log
```

For containers, build the [image](../../../deploy/operator/Dockerfile)
from `deploy/operator`. Keep port 7438 private. List the portal’s hostnames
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

Sign in as `operator` with `OPERATOR_PASSWORD`. In **Conversations**, open
the conversation with both turns. Use **Copy link** for the
[report](../SKILL.md#6-report). Verify the [checklist](post-install-checklist.md)
in **Explore → Message types**, **Alerts** and **System → Configuration**.
In **System → Telemetry**, use **Refresh** to check for both new spans
and metric points. These counts restart with the portal.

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
The dashboard counts messages and results. To show the operator one exchange,
run the conversation query above in Grafana's Explore view.
