# Run Social Harness

Social Harness is one process, `sharness`, and a PostgreSQL database. Run
both on the platform the owner already uses, beside the PAP Server.

- **`sharness`**: build the `Dockerfile` at the root of the
  [Social Harness repository](https://github.com/chughtapan/social-harness).
  The image listens on port `4319` and serves `POST /pap/messages`. Set
  `SHARNESS_DATABASE_URL` and a new random `SHARNESS_PAP_API_KEY`.
- **PostgreSQL**: use the owner's own when they have one, with a database for
  Social Harness alone. `sharness` creates its tables when it starts.

`sharness` is running when a `POST /pap/messages` with no key returns `401`.

Keep `sharness` and PostgreSQL off the public internet when the platform has
a private network. Only the proxy or the PAP Server calls `sharness`, and
only `sharness` and the owner's telemetry system read the database.

## On one machine

From the repository root, copy `.env.example` to `.env` unless `.env`
exists, then run `docker compose up -d postgres sharness`. `sharness` is at
`http://localhost:4319`. Add `grafana` to the command for the Grafana in
[Show events in the owner's telemetry system](telemetry.md).

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates
`sharness`, PostgreSQL and Grafana in the project you choose. Remove the
`grafana` service unless [Show events in the owner's telemetry system](telemetry.md) calls for it. Each credential is
in its service's **Variables** tab.
