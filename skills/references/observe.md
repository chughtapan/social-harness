# Show the owner what happened

Use what the owner already watches. Add a dashboard of ours only when they
have none.

## Traces

`sharness` exports OpenTelemetry traces when `OTEL_EXPORTER_OTLP_ENDPOINT` is
set, and reads the other standard `OTEL_*` variables. Point it at the owner's
collector. `OTEL_SERVICE_NAME` defaults to `sharness`.

## Events

Every message, firewall result and monitoring alert is a row in the `events`
table of the Social Harness database: `conversation_id`, `position`,
`occurred_at_ms` and a JSON `payload` whose `type` is one of `message`, `allowed`,
`blocked` or `alert`. Any tool that queries PostgreSQL can chart it. Give the
tool a read-only database user.

The panels of `deploy/grafana/social-harness.json` hold a query for each
figure an owner asks for first: incoming and outgoing messages, allowed and
blocked results, active Client Agents and their latest activity. Copy the
queries into the owner's tool.

## Grafana, when the owner has no dashboard

`deploy/grafana/Dockerfile` builds a Grafana with that dashboard and the
PostgreSQL data source. Give it `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`,
`PGDATABASE` and `GF_SECURITY_ADMIN_PASSWORD`. Wait for `GET /api/health` to
report `database: ok`, then sign in as `admin` and open the Social Harness
dashboard. Compose and the Railway template already include it.
